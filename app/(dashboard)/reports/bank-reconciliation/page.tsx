import BankReconciliationPageClient from "./BankReconciliationPageClient";
import { getLatestXeroReconRunId, getXeroReconRunReport, listXeroReconRuns } from "@/lib/xeroRecon";

// Server entry point for the Bank Reconciliation Status report -- see
// migrations/033_xero_recon_report.sql and lib/xeroRecon.ts. Nav-gated to
// admins only (components/layout/TopNav.tsx), same as Revenue by Client --
// no self-gate here either, consistent with that report.
//
// The latest run is fetched server-side so the page opens already showing
// something; switching to an earlier week from the run picker is a
// client-side fetch (see /api/reports/bank-reconciliation), same pattern
// Revenue by Client uses for its date-range picker.
export default async function BankReconciliationReportPage() {
  const runs = await listXeroReconRuns();
  const latestRunId = runs[0]?.id ?? (await getLatestXeroReconRunId());
  const initialReport = latestRunId ? await getXeroReconRunReport(latestRunId) : null;

  return <BankReconciliationPageClient runs={runs} initialReport={initialReport} />;
}
