import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import type { StaffMember } from "@/types/dashboard";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Moved here (from lib/mondayReport.ts, which re-exports both for every
// existing caller) so lib/workflow.ts can use AEST "today" for recurring
// task scheduling without importing mondayReport.ts, which itself imports
// from workflow.ts -- that would be circular.
//
// A Vercel Cron function runs in UTC, but "today" needs to be Brisbane's
// wall clock. QLD does not observe daylight saving, so this is a fixed
// +10h offset year-round (confirmed against the client names in this
// codebase, e.g. "IWC Caloundra" / "IWC Brisbane" -- a QLD-based practice).
const AEST_OFFSET_MS = 10 * 60 * 60 * 1000;

export function aestNow(): Date {
  return new Date(Date.now() + AEST_OFFSET_MS);
}

// yyyy-mm-dd for "today" in AEST, read off a UTC-shifted Date so the
// existing UTC-based date helpers (periodBounds/fyRange/getUTCDay etc.) see
// the right wall-clock day without needing their own timezone awareness.
export function aestTodayIso(): string {
  return aestNow().toISOString().slice(0, 10);
}

const AUD = new Intl.NumberFormat("en-AU", {
  style: "currency",
  currency: "AUD",
  maximumFractionDigits: 0,
});

export function fmtCurrency(value: number): string {
  return AUD.format(value);
}

export function fmtCompact(value: number): string {
  if (Math.abs(value) >= 1_000_000) {
    return "$" + (value / 1_000_000).toFixed(2) + "m";
  }
  if (Math.abs(value) >= 1_000) {
    return "$" + (value / 1_000).toFixed(1) + "k";
  }
  return "$" + value.toFixed(0);
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function fyYearFor(date: Date): number {
  const m = date.getMonth();
  const y = date.getFullYear();
  return m >= 6 ? y + 1 : y;
}

export function fyLabel(fyYear: number): string {
  return "FY" + String(fyYear).slice(-2);
}

export function fyRange(fyYear: number): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(fyYear - 1, 6, 1)),
    end: new Date(Date.UTC(fyYear, 5, 30, 23, 59, 59)),
  };
}

export type ChurnRange = "all" | "12m" | "fy" | "month" | "week" | "24h";

export function getRangeStart(range: ChurnRange, now: Date): Date | null {
  switch (range) {
    case "all":
      return null;
    case "12m": {
      const d = new Date(now);
      d.setMonth(d.getMonth() - 12);
      return d;
    }
    case "fy":
      return fyRange(fyYearFor(now)).start;
    case "month":
      return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    case "week": {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const day = d.getDay(); // 0 = Sunday, 1 = Monday, ...
      const diffToMonday = day === 0 ? 6 : day - 1;
      d.setDate(d.getDate() - diffToMonday);
      return d;
    }
    case "24h":
      return new Date(now.getTime() - 24 * 60 * 60 * 1000);
  }
}

// Builds a minimal display-only StaffMember list from anything carrying an
// assigneeId/assigneeName — used to drive StaffSlicer on pages backed by
// live Karbon data, where full XPM-derived staff stats aren't available.
export function staffFromAssignees<T extends { assigneeId: string; assigneeName: string }>(
  items: T[],
): StaffMember[] {
  const seen = new Map<string, StaffMember>();
  for (const item of items) {
    if (!item.assigneeId || seen.has(item.assigneeId)) continue;
    seen.set(item.assigneeId, {
      id: item.assigneeId,
      name: item.assigneeName || "Unassigned",
      initials: initialsOf(item.assigneeName || "??"),
      xpmRole: "Manager",
      score: 0,
      billableHours: 0,
      nonBillableHours: 0,
      billablePct: 0,
      tasksDone: 0,
      tasksOverdue: 0,
      basOverdue: 0,
      dailyHours: [],
      included: true,
    });
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

const SHORT_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// Renders a YYYY-MM-DD date (or an ISO timestamp carrying one) as
// DD-MMM-YYYY, e.g. "09-Aug-2026". Parses the calendar date directly out of
// the string instead of going through `new Date(...)`, so a plain
// YYYY-MM-DD value is never shifted a day by the viewer's timezone the way
// `new Date("2026-08-09").toLocaleDateString()` can be in negative-UTC-offset
// zones. Returns "—" (matching the "no value" convention used elsewhere in
// the dashboard) for null/undefined/empty/unparseable input rather than
// throwing.
export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return "—";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "—";
  return `${String(day).padStart(2, "0")}-${SHORT_MONTHS[month - 1]}-${year}`;
}

// A to-do's display name: the owner's rename if they've set one, otherwise
// the forwarded email's Subject header. Every surface that shows a to-do --
// including the Task created when one is converted -- goes through here, so
// a renamed item reads consistently instead of reverting to the raw subject
// in places that forgot about the override.
export function todoDisplayName(todo: { title: string | null; subject: string }): string {
  return todo.title?.trim() || todo.subject;
}
