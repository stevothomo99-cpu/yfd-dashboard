"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import PageHeader from "@/components/dashboard/PageHeader";
import StatusFilter, { type StatusFilterValue } from "@/components/layout/StatusFilter";
import NewTaskModal from "@/components/dashboard/NewTaskModal";
import DeleteTaskDialog from "@/components/dashboard/DeleteTaskDialog";
import MoveTaskModal from "@/components/dashboard/MoveTaskModal";
import CombineTaskModal from "@/components/dashboard/CombineTaskModal";
import AiBadge from "@/components/dashboard/AiBadge";
import { formatDate } from "@/lib/utils";
import type {
  TaskWithDetails,
  WorkflowCustomer,
  WorkflowStaff,
  WorkflowStatus,
  WorkflowTaskType,
} from "@/types/workflow";

interface MyWorkPageClientProps {
  allStaff: WorkflowStaff[];
  isAdmin: boolean;
  hasSessionMatch: boolean;
  defaultStaffId: string | null;
  defaultStaffName: string | null;
  initialTasks: TaskWithDetails[];
  clients: WorkflowCustomer[];
  staffOptions: WorkflowStaff[];
  statuses: WorkflowStatus[];
  taskTypes: WorkflowTaskType[];
}

const RECURRENCE_LABEL: Record<TaskWithDetails["recurrence"], string> = {
  none: "One-off",
  daily: "Daily",
  weekly: "Weekly",
  fortnightly: "Fortnightly",
  monthly: "Monthly",
  quarterly: "Quarterly",
};

type MasterView = "all" | "overdue" | "today" | "week" | "month" | "other" | "completed";

const MASTER_VIEWS: { value: MasterView; label: string }[] = [
  { value: "all", label: "All Work" },
  { value: "overdue", label: "Overdue" },
  { value: "today", label: "Due today" },
  { value: "week", label: "Due this week" },
  { value: "month", label: "Due this month" },
  { value: "other", label: "Other" },
  { value: "completed", label: "Completed" },
];

type SortField =
  | "title"
  | "customerName"
  | "typeName"
  | "statusName"
  | "ownerName"
  | "assignedToName"
  | "startDate"
  | "dueDate";
type SortDir = "asc" | "desc";

const COLUMNS: { field: SortField; label: string }[] = [
  { field: "assignedToName", label: "Assigned to" },
  { field: "customerName", label: "Client" },
  { field: "startDate", label: "Start" },
  { field: "title", label: "Name" },
  { field: "typeName", label: "Category" },
  { field: "statusName", label: "Status" },
  { field: "dueDate", label: "Due" },
  { field: "ownerName", label: "Owner" },
];

// Owner is the permanent assignee (tasks.assignee_id); Assigned To is
// whoever currently has it in practice -- the temp assignee if a temporary
// reassignment is active, otherwise the same person as Owner.
function ownerName(t: TaskWithDetails): string {
  return t.assigneeName ?? "Unassigned";
}
function assignedToName(t: TaskWithDetails): string {
  return t.tempAssigneeName ?? t.assigneeName ?? "Unassigned";
}

const FIELD_GETTERS: Record<SortField, (t: TaskWithDetails) => string> = {
  title: (t) => t.title,
  customerName: (t) => t.customerName,
  typeName: (t) => t.typeName ?? "",
  statusName: (t) => t.statusName,
  ownerName,
  assignedToName,
  startDate: (t) => t.startDate ?? "9999-99-99",
  dueDate: (t) => t.dueDate ?? "9999-99-99",
};

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function endOfMonth(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}

// Buckets are cumulative by Start Date, same convention the old due-this-week
// view used (it already folded overdue in) -- so "this week" and "this
// month" surface everything that needs attention by that point, not just the
// items landing exactly in that slice.
function startBucketOf(
  t: TaskWithDetails,
  today: string,
  weekEnd: string,
  monthEnd: string
): "overdue" | "today" | "week" | "month" | "other" {
  const start = t.startDate;
  if (!start) return "other";
  if (start < today) return "overdue";
  if (start === today) return "today";
  if (start <= weekEnd) return "week";
  if (start <= monthEnd) return "month";
  return "other";
}

// "Overdue" isn't a real row in the statuses table -- it's this same
// date-derived bucket surfaced as a selectable option inside the Status
// filter (in addition to the existing standalone "Overdue" master view).
// Kept in lock-step with toneOf()/startBucketOf() below rather than
// re-deriving the "is this late" rule a second time.
function isOverdueTask(t: TaskWithDetails, today: string): boolean {
  if (t.statusIsComplete) return false;
  return startBucketOf(t, today, today, today) === "overdue";
}

const OVERDUE_OPTION = "Overdue";

