import { getClientSummaries, listStaff } from "./workflow";
import { getSettings } from "./settings";
import { getXpmTimesheets, isXpmConfigured } from "./xpm";
import { fetchOverdueReceivables, getRevenueByClientName, isXeroAccountingConfigured } from "./xeroAccounting";
import { INTERNAL_CLIENT_XPM_ID } from "./workOverview";
import { getSupabaseAdmin } from "./supabase";
import type { XpmTimesheet } from "@/types/xpm";

// Weekly snapshot for SkyNet (Steve's YFD EA agent) -- see
// migrations/032_skynet_snapshots.sql for why this exists. Reuses the exact
// definitions the Revenue by Client report uses (included staff only,
// internal YFD time excluded from client hours, Xero revenue matched to XPM
// clients by exact name, hours budgeted = revenue / charge rate).

export type SkynetPeriod = "last_7d" | "mtd" | "last_90d";

const LEAVE_TASK_NAME = "YFD - Leave";

interface PeriodWindow {
  period: SkynetPeriod;
  start: string;
  end: string;
}

export interface SkynetSnapshotResult {
  snapshotDate: string;
  status: "ok" | "partial" | "failed";
  clientRows: number;
  staffRows: number;
  overdueInvoices: number;
  notes: string[];
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Today's date in Brisbane (UTC+10, no DST) -- the cron fires at 19:00 UTC
// Sunday, which is already Monday in Brisbane.
function brisbaneToday(): Date {
  const now = new Date(Date.now() + 10 * 60 * 60 * 1000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

// All periods end yesterday (the last complete day) so a Monday-morning run
// covers the full previous week (Mon-Sun) and doesn't count today.
function buildWindows(today: Date): PeriodWindow[] {
  const end = addDays(today, -1);
  const monthStart = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  return [
    { period: "last_7d", start: iso(addDays(end, -6)), end: iso(end) },
    { period: "mtd", start: iso(monthStart), end: iso(end) },
    { period: "last_90d", start: iso(addDays(end, -89)), end: iso(end) },
  ];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function runSkynetSnapshot(): Promise<SkynetSnapshotResult> {
  const notes: string[] = [];
  const today = brisbaneToday();
  const snapshotDate = iso(today);
  const windows = buildWindows(today);

  const [tiles, allStaff, settings] = await Promise.all([getClientSummaries(), listStaff(), getSettings()]);
  const chargeRate = settings.chargeRatePerHour;
  const costRate = settings.costRatePerHour;

  const staff = allStaff.filter((s) => s.included && s.xpmStaffId);
  const staffByXpmId = new Map(staff.map((s) => [s.xpmStaffId as string, s]));

  const tileByXpmId = new Map(tiles.filter((t) => t.xpmClientId).map((t) => [t.xpmClientId as string, t]));
  const tileByName = new Map(tiles.map((t) => [t.name, t]));

  // --- XPM timesheets ---
  let timesheets: XpmTimesheet[] = [];
  if (!isXpmConfigured() || !settings.partnerName) {
    notes.push("XPM not configured or no Partner set -- no hours captured.");
  } else {
    try {
      timesheets = await getXpmTimesheets(settings.partnerName);
    } catch (err) {
      notes.push(`XPM timesheets failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- Xero revenue per window ---
  const revenueByWindow = new Map<SkynetPeriod, Map<string, number>>();
  if (!isXeroAccountingConfigured()) {
    notes.push("Xero Accounting not configured -- no revenue captured.");
  } else {
    for (const w of windows) {
      try {
        const rows = await getRevenueByClientName(w.start, w.end);
        revenueByWindow.set(w.period, new Map(rows.map((r) => [r.clientName, r.revenue])));
      } catch (err) {
        notes.push(`Xero revenue (${w.period}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // --- Build rows ---
  const clientRows: Record<string, unknown>[] = [];
  const staffRows: Record<string, unknown>[] = [];

  for (const w of windows) {
    const inWindow = timesheets.filter(
      (t) => staffByXpmId.has(t.staffId) && t.date >= w.start && t.date <= w.end,
    );

    // Client hours, keyed by display name (the same key revenue matches on).
    const byClient = new Map<string, { hours: number; billable: number; xpmClientId: string | null }>();
    for (const t of inWindow) {
      if (t.clientId === INTERNAL_CLIENT_XPM_ID) continue;
      const name = tileByXpmId.get(t.clientId)?.name ?? `Unknown client (${t.clientId})`;
      const entry = byClient.get(name) ?? { hours: 0, billable: 0, xpmClientId: t.clientId };
      entry.hours += t.hours;
      if (t.billable) entry.billable += t.hours;
      byClient.set(name, entry);
    }

    const revenue = revenueByWindow.get(w.period) ?? new Map<string, number>();
    const names = new Set<string>([...byClient.keys(), ...revenue.keys()]);
    for (const name of names) {
      const h = byClient.get(name);
      const hoursLogged = h?.hours ?? 0;
      const rev = revenue.get(name) ?? 0;
      if (hoursLogged === 0 && rev === 0) continue;
      const hoursBudgeted = chargeRate > 0 ? rev / chargeRate : 0;
      const overrunHours = hoursLogged - hoursBudgeted;
      const marginPct = rev > 0 ? ((rev - hoursLogged * costRate) / rev) * 100 : null;
      const tile = tileByName.get(name);
      clientRows.push({
        snapshot_date: snapshotDate,
        period: w.period,
        period_start: w.start,
        period_end: w.end,
        client_name: name,
        customer_id: tile?.id ?? null,
        xpm_client_id: tile?.xpmClientId ?? h?.xpmClientId ?? null,
        manager_name: tile?.managerName ?? null,
        hours_logged: round2(hoursLogged),
        billable_hours: round2(h?.billable ?? 0),
        revenue: round2(rev),
        hours_budgeted: round2(hoursBudgeted),
        overrun_hours: round2(overrunHours),
        overrun_dollars: round2(overrunHours * chargeRate),
        margin_pct: marginPct === null ? null : round2(marginPct),
      });
    }

    // Staff hours.
    for (const s of staff) {
      const mine = inWindow.filter((t) => t.staffId === s.xpmStaffId);
      let total = 0;
      let billable = 0;
      let client = 0;
      let internal = 0;
      let leave = 0;
      for (const t of mine) {
        total += t.hours;
        if (t.billable) billable += t.hours;
        if (t.clientId === INTERNAL_CLIENT_XPM_ID) {
          if (t.taskName === LEAVE_TASK_NAME) leave += t.hours;
          else internal += t.hours;
        } else {
          client += t.hours;
        }
      }
      staffRows.push({
        snapshot_date: snapshotDate,
        period: w.period,
        period_start: w.start,
        period_end: w.end,
        staff_id: s.id,
        staff_name: s.name,
        total_hours: round2(total),
        billable_hours: round2(billable),
        client_hours: round2(client),
        internal_hours: round2(internal),
        leave_hours: round2(leave),
      });
    }
  }

  // --- Xero overdue debtors ---
  let overdueRows: Record<string, unknown>[] = [];
  if (isXeroAccountingConfigured()) {
    try {
      const overdue = await fetchOverdueReceivables(snapshotDate);
      overdueRows = overdue.map((o) => ({
        snapshot_date: snapshotDate,
        invoice_id: o.invoiceId,
        invoice_number: o.invoiceNumber,
        contact_name: o.contactName,
        invoice_date: o.invoiceDate,
        due_date: o.dueDate,
        total: round2(o.total),
        amount_due: round2(o.amountDue),
        days_overdue: o.daysOverdue,
      }));
    } catch (err) {
      notes.push(`Xero overdue debtors failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // --- Write (replace today's rows) ---
  const db = getSupabaseAdmin();
  const tables: [string, Record<string, unknown>[]][] = [
    ["skynet_client_hours", clientRows],
    ["skynet_staff_hours", staffRows],
    ["skynet_overdue_invoices", overdueRows],
  ];
  for (const [table, rows] of tables) {
    const del = await db.from(table).delete().eq("snapshot_date", snapshotDate);
    if (del.error) throw new Error(`Clearing ${table} failed: ${del.error.message}`);
    if (rows.length === 0) continue;
    const ins = await db.from(table).insert(rows);
    if (ins.error) throw new Error(`Writing ${table} failed: ${ins.error.message}`);
  }

  const status: SkynetSnapshotResult["status"] =
    notes.length === 0 ? "ok" : clientRows.length + staffRows.length > 0 ? "partial" : "failed";

  const run = await db.from("skynet_snapshot_runs").upsert({
    snapshot_date: snapshotDate,
    ran_at: new Date().toISOString(),
    status,
    charge_rate_per_hour: chargeRate,
    cost_rate_per_hour: costRate,
    notes,
  });
  if (run.error) throw new Error(`Writing skynet_snapshot_runs failed: ${run.error.message}`);

  return {
    snapshotDate,
    status,
    clientRows: clientRows.length,
    staffRows: staffRows.length,
    overdueInvoices: overdueRows.length,
    notes,
  };
}
