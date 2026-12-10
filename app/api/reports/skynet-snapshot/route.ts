import { NextRequest, NextResponse } from "next/server";
import { runSkynetSnapshot } from "@/lib/skynetSnapshot";

// Vercel Cron only issues GET requests -- see vercel.json for the schedule
// (Thursday 20:00 UTC = Friday 06:00 AEST, QLD has no DST). Writes the
// weekly SkyNet snapshot (client hours vs fees, staff hours, overdue
// debtors) to Supabase ahead of SkyNet's Friday report -- see
// lib/skynetSnapshot.ts. Sends nothing.
//
// Same fan-out as the timesheet sync (XPM time per staff member) plus three
// Xero revenue windows and the debtors list, so it gets the same ceiling.
export const maxDuration = 300;

function authorize(request: NextRequest): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false; // fail closed -- no secret configured means no trigger accepted
  const header = request.headers.get("authorization");
  return header === `Bearer ${expected}`;
}

export async function GET(request: NextRequest) {
  if (!authorize(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const result = await runSkynetSnapshot();
    return NextResponse.json(result, { status: result.status === "failed" ? 502 : 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[skynet-snapshot]", message);
    return NextResponse.json({ status: "failed", error: message }, { status: 500 });
  }
}