// Seeded with roughly the widths these columns render at naturally (long
// enough for their content + sort arrow, chip columns a bit narrower than
// free-text ones). Session-only, like columnOrder -- not persisted.
const DEFAULT_COLUMN_WIDTHS: Record<SortField, number> = {
  assignedToName: 140,
  customerName: 160,
  startDate: 110,
  title: 260,
  typeName: 140,
  statusName: 140,
  dueDate: 110,
  ownerName: 140,
};
const ACTIONS_COLUMN_WIDTH = 64;
const MIN_COLUMN_WIDTH = 72;

export default function MyWorkPageClient({
  allStaff,
  isAdmin,
  hasSessionMatch,
  defaultStaffId,
  defaultStaffName,
  initialTasks,
  clients,
  staffOptions,
  statuses,
  taskTypes,
}: MyWorkPageClientProps) {
  const [staffId, setStaffId] = useState<string | null>(defaultStaffId);
  const [tasks, setTasks] = useState<TaskWithDetails[]>(initialTasks);
  const [loading, setLoading] = useState(false);
  const [showNewTask, setShowNewTask] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskWithDetails | null>(null);
  const [deletingTask, setDeletingTask] = useState<TaskWithDetails | null>(null);
  const [movingTask, setMovingTask] = useState<TaskWithDetails | null>(null);
  const [combiningTask, setCombiningTask] = useState<TaskWithDetails | null>(null);

  // Defaults to "Due this week" -- everything that needs to start in the
  // next 7 days (cumulative with overdue/today) is what a person wants to
  // see the moment they land here; "All Work" is one click away.
  const [view, setView] = useState<MasterView>("week");
  const [search, setSearch] = useState("");
  const [showFilters, setShowFilters] = useState(true);
  const [clientFilter, setClientFilter] = useState<string>("");
  const [typeFilter, setTypeFilter] = useState<string>("");
  // Defaults to excluding whatever status(es) are marked complete, so a
  // completed backlog doesn't clutter the default view -- computed from the
  // actual data rather than hardcoding "Completed" as a literal.
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>(() => ({
    selected: Array.from(new Set(initialTasks.filter((t) => t.statusIsComplete).map((t) => t.statusName))),
    mode: "exclude",
  }));
  // Defaults to "Me" -- the logged-in viewer's own board, not the full
  // Partner/Manager rollup -- but stays fully changeable via the dropdown.
  const [ownerFilter, setOwnerFilter] = useState<string>(defaultStaffName ?? "");
  const [assignedToFilter, setAssignedToFilter] = useState<string>("");
  const [startFrom, setStartFrom] = useState<string>("");
  const [startTo, setStartTo] = useState<string>("");
  const [sortField, setSortField] = useState<SortField>("dueDate");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [columnOrder, setColumnOrder] = useState<SortField[]>(() => COLUMNS.map((c) => c.field));
  const [dragField, setDragField] = useState<SortField | null>(null);

  // Independent of columnOrder -- a column keeps its width regardless of
  // where it's dragged to, and reordering never touches this map. Session-
  // only, same as columnOrder: resets to the defaults on page load.
  const [columnWidths, setColumnWidths] = useState<Record<SortField, number>>(DEFAULT_COLUMN_WIDTHS);
  const resizingRef = useRef<{ field: SortField; startX: number; startWidth: number } | null>(null);

  const orderedColumns = useMemo(
    () => columnOrder.map((field) => COLUMNS.find((c) => c.field === field)!),
    [columnOrder]
  );

  function handleColumnDrop(targetField: SortField) {
    if (!dragField || dragField === targetField) {
      setDragField(null);
      return;
    }
    setColumnOrder((prev) => {
      const next = [...prev];
      const fromIdx = next.indexOf(dragField);
      const toIdx = next.indexOf(targetField);
      next.splice(fromIdx, 1);
      next.splice(toIdx, 0, dragField);
      return next;
    });
    setDragField(null);
  }

  const handleResizeMouseMove = useCallback((e: MouseEvent) => {
    const r = resizingRef.current;
    if (!r) return;
    const delta = e.clientX - r.startX;
    const nextWidth = Math.max(MIN_COLUMN_WIDTH, r.startWidth + delta);
    setColumnWidths((prev) => (prev[r.field] === nextWidth ? prev : { ...prev, [r.field]: nextWidth }));
  }, []);

  const handleResizeMouseUp = useCallback(() => {
    resizingRef.current = null;
    document.removeEventListener("mousemove", handleResizeMouseMove);
    document.removeEventListener("mouseup", handleResizeMouseUp);
  }, [handleResizeMouseMove]);

  const handleResizeMouseDown = useCallback(
    (field: SortField, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      resizingRef.current = { field, startX: e.clientX, startWidth: columnWidths[field] };
      document.addEventListener("mousemove", handleResizeMouseMove);
      document.addEventListener("mouseup", handleResizeMouseUp);
    },
    [columnWidths, handleResizeMouseMove, handleResizeMouseUp]
  );

  // Drag-cleanup safety net -- if the component unmounts mid-drag (e.g. the
  // admin "viewing as" board switch re-renders it away), don't leak the
  // document listeners.
  useEffect(() => {
    return () => {
      document.removeEventListener("mousemove", handleResizeMouseMove);
      document.removeEventListener("mouseup", handleResizeMouseUp);
    };
  }, [handleResizeMouseMove, handleResizeMouseUp]);

  // Shared re-fetch used both by the admin "viewing as" override and by the
  // New Task modal's post-create refresh. Admins pass staffId explicitly (the
  // board they're currently viewing); everyone else's board is resolved from
  // their session email server-side, so staffId is only ever forwarded when
  // this session is an admin (matching the auth rule in the API route).
  const refreshTasks = useCallback(
    async (nextStaffId: string | null) => {
      setLoading(true);
      try {
        const url = isAdmin && nextStaffId ? `/api/workflow/my-work?staffId=${nextStaffId}` : "/api/workflow/my-work";
        const res = await fetch(url);
        const data = await res.json();
        setTasks(data.tasks ?? []);
      } finally {
        setLoading(false);
      }
    },
    [isAdmin]
  );

  async function handleStaffChange(nextStaffId: string) {
    setStaffId(nextStaffId);
    await refreshTasks(nextStaffId);
  }

  // Every task in `tasks` already came back from this session's own
  // getWorkBoardForStaff() (or, for an admin, a board they deliberately
  // chose to view) -- the same scope the server's canModifyTask check
  // enforces on PATCH/DELETE. So the only real client-side gate is "is
  // there an acting identity at all": admins always have one, and a
  // non-admin only ever reaches this table once their own staff record
  // resolved (see the early EmptyState return above otherwise). Hiding the
  // buttons is just a UX nicety either way -- the API route is the actual
  // boundary.
  const canModifyTasks = isAdmin || Boolean(defaultStaffId);

  // One-field edit from the table's Category/Status chip -- see
  // QuickChipPicker -- instead of opening the full Edit Task modal just to
  // flip a single value.
  async function handleQuickFieldUpdate(taskId: string, patch: { statusId?: string; typeId?: string | null }) {
    const res = await fetch(`/api/workflow/tasks/${taskId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      await refreshTasks(staffId);
    } else {
      const data = await res.json().catch(() => ({}));
      window.alert(data.error ?? "Failed to update task");
    }
  }

  async function deleteTaskRequest(taskId: string, scope: "occurrence" | "series") {
    const res = await fetch(`/api/workflow/tasks/${taskId}${scope === "series" ? "?scope=series" : ""}`, {
      method: "DELETE",
    });
    if (res.ok) {
      await refreshTasks(staffId);
    } else {
      const data = await res.json().catch(() => ({}));
      window.alert(data.error ?? "Failed to delete task");
    }
  }

  // A one-off task keeps the plain confirm it always had. A recurring one
  // needs a third option beyond confirm()'s OK/Cancel -- see
  // DeleteTaskDialog -- since "delete" is ambiguous once other occurrences
  // are linked to it.
  function handleDelete(t: TaskWithDetails) {
    if (t.recurrence === "none") {
      if (window.confirm(`Delete "${t.title}"? This can't be undone.`)) {
        deleteTaskRequest(t.id, "occurrence");
      }
      return;
    }
    setDeletingTask(t);
  }

  const today = todayIso();
  const weekEnd = addDays(today, 6);
  const monthEnd = endOfMonth(today);

  const clientOptions = useMemo(
    () => Array.from(new Set(tasks.map((t) => t.customerName))).sort(),
    [tasks]
  );
  const typeOptions = useMemo(
    () => Array.from(new Set(tasks.map((t) => t.typeName).filter((n): n is string => Boolean(n)))).sort(),
    [tasks]
  );
  const statusOptions = useMemo(
    () => Array.from(new Set([...tasks.map((t) => t.statusName), OVERDUE_OPTION])).sort(),
    [tasks]
  );
  const ownerOptions = useMemo(
    () => Array.from(new Set([...(defaultStaffName ? [defaultStaffName] : []), ...tasks.map(ownerName)])).sort(),
    [tasks, defaultStaffName]
  );
  const assignedToOptions = useMemo(() => Array.from(new Set(tasks.map(assignedToName))).sort(), [tasks]);

  const filtered = useMemo(() => {
    let rows = tasks;

    if (view === "completed") {
      rows = rows.filter((t) => t.statusIsComplete);
    } else if (view !== "all") {
      const targets: Record<Exclude<MasterView, "all" | "completed">, ("overdue" | "today" | "week" | "month" | "other")[]> = {
        overdue: ["overdue"],
        today: ["today"],
        week: ["overdue", "today", "week"],
        month: ["overdue", "today", "week", "month"],
        other: ["other"],
      };
      const wanted = targets[view];
      rows = rows.filter((t) => wanted.includes(startBucketOf(t, today, weekEnd, monthEnd)));
    }

    if (clientFilter) rows = rows.filter((t) => t.customerName === clientFilter);
    if (typeFilter) rows = rows.filter((t) => t.typeName === typeFilter);
    if (ownerFilter) rows = rows.filter((t) => ownerName(t) === ownerFilter);
    if (assignedToFilter) rows = rows.filter((t) => assignedToName(t) === assignedToFilter);
    if (startFrom) rows = rows.filter((t) => t.startDate && t.startDate >= startFrom);
    if (startTo) rows = rows.filter((t) => t.startDate && t.startDate <= startTo);

    // The master "Completed" view is an explicit request to see completed
    // items -- don't let the default exclude-completed status filter fight
    // it and produce an empty list.
    //
    // "Overdue" isn't a real rawStatus, so this can't just delegate to
    // applyStatusFilter's single-string contract (still used unchanged by
    // Tasks/BAS). Instead each task carries the *set* of status labels it
    // matches -- its real status, plus "Overdue" when isOverdueTask() says
    // so -- and membership is OR'd across that set, same include/exclude
    // semantics as applyStatusFilter: "Show only: Overdue, Open" matches a
    // task if either tag is selected; "Hide: Overdue" drops it regardless of
    // its real status.
    if (view !== "completed" && statusFilter.selected.length > 0) {
      rows = rows.filter((t) => {
        const tags = isOverdueTask(t, today) ? [t.statusName, OVERDUE_OPTION] : [t.statusName];
        const inSet = statusFilter.selected.some((s) => tags.includes(s));
        return statusFilter.mode === "include" ? inSet : !inSet;
      });
    }

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      rows = rows.filter(
        (t) => t.title.toLowerCase().includes(q) || t.customerName.toLowerCase().includes(q)
      );
    }

    const dir = sortDir === "asc" ? 1 : -1;
    const getField = FIELD_GETTERS[sortField];
    return [...rows].sort((a, b) => dir * getField(a).localeCompare(getField(b)));
  }, [
    tasks,
    view,
    clientFilter,
    typeFilter,
    statusFilter,
    ownerFilter,
    assignedToFilter,
    startFrom,
    startTo,
    search,
    sortField,
    sortDir,
    today,
    weekEnd,
    monthEnd,
  ]);

  function handleSort(field: SortField) {
    if (field === sortField) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
  }

  if (!staffId) {
    return (
      <div>
        <PageHeader title="My Work" subtitle="Overdue, due-this-week, and upcoming work items" />
        <EmptyState
          message={
            hasSessionMatch
              ? "No staff records yet -- add a row to the staff table to trial this view."
              : "No staff record is linked to your login email yet. Ask an admin to add one with a matching email so your board can be resolved."
          }
        />
      </div>
    );
  }

  return (
    <div style={pageWideStyle}>
      <PageHeader
        title="My Work"
        subtitle={
          isAdmin
            ? "Practice work items, scoped by Partner > Manager > Staff -- resolved from your login email"
            : "Your work items, scoped by your role -- resolved from your login email"
        }
      />

      {isAdmin ? (
        <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "10px", flexWrap: "wrap" }}>
          <select value={staffId} onChange={(e) => handleStaffChange(e.target.value)} style={selectStyle}>
            {allStaff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.isAgent ? "AI agent" : s.role})
              </option>
            ))}
          </select>
          <span style={{ fontSize: "11px", color: "#888780" }}>
            Admin override -- {hasSessionMatch ? "defaults to your own board" : `no staff row matches your login, showing ${defaultStaffName ?? "the first staff member"} by default`}.
          </span>
        </div>
      ) : null}

      {/* Master row: view selector + add filter + search, Karbon "All Work" style */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "10px",
          padding: "10px 0",
          borderBottom: "0.5px solid #e1e0d9",
          flexWrap: "wrap",
        }}
      >
        <select value={view} onChange={(e) => setView(e.target.value as MasterView)} style={masterSelectStyle}>
          {MASTER_VIEWS.map((v) => (
            <option key={v.value} value={v.value}>
              {v.label}
            </option>
          ))}
        </select>

        <button type="button" onClick={() => setShowFilters((s) => !s)} style={addFilterStyle}>
          {showFilters ? "Hide filters" : "+ Add filter"}
        </button>

        <button type="button" onClick={() => setShowNewTask(true)} style={newTaskButtonStyle}>
          + New Task
        </button>

        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name, client…"
          style={searchStyle}
        />

        <span style={{ marginLeft: "auto", fontSize: "12px", color: "#888780" }}>
          {filtered.length} work item{filtered.length === 1 ? "" : "s"}
        </span>
      </div>

      {showFilters ? (
        <div style={{ display: "flex", gap: "10px", alignItems: "center", padding: "10px 0", flexWrap: "wrap" }}>
          <select value={clientFilter} onChange={(e) => setClientFilter(e.target.value)} style={selectStyle}>
            <option value="">All clients</option>
            {clientOptions.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} style={selectStyle}>
            <option value="">All categories</option>
            {typeOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <StatusFilter options={statusOptions} value={statusFilter} onChange={setStatusFilter} />

          <select value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value)} style={selectStyle}>
            <option value="">All owners</option>
            {ownerOptions.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>

          <select value={assignedToFilter} onChange={(e) => setAssignedToFilter(e.target.value)} style={selectStyle}>
            <option value="">All assigned to</option>
            {assignedToOptions.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>

          <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#888780" }}>
            Start
            <input type="date" value={startFrom} onChange={(e) => setStartFrom(e.target.value)} style={dateInputStyle} />
            to
            <input type="date" value={startTo} onChange={(e) => setStartTo(e.target.value)} style={dateInputStyle} />
          </label>

          {ownerFilter || assignedToFilter || startFrom || startTo || clientFilter || typeFilter || statusFilter.selected.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setClientFilter("");
                setTypeFilter("");
                setOwnerFilter("");
                setAssignedToFilter("");
                setStartFrom("");
                setStartTo("");
                setStatusFilter({ selected: [], mode: "exclude" });
              }}
              style={{ fontSize: "11px", color: "#888780", background: "none", border: "none", cursor: "pointer", padding: 0 }}
            >
              Clear all
            </button>
          ) : null}
        </div>
      ) : null}

      {loading ? (
        <EmptyState message="Loading…" />
      ) : filtered.length === 0 ? (
        <EmptyState message="No work items match the current filters." />
      ) : (
        <div style={{ background: "white", border: "0.5px solid #e1e0d9", borderRadius: "14px", overflow: "hidden", marginTop: "12px" }}>
          <div style={{ overflowX: "auto", maxHeight: "calc(100vh - 260px)", overflowY: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "1080px", tableLayout: "fixed" }}>
              <colgroup>
                {orderedColumns.map((col) => (
                  <col key={col.field} style={{ width: `${columnWidths[col.field]}px` }} />
                ))}
                {canModifyTasks ? <col style={{ width: `${ACTIONS_COLUMN_WIDTH}px` }} /> : null}
              </colgroup>
              <thead>
                <tr style={{ background: "#f5f4f0", borderBottom: "0.5px solid #e1e0d9" }}>
                  {orderedColumns.map((col) => (
                    <th
                      key={col.field}
                      draggable
                      onDragStart={() => setDragField(col.field)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleColumnDrop(col.field);
                      }}
                      onDragEnd={() => setDragField(null)}
                      onClick={() => handleSort(col.field)}
                      title="Click to sort · drag to reorder"
                      style={{
                        ...thStyle,
                        cursor: "grab",
                        userSelect: "none",
                        opacity: dragField === col.field ? 0.4 : 1,
                      }}
                    >
                      <span style={{ color: "#c7c5bc", marginRight: "4px" }}>⠿</span>
                      {col.label}
                      {sortField === col.field ? (sortDir === "asc" ? " ▲" : " ▼") : ""}
                      <span
                        draggable={false}
                        onMouseDown={(e) => handleResizeMouseDown(col.field, e)}
                        onClick={(e) => e.stopPropagation()}
                        title="Drag to resize column"
                        style={resizeHandleStyle}
                      />
                    </th>
                  ))}
                  {canModifyTasks ? <th style={{ ...thStyle, cursor: "default" }}>Actions</th> : null}
                </tr>
              </thead>
              <tbody>
                {filtered.map((t) => {
                  const tone = toneOf(t, today, weekEnd);
                  const textColor = tone === "completed" ? "#a8a69f" : "#111111";
                  const cell: React.CSSProperties = { ...tdStyle, color: textColor };
                  return (
                    <tr
                      key={t.id}
                      style={{ ...rowStyle(tone), cursor: canModifyTasks ? "pointer" : "default" }}
                      onClick={canModifyTasks ? () => setEditingTask(t) : undefined}
                    >
                      {orderedColumns.map((col) => {
                        const extra: React.CSSProperties =
                          col.field === "title"
                            ? { fontWeight: 500 }
                            : col.field === "startDate" || col.field === "dueDate"
                              ? { whiteSpace: "nowrap" }
                              : {};
                        return (
                          <td key={col.field} style={{ ...cell, ...extra }}>
                            {renderCell(col.field, t, staffId, statuses, taskTypes, canModifyTasks, handleQuickFieldUpdate)}
                          </td>
                        );
                      })}
                      {canModifyTasks ? (
                        <td style={{ ...cell, whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                          <RowActionsMenu
                            onEdit={() => setEditingTask(t)}
                            onMove={() => setMovingTask(t)}
                            onCombine={() => setCombiningTask(t)}
                            onDelete={() => handleDelete(t)}
                          />
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showNewTask ? (
        <NewTaskModal
          onClose={() => setShowNewTask(false)}
          onCreated={() => refreshTasks(staffId)}
          clients={clients}
          staff={staffOptions}
          statuses={statuses}
          taskTypes={taskTypes}
        />
      ) : null}

      {editingTask ? (
        <NewTaskModal
          onClose={() => setEditingTask(null)}
          onCreated={() => refreshTasks(staffId)}
          onDeleted={() => refreshTasks(staffId)}
          clients={clients}
          staff={staffOptions}
          statuses={statuses}
          taskTypes={taskTypes}
          editTask={editingTask}
        />
      ) : null}

      {deletingTask ? (
        <DeleteTaskDialog
          task={deletingTask}
          onClose={() => setDeletingTask(null)}
          onConfirm={(scope) => {
            const task = deletingTask;
            setDeletingTask(null);
            deleteTaskRequest(task.id, scope);
          }}
        />
      ) : null}

      {movingTask ? (
        <MoveTaskModal
          task={movingTask}
          clients={clients}
          onClose={() => setMovingTask(null)}
          onMoved={() => refreshTasks(staffId)}
        />
      ) : null}

      {combiningTask ? (
        <CombineTaskModal
          task={combiningTask}
          candidates={tasks.filter((t) => t.id !== combiningTask.id)}
          onClose={() => setCombiningTask(null)}
          onCombined={() => refreshTasks(staffId)}
        />
      ) : null}
    </div>
  );
}

// Column order (via drag) is independent of which field each column shows,
// so cell content is looked up by field rather than hardcoded by position.
function renderCell(
  field: SortField,
  t: TaskWithDetails,
  staffId: string,
  statuses: WorkflowStatus[],
  taskTypes: WorkflowTaskType[],
  canModify: boolean,
  onQuickUpdate: (taskId: string, patch: { statusId?: string; typeId?: string | null }) => void
): React.ReactNode {
  switch (field) {
    case "title": {
      const isOwner = t.assigneeId === staffId;
      return (
        <>
          {t.title}
          {t.recurrence !== "none" ? (
            <span style={{ marginLeft: "6px", fontSize: "10px", color: "#888780", fontWeight: 400 }}>
              ({RECURRENCE_LABEL[t.recurrence]})
            </span>
          ) : null}
          {t.isTemporarilyReassigned ? (
            <span
              title={
                isOwner
                  ? `Currently with ${t.tempAssigneeName ?? "someone else"} (temporary)`
                  : `Temporarily assigned ${t.tempAssigneeId === staffId ? "to you" : `to ${t.tempAssigneeName ?? "someone else"}`} -- owned by ${t.assigneeName ?? "someone else"}`
              }
              style={{ marginLeft: "6px", fontSize: "11px", color: "#9b59b6", cursor: "help" }}
            >
              ⇄
            </span>
          ) : null}
        </>
      );
    }
    case "customerName":
      return t.customerName;
    case "typeName":
      return (
        <QuickChipPicker
          label={t.typeName ?? "—"}
          color={t.typeColor ?? "#888780"}
          options={taskTypes.map((tt) => ({ id: tt.id, name: tt.name, color: tt.color }))}
          selectedId={t.typeId}
          allowClear
          disabled={!canModify}
          onSelect={(id) => onQuickUpdate(t.id, { typeId: id })}
        />
      );
    case "statusName":
      return (
        <QuickChipPicker
          label={t.statusName}
          color={t.statusColor}
          options={statuses.map((s) => ({ id: s.id, name: s.name, color: s.color }))}
          selectedId={t.statusId}
          disabled={!canModify}
          onSelect={(id) => {
            if (id) onQuickUpdate(t.id, { statusId: id });
          }}
        />
      );
    case "ownerName":
      return (
        <>
          {ownerName(t)}
          {t.assigneeIsAgent ? <AiBadge avatarUrl={t.assigneeAvatarUrl} /> : null}
        </>
      );
    case "assignedToName":
      return (
        <>
          {assignedToName(t)}
          {(t.tempAssigneeName ? t.tempAssigneeIsAgent : t.assigneeIsAgent) ? (
            <AiBadge avatarUrl={t.tempAssigneeName ? t.tempAssigneeAvatarUrl : t.assigneeAvatarUrl} />
          ) : null}
        </>
      );
    case "startDate":
      return formatDate(t.startDate);
    case "dueDate":
      return formatDate(t.dueDate);
    default:
      return null;
  }
}

// Row colour follows the same Start Date basis as the master view filters
// (startBucketOf) rather than Due Date, so a task that's overdue to *start*
// stands out in red even inside the cumulative "Due this week" default view
// -- not just when the Overdue view is explicitly selected.
function toneOf(t: TaskWithDetails, today: string, weekEnd: string): "overdue" | "week" | "normal" | "completed" {
  if (t.statusIsComplete) return "completed";
  const bucket = startBucketOf(t, today, weekEnd, weekEnd);
  if (bucket === "overdue") return "overdue";
  if (bucket === "today" || bucket === "week") return "week";
  return "normal";
}

function rowStyle(tone: "overdue" | "week" | "normal" | "completed"): React.CSSProperties {
  const base: React.CSSProperties = { borderBottom: "0.5px solid #e1e0d9" };
  if (tone === "overdue") return { ...base, background: "rgba(226, 75, 74, 0.08)" };
  if (tone === "week") return { ...base, background: "rgba(237, 161, 0, 0.08)" };
  if (tone === "completed") return { ...base, color: "#a8a69f" };
  return base;
}

interface QuickChipOption {
  id: string;
  name: string;
  color: string;
}

interface QuickChipPickerProps {
  label: string;
  color: string;
  options: QuickChipOption[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  disabled: boolean;
  // Category can be cleared back to "no type"; Status always has one.
  allowClear?: boolean;
}

const QUICK_PICKER_MENU_WIDTH = 170;

// Lets the Category/Status chip in the My Work table be changed with one
// click-and-pick, instead of opening the full Edit Task modal just to flip
// a single field. Portaled to document.body and positioned from the chip's
// own getBoundingClientRect(), same clipping-safe pattern as
// RowActionsMenu -- without it this would hit the exact same "menu barely
// opens" bug that component had inside the table's scroll wrapper.
function QuickChipPicker({ label, color, options, selectedId, onSelect, disabled, allowClear }: QuickChipPickerProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    function handleScroll() {
      setOpen(false);
    }
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [open]);

  function toggleOpen(e: React.MouseEvent) {
    // Otherwise this bubbles up to the row's own onClick and opens the full
    // Edit Task modal on top of (or instead of) this popover.
    e.stopPropagation();
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setCoords({ top: rect.bottom + 4, left: rect.left });
    }
    setOpen((o) => !o);
  }

  function choose(id: string | null) {
    setOpen(false);
    onSelect(id);
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggleOpen}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          fontSize: "11px",
          fontWeight: 500,
          padding: "3px 8px",
          borderRadius: "999px",
          background: `${color}1a`,
          color,
          whiteSpace: "nowrap",
          border: "none",
          cursor: disabled ? "default" : "pointer",
        }}
      >
        {label}
      </button>

      {open && coords
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{
                position: "fixed",
                top: coords.top,
                left: coords.left,
                zIndex: 200,
                background: "white",
                border: "0.5px solid #e1e0d9",
                borderRadius: "8px",
                boxShadow: "0 4px 16px rgba(0,0,0,0.12)",
                padding: "4px",
                minWidth: `${QUICK_PICKER_MENU_WIDTH}px`,
                maxHeight: "260px",
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
              }}
            >
              {allowClear ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => choose(null)}
                  style={{ ...quickPickerItemStyle, color: "#888780" }}
                >
                  — None —
                </button>
              ) : null}
              {options.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  role="menuitem"
                  onClick={() => choose(o.id)}
                  style={{ ...quickPickerItemStyle, fontWeight: o.id === selectedId ? 700 : 500 }}
                >
                  <span
                    style={{
                      display: "inline-block",
                      width: "8px",
                      height: "8px",
                      borderRadius: "999px",
                      background: o.color,
                      marginRight: "8px",
                      flexShrink: 0,
                    }}
                  />
                  {o.name}
                </button>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  );
}

const quickPickerItemStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "#444441",
  background: "none",
  border: "none",
  cursor: "pointer",
  padding: "6px 10px",
  textAlign: "left",
  borderRadius: "5px",
  whiteSpace: "nowrap",
  display: "flex",
  alignItems: "center",
};

