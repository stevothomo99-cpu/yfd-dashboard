import { getSupabaseAdmin } from "./supabase";

// Bank Reconciliation Status report -- reads what Sarah Connor (Steve's
// Xero agent) writes to xero_recon_runs/xero_recon_accounts (see
// migrations/033_xero_recon_report.sql for why this can't come from the
// Xero API/connector, and for the full data contract). This file is
// read-only: nothing here ever writes to these tables.

export type XeroReconRunStatus = "running" | "ok" | "partial" | "failed";
export type XeroReconTriggeredBy = "schedule" | "manual";

export interface XeroReconRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: XeroReconRunStatus;
  orgsTotal: number | null;
  orgsDone: number | null;
  triggeredBy: XeroReconTriggeredBy;
  notes: { skipped?: string[]; errors?: string[]; [key: string]: unknown } | null;
}

export interface XeroReconOrgStatus {
  runId: string;
  orgName: string;
  xeroShortcode: string | null;
  customerId: string | null;
  unreconciledCount: number;
  bankAccounts: number;
  accountsWithItems: number;
  oldestUnreconciled: string | null;
  balanceGap: number;
  lastYfdLoginAt: string | null;
  lastYfdLoginUser: string | null;
  errors: string | null;
  // Not from the view -- filled in by getXeroReconRunReport by diffing
  // against the previous run's org rows, keyed by org name.
  previousUnreconciledCount: number | null;
}

export interface XeroReconAccount {
  id: number;
  runId: string;
  orgName: string;
  xeroShortcode: string | null;
  customerId: string | null;
  accountName: string;
  accountLast4: string | null;
  unreconciledCount: number;
  oldestUnreconciled: string | null;
  statementBalance: number | null;
  xeroBalance: number | null;
  lastYfdLoginAt: string | null;
  lastYfdLoginUser: string | null;
  error: string | null;
  collectedAt: string;
}

interface RunRow {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: XeroReconRunStatus;
  orgs_total: number | null;
  orgs_done: number | null;
  triggered_by: XeroReconTriggeredBy;
  notes: XeroReconRun["notes"];
}

function hydrateRun(row: RunRow): XeroReconRun {
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    orgsTotal: row.orgs_total,
    orgsDone: row.orgs_done,
    triggeredBy: row.triggered_by,
    notes: row.notes,
  };
}

interface OrgStatusRow {
  run_id: string;
  org_name: string;
  xero_shortcode: string | null;
  customer_id: string | null;
  unreconciled_count: number;
  bank_accounts: number;
  accounts_with_items: number;
  oldest_unreconciled: string | null;
  balance_gap: number | string | null;
  last_yfd_login_at: string | null;
  last_yfd_login_user: string | null;
  errors: string | null;
}

interface AccountRow {
  id: number;
  run_id: string;
  org_name: string;
  xero_shortcode: string | null;
  customer_id: string | null;
  account_name: string;
  account_last4: string | null;
  unreconciled_count: number;
  oldest_unreconciled: string | null;
  statement_balance: number | string | null;
  xero_balance: number | string | null;
  last_yfd_login_at: string | null;
  last_yfd_login_user: string | null;
  error: string | null;
  collected_at: string;
}

function hydrateAccount(row: AccountRow): XeroReconAccount {
  return {
    id: row.id,
    runId: row.run_id,
    orgName: row.org_name,
    xeroShortcode: row.xero_shortcode,
    customerId: row.customer_id,
    accountName: row.account_name,
    accountLast4: row.account_last4,
    unreconciledCount: row.unreconciled_count,
    oldestUnreconciled: row.oldest_unreconciled,
    statementBalance: row.statement_balance === null ? null : Number(row.statement_balance),
    xeroBalance: row.xero_balance === null ? null : Number(row.xero_balance),
    lastYfdLoginAt: row.last_yfd_login_at,
    lastYfdLoginUser: row.last_yfd_login_user,
    error: row.error,
    collectedAt: row.collected_at,
  };
}

