"use client";

import { useMemo, useState } from "react";
import PageHeader from "@/components/dashboard/PageHeader";
import { aestTodayIso, fmtCurrency } from "@/lib/utils";
import type { XeroReconAccount, XeroReconOrgStatus, XeroReconRun, XeroReconRunReport } from "@/lib/xeroRecon";

interface BankReconciliationPageClientProps {
  runs: XeroReconRun[];
  initialReport: XeroReconRunReport | null;
}

const RED = "#A32D2D";
const AMBER = "#D97706";
const DIM = "#888780";
const INK = "#111111";
const BORDER = "0.5px solid #e1e0d9";

// oldest_unreconciled is a plain DATE column (no time zone, so its string
// is already the right calendar day everywhere). last_yfd_login_at and
// finished_at are timestamptz -- their calendar day depends on the zone, so
// those are converted to Brisbane's wall-clock date (same fixed +10h offset
// as lib/utils' aestNow -- QLD has no DST) before being treated as a date.
function brisbaneDateIso(iso: string): string {
  return new Date(new Date(iso).getTime() + 10 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function daysSince(dateIso: string, todayIso: string): number {
  const ms = new Date(todayIso + "T00:00:00Z").getTime() - new Date(dateIso.slice(0, 10) + "T00:00:00Z").getTime();
  return Math.round(ms / (24 * 60 * 60 * 1000));
}

function fmtDate(dateIso: string | null): string {
  if (!dateIso) return "—";
  return new Date(dateIso.slice(0, 10) + "T00:00:00Z").toLocaleDateString("en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Australia/Brisbane",
  });
}

interface OrgRow extends XeroReconOrgStatus {
  ageDays: number | null;
  loginAgeDays: number | null;
  delta: number | null;
}

type SortKey = "orgName" | "unreconciledCount" | "accountsWithItems" | "oldestUnreconciled" | "lastYfdLoginAt" | "balanceGap";

// Default: most-overdue first, organisations with nothing to reconcile
// (oldestUnreconciled === null) pushed to the bottom regardless of sort
// direction -- same null-handling convention as Revenue by Client.
function sortOrgRows(rows: OrgRow[], sort: { key: SortKey; dir: 1 | -1 }): OrgRow[] {
  return [...rows].sort((a, b) => {
    const av = a[sort.key];
    const bv = b[sort.key];
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    if (typeof av === "string" || typeof bv === "string") {
      return String(av).localeCompare(String(bv)) * sort.dir;
    }
    return ((av as number) - (bv as number)) * sort.dir;
  });
}

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function downloadCsv(filename: string, rows: string[][]) {
  const csv = rows.map((r) => r.map(csvEscape).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BankReconciliationPageClient({ runs, initialReport }: BankReconciliationPageClientProps) {
  const today = aestTodayIso();

  const [report, setReport] = useState<XeroReconRunReport | null>(initialReport);
  const [selectedRunId, setSelectedRunId] = useState<string>(initialReport?.run.id ?? runs[0]?.id ?? "");
  const [loadingRun, setLoadingRun] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const [hasItemsOnly, setHasItemsOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "oldestUnreconciled", dir: 1 });
  const [expandedOrg, setExpandedOrg] = useState<string | null>(null);

  async function handleSelectRun(runId: string) {
    setSelectedRunId(runId);
    setExpandedOrg(null);
    if (report?.run.id === runId) return;
    setLoadingRun(true);
    setRunError(null);
    try {
      const res = await fetch(`/api/reports/bank-reconciliation?runId=${encodeURIComponent(runId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to load run");
      setReport(data as XeroReconRunReport);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : "Failed to load run");
    } finally {
      setLoadingRun(false);
    }
  }

  const orgRows: OrgRow[] = useMemo(() => {
    if (!report) return [];
    return report.orgStatus.map((o) => ({
      ...o,
      ageDays: o.oldestUnreconciled ? daysSince(o.oldestUnreconciled, today) : null,
      loginAgeDays: o.lastYfdLoginAt ? daysSince(brisbaneDateIso(o.lastYfdLoginAt), today) : null,
      delta: o.previousUnreconciledCount === null ? null : o.unreconciledCount - o.previousUnreconciledCount,
    }));
  }, [report, today]);

  const totalLines = useMemo(() => orgRows.reduce((sum, r) => sum + r.unreconciledCount, 0), [orgRows]);
  const totalOrgsWithItems = useMemo(() => orgRows.filter((r) => r.unreconciledCount > 0).length, [orgRows]);

  const filteredRows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return orgRows.filter((r) => {
      if (hasItemsOnly && r.unreconciledCount === 0) return false;
      if (term && !r.orgName.toLowerCase().includes(term)) return false;
      return true;
    });
  }, [orgRows, hasItemsOnly, search]);

  const rows = useMemo(() => sortOrgRows(filteredRows, sort), [filteredRows, sort]);

  function toggleSort(key: SortKey) {
    setSort((prev) => (prev.key === key ? { key, dir: (prev.dir * -1) as 1 | -1 } : { key, dir: 1 }));
  }

  function handleExportCsv() {
    const header = [
      "Organisation",
      "Unreconciled lines",
      "Lines vs previous run",
      "Bank accounts with items",
      "Bank accounts total",
      "Oldest unreconciled",
      "Last YFD login",
      "Last YFD login user",
      "Balance gap",
      "Issues",
    ];
    const body = rows.map((r) => [
      r.orgName,
      String(r.unreconciledCount),
      r.delta === null ? "" : String(r.delta),
      String(r.accountsWithItems),
      String(r.bankAccounts),
      r.oldestUnreconciled ?? "",
      r.lastYfdLoginAt ?? "",
      r.lastYfdLoginUser ?? "",
      r.balanceGap.toFixed(2),
      r.errors ?? "",
    ]);
    const filenameDate = report ? brisbaneDateIso(report.run.startedAt) : "export";
    downloadCsv(`bank-reconciliation-${filenameDate}.csv`, [header, ...body]);
  }

  const run = report?.run ?? null;
  const notes = run?.notes;
  const runErrorsList = Array.isArray(notes?.errors) ? (notes?.errors as string[]) : [];
  const finishedAgeDays = run?.finishedAt ? daysSince(brisbaneDateIso(run.finishedAt), today) : null;
  const showWarning = run && (run.status === "failed" || run.status === "partial" || (finishedAgeDays !== null && finishedAgeDays > 8));

  const expandedAccounts: XeroReconAccount[] = useMemo(() => {
    if (!expandedOrg || !report) return [];
    return report.accounts.filter((a) => a.orgName === expandedOrg);
  }, [expandedOrg, report]);

  return (
    <div>
      <PageHeader
        title="Bank Reconciliation Status"
        subtitle="Unreconciled bank statement lines per client Xero organisation, collected weekly by Sarah Connor (Steve's Xero agent). Not from the Xero API or connector -- those only show Xero-side entries awaiting a match, not the reconcile screen's bank feed lines."
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "14px",
          flexWrap: "wrap",
          padding: "10px 0 14px",
        }}
      >
        <div style={{ fontSize: "12px", color: DIM }}>
          {run ? (
            <>
              Last refreshed: <strong style={{ color: INK }}>{fmtDateTime(run.finishedAt)}</strong>
              {" · "}
              <span style={{ textTransform: "capitalize" }}>{run.status}</span>
              {" · "}
              {run.orgsDone ?? "—"} of {run.orgsTotal ?? "—"} organisations checked
            </>
          ) : (
            "No runs recorded yet."
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <label style={{ fontSize: "11px", color: DIM }}>Week</label>
          <select
            value={selectedRunId}
            onChange={(e) => void handleSelectRun(e.target.value)}
            style={selectStyle}
          >
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {fmtDate(brisbaneDateIso(r.startedAt))} ({r.status}
                {r.triggeredBy === "manual" ? ", manual" : ""})
              </option>
            ))}
          </select>
        </div>
      </div>

      {loadingRun ? <div style={{ fontSize: "12px", color: DIM, marginBottom: "10px" }}>Loading…</div> : null}
      {runError ? <div style={{ fontSize: "12px", color: RED, marginBottom: "10px" }}>{runError}</div> : null}

      {showWarning && run ? (
        <div
          style={{
            background: "#fdf3e7",
            border: `0.5px solid ${AMBER}`,
            borderRadius: "10px",
            padding: "10px 14px",
            marginBottom: "14px",
            fontSize: "12px",
            color: "#7a4a05",
          }}
        >
          {run.status === "failed" || run.status === "partial" ? (
            <div>
              This run is <strong>{run.status}</strong>
              {runErrorsList.length > 0 ? `: ${runErrorsList.join("; ")}` : "."}
            </div>
          ) : null}
          {finishedAgeDays !== null && finishedAgeDays > 8 ? (
            <div>Last refreshed {finishedAgeDays} days ago -- Sarah&apos;s weekly run may have been missed.</div>
          ) : null}
        </div>
      ) : null}

      <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap", marginBottom: "12px" }}>
        <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: INK }}>
          <input type="checkbox" checked={hasItemsOnly} onChange={(e) => setHasItemsOnly(e.target.checked)} />
          Has items to reconcile
        </label>
        <input
          type="text"
          placeholder="Search organisation…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ ...selectStyle, minWidth: "220px" }}
        />
        <div style={{ flex: 1 }} />
        <button type="button" onClick={handleExportCsv} style={exportButtonStyle}>
          Export CSV
        </button>
      </div>

      <div
        style={{
          background: "white",
          border: BORDER,
          borderRadius: "14px",
          padding: "1.1rem 1.2rem",
          overflowX: "auto",
        }}
      >
        <div style={{ minWidth: "1020px" }}>
          <div style={{ display: "flex", alignItems: "flex-end", gap: "12px", padding: "0 0 6px", borderBottom: BORDER }}>
            <SortHeadCell sortKey="orgName" sort={sort} onSort={toggleSort} flex>
              Organisation
            </SortHeadCell>
            <SortHeadCell sortKey="unreconciledCount" sort={sort} onSort={toggleSort}>
              Unreconciled lines
            </SortHeadCell>
            <SortHeadCell sortKey="accountsWithItems" sort={sort} onSort={toggleSort}>
              Bank accounts
            </SortHeadCell>
            <SortHeadCell sortKey="oldestUnreconciled" sort={sort} onSort={toggleSort}>
              Oldest unreconciled
            </SortHeadCell>
            <SortHeadCell sortKey="lastYfdLoginAt" sort={sort} onSort={toggleSort}>
              Last YFD login
            </SortHeadCell>
            <SortHeadCell sortKey="balanceGap" sort={sort} onSort={toggleSort}>
              Balance gap
            </SortHeadCell>
            <ReportHeadCell>Issues</ReportHeadCell>
          </div>

          {rows.length === 0 ? (
            <div style={{ fontSize: "12px", color: DIM, padding: "12px 0" }}>
              {report ? "No organisations match the current filters." : "No reconciliation data has been collected yet."}
            </div>
          ) : (
            rows.map((r) => (
              <OrgRowView
                key={r.orgName}
                row={r}
                expanded={expandedOrg === r.orgName}
                onToggle={() => setExpandedOrg(expandedOrg === r.orgName ? null : r.orgName)}
                accounts={expandedOrg === r.orgName ? expandedAccounts : []}
              />
            ))
          )}

          {rows.length > 0 ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "12px",
                padding: "10px 0 0",
                marginTop: "4px",
                borderTop: BORDER,
                fontSize: "12px",
                color: DIM,
              }}
            >
              <span>
                Total across all organisations: <strong style={{ color: INK }}>{totalLines}</strong> lines to
                reconcile across <strong style={{ color: INK }}>{totalOrgsWithItems}</strong> organisation
                {totalOrgsWithItems === 1 ? "" : "s"}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function OrgRowView({
  row,
  expanded,
  onToggle,
  accounts,
}: {
  row: OrgRow;
  expanded: boolean;
  onToggle: () => void;
  accounts: XeroReconAccount[];
}) {
  const ageColor = row.ageDays !== null && row.ageDays > 60 ? RED : row.ageDays !== null && row.ageDays > 30 ? AMBER : undefined;
  const loginColor =
    row.loginAgeDays !== null && row.loginAgeDays > 30 ? RED : row.loginAgeDays !== null && row.loginAgeDays > 14 ? AMBER : undefined;

  return (
    <div>
      <div
        onClick={onToggle}
        style={{
          display: "flex",
          alignItems: "center",
          gap: "12px",
          padding: "10px 0",
          borderBottom: BORDER,
          cursor: "pointer",
        }}
      >
        <div style={{ flex: 1, fontSize: "13px", fontWeight: 500, color: INK, display: "flex", alignItems: "center", gap: "6px" }}>
          <span style={{ fontSize: "10px", color: DIM, width: "10px", display: "inline-block" }}>{expanded ? "▾" : "▸"}</span>
          {row.xeroShortcode ? (
            <a
              href={`https://go.xero.com/app/!${row.xeroShortcode}/homepage`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              style={{ color: INK, textDecoration: "none" }}
            >
              {row.orgName}
            </a>
          ) : (
            row.orgName
          )}
        </div>
        <ReportCell>
          {row.unreconciledCount}
          {row.delta !== null && row.delta !== 0 ? (
            <span style={{ fontSize: "11px", color: row.delta > 0 ? RED : "#1a7f4b", marginLeft: "4px" }}>
              ({row.delta > 0 ? "+" : ""}
              {row.delta})
            </span>
          ) : null}
        </ReportCell>
        <ReportCell>
          {row.accountsWithItems} of {row.bankAccounts}
        </ReportCell>
        <ReportCell color={ageColor}>
          {row.oldestUnreconciled ? (
            <>
              {fmtDate(row.oldestUnreconciled)}
              <div style={{ fontSize: "10px", color: ageColor ?? DIM }}>{row.ageDays}d ago</div>
            </>
          ) : (
            "—"
          )}
        </ReportCell>
        <ReportCell color={loginColor}>
          {row.lastYfdLoginAt ? (
            <>
              {fmtDate(brisbaneDateIso(row.lastYfdLoginAt))}
              <div style={{ fontSize: "10px", color: loginColor ?? DIM }}>{row.lastYfdLoginUser ?? "—"}</div>
            </>
          ) : (
            "—"
          )}
        </ReportCell>
        <ReportCell>{fmtCurrency(row.balanceGap)}</ReportCell>
        <div style={{ width: "160px", flexShrink: 0, fontSize: "11px", color: RED, textAlign: "right" }}>{row.errors ?? ""}</div>
      </div>

      {expanded ? (
        <div style={{ padding: "6px 0 12px 24px", background: "#faf9f6" }}>
          {accounts.length === 0 ? (
            <div style={{ fontSize: "12px", color: DIM, padding: "8px 0" }}>No account detail recorded.</div>
          ) : (
            accounts.map((a) => (
              <div
                key={a.id}
                style={{ display: "flex", alignItems: "center", gap: "12px", padding: "6px 0", borderBottom: BORDER }}
              >
                <div style={{ flex: 1, fontSize: "12px", color: INK }}>
                  {a.accountName}
                  {a.accountLast4 ? <span style={{ color: DIM }}> •••• {a.accountLast4}</span> : null}
                </div>
                <div style={{ width: "140px", flexShrink: 0, fontSize: "12px", textAlign: "right", color: INK }}>
                  {a.unreconciledCount} line{a.unreconciledCount === 1 ? "" : "s"}
                </div>
                <div style={{ width: "140px", flexShrink: 0, fontSize: "12px", textAlign: "right", color: DIM }}>
                  {a.oldestUnreconciled ? fmtDate(a.oldestUnreconciled) : "—"}
                </div>
                <div style={{ width: "140px", flexShrink: 0, fontSize: "12px", textAlign: "right", color: INK }}>
                  Stmt {a.statementBalance !== null ? fmtCurrency(a.statementBalance) : "—"}
                </div>
                <div style={{ width: "160px", flexShrink: 0, fontSize: "12px", textAlign: "right", color: INK }}>
                  Xero {a.xeroBalance !== null ? fmtCurrency(a.xeroBalance) : "—"}
                </div>
                {a.error ? <div style={{ width: "160px", flexShrink: 0, fontSize: "11px", color: RED, textAlign: "right" }}>{a.error}</div> : null}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function ReportHeadCell({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        width: "160px",
        flexShrink: 0,
        textAlign: "right",
        fontSize: "10px",
        textTransform: "uppercase",
        letterSpacing: "0.04em",
        color: DIM,
      }}
    >
      {children}
    </div>
  );
}

function SortHeadCell({
  sortKey,
  sort,
  onSort,
  flex,
  children,
}: {
  sortKey: SortKey;
  sort: { key: SortKey; dir: 1 | -1 };
  onSort: (key: SortKey) => void;
  flex?: boolean;
  children: React.ReactNode;
}) {
  const active = sort.key === sortKey;
  return (
    <button
      type="button"
      onClick={() => onSort(sortKey)}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: flex ? "flex-start" : "flex-end",
        gap: "4px",
        flex: flex ? 1 : undefined,
        width: flex ? undefined : "160px",
        flexShrink: 0,
        background: "none",
        border: "none",
        padding: 0,
        cursor: "pointer",
        fontSize: "10px",
        textTransform: "uppercase",
        letterSpacing: "0.04em",
        color: active ? "#2a78d6" : DIM,
      }}
    >
      {children}
      <span style={{ fontSize: "9px", visibility: active ? "visible" : "hidden" }}>{sort.dir === 1 ? "▲" : "▼"}</span>
    </button>
  );
}

function ReportCell({ children, color }: { children: React.ReactNode; color?: string }) {
  return (
    <div
      style={{
        width: "160px",
        flexShrink: 0,
        textAlign: "right",
        fontSize: "13px",
        fontWeight: 500,
        color: color ?? INK,
      }}
    >
      {children}
    </div>
  );
}

const selectStyle: React.CSSProperties = {
  fontSize: "12px",
  padding: "6px 10px",
  borderRadius: "8px",
  border: BORDER,
  background: "white",
  color: INK,
  outline: "none",
  fontFamily: "inherit",
};

const exportButtonStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  padding: "7px 14px",
  borderRadius: "999px",
  background: "#111111",
  color: "white",
  border: "none",
  cursor: "pointer",
};
