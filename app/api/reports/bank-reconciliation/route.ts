import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/auth";
import { getXeroReconRunReport } from "@/lib/xeroRecon";

// Backs the report's run picker -- the page itself server-fetches the
// latest run, and this is hit client-side only when switching to an
// earlier week, same pattern as /api/xero-accounting/revenue-by-client.
export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const runId = request.nextUrl.searchParams.get("runId");
  if (!runId) {
    return NextResponse.json({ error: "runId is required." }, { status: 400 });
  }

  const report = await getXeroReconRunReport(runId);
  if (!report) {
    return NextResponse.json({ error: "Run not found." }, { status: 404 });
  }
  return NextResponse.json(report);
}