// Every run, newest first -- feeds the report's run picker. limit keeps this
// cheap even once years of weekly history builds up.
export async function listXeroReconRuns(limit = 26): Promise<XeroReconRun[]> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("xero_recon_runs")
    .select("id, started_at, finished_at, status, orgs_total, orgs_done, triggered_by, notes")
    .order("started_at", { ascending: false })
    .limit(limit)
    .returns<RunRow[]>();

  if (error) {
    console.error("[xeroRecon] listXeroReconRuns failed:", error.message);
    return [];
  }
  return (data ?? []).map(hydrateRun);
}

export interface XeroReconRunReport {
  run: XeroReconRun;
  orgStatus: XeroReconOrgStatus[];
  accounts: XeroReconAccount[];
}

// Everything one report page-load needs for a single run: the run itself,
// its per-organisation rollup (with a delta against the immediately prior
// run so the table can show "+/- vs last run"), and every account row so
// the client can expand any organisation's row without another round trip.
export async function getXeroReconRunReport(runId: string): Promise<XeroReconRunReport | null> {
  const admin = getSupabaseAdmin();

  const { data: runRow, error: runError } = await admin
    .from("xero_recon_runs")
    .select("id, started_at, finished_at, status, orgs_total, orgs_done, triggered_by, notes")
    .eq("id", runId)
    .maybeSingle<RunRow>();
  if (runError) {
    console.error("[xeroRecon] getXeroReconRunReport (run) failed:", runError.message);
    return null;
  }
  if (!runRow) return null;

  const [{ data: orgRows, error: orgError }, { data: accountRows, error: accountError }, previous] = await Promise.all([
    admin.from("xero_recon_org_status").select("*").eq("run_id", runId).returns<OrgStatusRow[]>(),
    admin.from("xero_recon_accounts").select("*").eq("run_id", runId).order("org_name").returns<AccountRow[]>(),
    getPreviousRunOrgCounts(runRow.started_at),
  ]);
  if (orgError) {
    console.error("[xeroRecon] getXeroReconRunReport (org status) failed:", orgError.message);
    return null;
  }
  if (accountError) {
    console.error("[xeroRecon] getXeroReconRunReport (accounts) failed:", accountError.message);
    return null;
  }

  const orgStatus: XeroReconOrgStatus[] = (orgRows ?? []).map((r) => ({
    runId: r.run_id,
    orgName: r.org_name,
    xeroShortcode: r.xero_shortcode,
    customerId: r.customer_id,
    unreconciledCount: r.unreconciled_count,
    bankAccounts: r.bank_accounts,
    accountsWithItems: r.accounts_with_items,
    oldestUnreconciled: r.oldest_unreconciled,
    balanceGap: r.balance_gap === null ? 0 : Number(r.balance_gap),
    lastYfdLoginAt: r.last_yfd_login_at,
    lastYfdLoginUser: r.last_yfd_login_user,
    errors: r.errors,
    previousUnreconciledCount: previous.get(r.org_name) ?? null,
  }));

  return {
    run: hydrateRun(runRow),
    orgStatus,
    accounts: (accountRows ?? []).map(hydrateAccount),
  };
}

// The run immediately before the given one (by started_at), as a map of
// org name -> unreconciled count, for the "+/- vs previous run" column.
// Returns an empty map if there's no earlier run -- the column just shows
// no delta for the very first run on record.
async function getPreviousRunOrgCounts(beforeStartedAt: string): Promise<Map<string, number>> {
  const admin = getSupabaseAdmin();
  const { data: prevRun, error: prevRunError } = await admin
    .from("xero_recon_runs")
    .select("id")
    .lt("started_at", beforeStartedAt)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ id: string }>();
  if (prevRunError || !prevRun) return new Map();

  const { data, error } = await admin
    .from("xero_recon_org_status")
    .select("org_name, unreconciled_count")
    .eq("run_id", prevRun.id)
    .returns<{ org_name: string; unreconciled_count: number }[]>();
  if (error) return new Map();

  return new Map((data ?? []).map((r) => [r.org_name, r.unreconciled_count]));
}

export async function getLatestXeroReconRunId(): Promise<string | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("xero_recon_runs")
    .select("id")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ id: string }>();
  if (error) {
    console.error("[xeroRecon] getLatestXeroReconRunId failed:", error.message);
    return null;
  }
  return data?.id ?? null;
}