function EmptyState({ message }: { message: string }) {
  return (
    <div
      style={{
        background: "white",
        border: "0.5px solid #e1e0d9",
        borderRadius: "14px",
        padding: "48px 24px",
        textAlign: "center",
        color: "#888780",
        fontSize: "13px",
        marginTop: "12px",
      }}
    >
      {message}
    </div>
  );
}

// Breaks out of the shared dashboard layout's centered 1400px column (see
// app/(dashboard)/layout.tsx) just for this page -- My Work's table is data-
// dense with 9 columns and can have hundreds of rows, so it benefits from
// most of the viewport width. Other dashboard pages aren't this wide/dense,
// so the shared layout itself is left alone.
const pageWideStyle: React.CSSProperties = {
  width: "100%",
  maxWidth: "calc(100vw - 2rem)",
  marginLeft: "calc(50% - 50vw + 1rem)",
  marginRight: "calc(50% - 50vw + 1rem)",
};

const selectStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  padding: "7px 12px",
  borderRadius: "8px",
  border: "0.5px solid #e1e0d9",
  background: "white",
  color: "#111111",
  outline: "none",
};

const masterSelectStyle: React.CSSProperties = {
  ...selectStyle,
  fontSize: "14px",
  fontWeight: 600,
  border: "none",
  background: "none",
  padding: "6px 4px",
};

const addFilterStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  padding: "6px 12px",
  borderRadius: "999px",
  background: "white",
  color: "#444441",
  border: "0.5px solid #e1e0d9",
  cursor: "pointer",
  textDecoration: "underline",
};

const newTaskButtonStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  padding: "6px 12px",
  borderRadius: "999px",
  background: "#111111",
  color: "white",
  border: "none",
  cursor: "pointer",
};

const dateInputStyle: React.CSSProperties = {
  fontSize: "12px",
  padding: "5px 8px",
  borderRadius: "6px",
  border: "0.5px solid #e1e0d9",
  background: "white",
  color: "#111111",
  outline: "none",
};

const searchStyle: React.CSSProperties = {
  fontSize: "12px",
  padding: "7px 12px",
  borderRadius: "8px",
  border: "0.5px solid #e1e0d9",
  background: "white",
  color: "#111111",
  outline: "none",
  minWidth: "220px",
};

const thStyle: React.CSSProperties = {
  textAlign: "left",
  padding: "10px 16px",
  fontSize: "11px",
  fontWeight: 600,
  color: "#888780",
  textTransform: "uppercase",
  letterSpacing: "0.03em",
  whiteSpace: "nowrap",
  // Pinned to the top of the table's own scroll container (see the
  // overflowY:"auto" wrapper around <table>) so headers stay visible while
  // scrolling through hundreds of rows. Needs its own opaque background --
  // th doesn't inherit the <tr>'s background once it's the element being
  // stuck -- and a z-index above the row cells it scrolls over.
  position: "sticky",
  top: 0,
  background: "#f5f4f0",
  zIndex: 2,
};

