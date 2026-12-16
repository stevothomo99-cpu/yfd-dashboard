import { NextRequest, NextResponse } from "next/server";
import { backfillAllRecurringSeries } from "@/lib/workflow";

// Vercel Cron only issues GET requests -- see vercel.json for the schedule.
//
// A recurring series now advances purely on the calendar, not on
// completion (see backfillSeriesOccurrences in lib/workflow.ts) -- this is
// the daily sweep that actually makes that happen for a series nobody's
// touched recently. Without it, a recurring task whose current occurrence
// is never completed would just sit there forever, with no later period's
// occurrence ever coming into existence -- invisible backlog, which for
// something like a monthly BAS is a real compliance risk, not just an
// untidy board. updateTask's own call to the same backfill function is
// just a same-save nicety on top of this; this cron is what covers every
// series that nobody happens to save today.
export const maxDuration = 60;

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

  const result = await backfillAllRecurringSeries();
  console.log(
    `[recurring-task-backfill] checked ${result.seriesChecked} series, created ${result.occurrencesCreated} occurrence(s)`
  );
  return NextResponse.json({ ok: true, ...result });
}