const tdStyle: React.CSSProperties = {
  padding: "10px 16px",
  fontSize: "13px",
  color: "#111111",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

// Sits over the right edge of a <th> (the header is position:sticky, which
// establishes the containing block this positions against) so a click-drag
// there resizes that column without disturbing the header's own click-to-
// sort / drag-to-reorder handlers -- draggable={false} blocks the native
// reorder drag from starting on this handle, and its own onClick stops the
// sort click from bubbling up to the header.
const resizeHandleStyle: React.CSSProperties = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  width: "8px",
  cursor: "col-resize",
  userSelect: "none",
  touchAction: "none",
};

interface RowActionsMenuProps {
  onEdit: () => void;
  onMove: () => void;
  onCombine: () => void;
  onDelete: () => void;
}

const ROW_ACTIONS_MENU_WIDTH = 130;

// The table this lives in scrolls both ways (see the overflowX/overflowY
// wrapper further up) -- a plain position:absolute dropdown gets clipped to
// that wrapper's box the moment the row isn't near the very top, which read
// as the menu "barely opening" (only the sliver still inside the visible
// scroll area rendered). Portaled to document.body and positioned from the
// trigger button's own getBoundingClientRect() instead, so it floats above
// everything regardless of which row it's opened from or how far the table
// has scrolled.
function RowActionsMenu({ onEdit, onMove, onCombine, onDelete }: RowActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    // Scroll happens on the table's own overflow wrapper (and possibly an
    // ancestor), which doesn't bubble a "scroll" event to window -- capture
    // phase catches it regardless of which element scrolled. Closing rather
    // than repositioning live keeps this simple and matches how most menu
    // libraries handle a scroll-while-open.
    function handleScroll() {
      setOpen(false);
    }
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [open]);

  function toggleOpen() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setCoords({ top: rect.bottom + 4, left: rect.right - ROW_ACTIONS_MENU_WIDTH });
    }
    setOpen((o) => !o);
  }

  function choose(action: () => void) {
    setOpen(false);
    action();
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggleOpen}
        aria-label="Row actions"
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          fontSize: "16px",
          lineHeight: 1,
          fontWeight: 700,
          color: "#444441",
          background: "none",
          border: "none",
          cursor: "pointer",
          padding: "4px 8px",
          borderRadius: "6px",
        }}
      >
        &#8942;
      </button>

      {open && coords
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              style={{
                position: "fixed",
                top: coords.top,
                left: coords.left,
                zIndex: 200,
                background: "white",
                border: "0.5px solid #e1e0d9",
                borderRadius: "8px",
                boxShadow: "0 4px 16px rgba(0,0,0,0.12)",
                padding: "4px",
                minWidth: `${ROW_ACTIONS_MENU_WIDTH}px`,
                display: "flex",
                flexDirection: "column",
              }}
            >
              <button type="button" role="menuitem" onClick={() => choose(onEdit)} style={menuItemStyle}>
                Edit
              </button>
              <button type="button" role="menuitem" onClick={() => choose(onMove)} style={menuItemStyle}>
                Move to
              </button>
              <button type="button" role="menuitem" onClick={() => choose(onCombine)} style={menuItemStyle}>
                Combine
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => choose(onDelete)}
                style={{ ...menuItemStyle, color: "#c0392b" }}
              >
                Delete
              </button>
            </div>,
            document.body
          )
        : null}
    </>
  );
}

const menuItemStyle: React.CSSProperties = {
  fontSize: "12px",
  fontWeight: 500,
  color: "#444441",
  background: "none",
  border: "none",
  cursor: "pointer",
  padding: "6px 10px",
  textAlign: "left",
  borderRadius: "5px",
  whiteSpace: "nowrap",
};
