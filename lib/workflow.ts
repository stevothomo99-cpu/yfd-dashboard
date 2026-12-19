import { cache } from "react";
import { getSupabaseAdmin } from "./supabase";
import { cacheDelete, cachedEncryptedSWR } from "./cache";
import { BAS_TYPE_NAME } from "./workOverview";
import { aestTodayIso } from "./utils";
import type {
  BasStage,
  BasStageHistoryEntry,
  ClientSummary,
  CreateTaskInput,
  CustomerFile,
  CustomerNote,
  JobWithManager,
  RecurrenceInterval,
  StaffRole,
  TaskTemplateItem,
  TaskTemplateSummary,
  TaskTemplateWithItems,
  TaskWithDetails,
  UpdateTaskInput,
  WorkflowCustomer,
  WorkflowJob,
  WorkflowStaff,
  WorkflowStatus,
  WorkflowTaskType,
} from "@/types/workflow";

// Data-access layer for the XPM-native work-item system that replaces
// Karbon. Tables (staff/customers/jobs/tasks/statuses/task_types) live in
// the yfd-workflow Supabase project -- see migrations/003-006. All access
// goes through the service-role client (same pattern as lib/supabase.ts's
// dashboard_users functions) since RLS is enabled with no policies.

interface StaffRow {
  id: string;
  xpm_staff_id: string | null;
  name: string;
  email: string;
  role: StaffRole;
  included: boolean;
  is_agent: boolean;
  // Embedded agents row (one-to-one on agents.staff_id). PostgREST returns
  // an object for a one-to-one embed; tolerate an array too, and absence
  // (a staff list cached before this field was selected).
  agents?: AgentEmbed | AgentEmbed[] | null;
}

interface AgentEmbed {
  avatar_url: string | null;
  main_skill: string | null;
}

// Every staff select goes through this, so the agent avatar comes along
// wherever a staff row is read.
const STAFF_COLUMNS = "id, xpm_staff_id, name, email, role, included, is_agent, agents(avatar_url, main_skill)";

function agentEmbed(row: StaffRow | undefined): AgentEmbed | null {
  if (!row || row.is_agent !== true || !row.agents) return null;
  return (Array.isArray(row.agents) ? row.agents[0] : row.agents) ?? null;
}

function agentAvatarUrl(row: StaffRow | undefined): string | null {
  return agentEmbed(row)?.avatar_url ?? null;
}

interface CustomerRow {
  id: string;
  xpm_client_id: string | null;
  name: string;
  // Both of a client's XPM allocations, stored on the client row:
  // partner_id is its accountManager, manager_id its jobManager.
  partner_id: string | null;
  manager_id: string | null;
  archived: boolean;
}

interface JobRow {
  id: string;
  customer_id: string;
  xpm_job_id: string | null;
  name: string;
  partner_id: string | null;
  manager_id: string | null;
}

interface StatusRow {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  is_complete: boolean;
}

interface TaskTypeRow {
  id: string;
  name: string;
  color: string;
  sort_order: number;
}

interface TaskRow {
  id: string;
  customer_id: string;
  title: string;
  assignee_id: string | null;
  temp_assignee_id: string | null;
  temp_assigned_at: string | null;
  due_date: string | null;
  start_date: string | null;
  status_id: string;
  type_id: string | null;
  recurrence: RecurrenceInterval;
  recurrence_parent_id: string | null;
  completed_at: string | null;
  completed_by_staff_id: string | null;
  created_at: string;
  updated_at: string;
  karbon_client_name: string | null;
  details: string | null;
  bas_stage: BasStage | null;
}

interface BasStageHistoryRow {
  id: string;
  task_id: string;
  from_stage: BasStage | null;
  to_stage: BasStage;
  changed_by_staff_id: string | null;
  changed_at: string;
}

// Just the columns getClientSummaries' tallies read -- it counts tasks
// rather than rendering them, so it has no use for the full TaskRow.
type ClientSummaryTaskRow = Pick<TaskRow, "customer_id" | "status_id" | "type_id" | "due_date">;

function mapStaff(row: StaffRow): WorkflowStaff {
  return {
    id: row.id,
    xpmStaffId: row.xpm_staff_id,
    name: row.name,
    email: row.email,
    role: row.role,
    // The one place agents are carved out of reporting: every report, email
    // recipient list and utilisation figure already filters on `included`,
    // so an agent reads as excluded everywhere without each call site having
    // to know agents exist. Settings can't switch one back on either
    // (setStaffIncluded refuses agents).
    // `=== true`: a staff list cached before migration 034 has no is_agent
    // field at all, which must read as "not an agent".
    included: row.included && row.is_agent !== true,
    isAgent: row.is_agent === true,
    avatarUrl: agentAvatarUrl(row),
    mainSkill: agentEmbed(row)?.main_skill?.trim() || null,
  };
}

function mapCustomer(row: CustomerRow): WorkflowCustomer {
  return {
    id: row.id,
    xpmClientId: row.xpm_client_id,
    name: row.name,
    partnerId: row.partner_id,
    archived: row.archived,
  };
}

function mapJob(row: JobRow): WorkflowJob {
  return {
    id: row.id,
    customerId: row.customer_id,
    xpmJobId: row.xpm_job_id,
    name: row.name,
    partnerId: row.partner_id,
    managerId: row.manager_id,
  };
}

// Case-insensitive match, since the login email and the XPM staff email it
// must match are entered by different people at different times (login
// creation vs. XPM staff sync).
export const getStaffByEmail = cache(async function getStaffByEmail(
  email: string,
): Promise<WorkflowStaff | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("staff")
    .select(STAFF_COLUMNS)
    .ilike("email", email)
    .maybeSingle<StaffRow>();

  if (error) {
    console.error("[workflow] getStaffByEmail failed:", error.message);
    return null;
  }
  return data ? mapStaff(data) : null;
});

export const getStaffById = cache(async function getStaffById(id: string): Promise<WorkflowStaff | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("staff")
    .select(STAFF_COLUMNS)
    .eq("id", id)
    .maybeSingle<StaffRow>();

  if (error) {
    console.error("[workflow] getStaffById failed:", error.message);
    return null;
  }
  return data ? mapStaff(data) : null;
});

// Cross-request cache for reference tables (staff/statuses/task_types/
// customers) -- these change only via an admin toggle or an XPM resync, yet
// were previously re-queried from Postgres on every single dashboard page
// load (My Work, Clients, Team, BAS Status, etc. each call listStaff and/or
// fetchLookupMaps at least once). React's cache() above only dedupes calls
// *within* one request; this adds the cross-request layer, same
// cachedEncryptedSWR primitive lib/xpm.ts already uses for staff/timesheet
// data. A short fresh window means a stale-write is visible for at most a
// few seconds, refreshed transparently in the background thereafter.
const REFERENCE_FRESH_SECONDS = 30;
const STAFF_ROWS_KEY = "wf:staff";
const STATUS_ROWS_KEY = "wf:statuses";
const TASK_TYPE_ROWS_KEY = "wf:task_types";
const CUSTOMER_ROWS_KEY = "wf:customers";

async function fetchAllStaffRows(): Promise<StaffRow[]> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("staff")
    .select(STAFF_COLUMNS)
    .order("name")
    .returns<StaffRow[]>();
  if (error) {
    console.error("[workflow] fetchAllStaffRows failed:", error.message);
    return [];
  }
  return data ?? [];
}

function cachedStaffRows(): Promise<StaffRow[]> {
  return cachedEncryptedSWR(STAFF_ROWS_KEY, REFERENCE_FRESH_SECONDS, fetchAllStaffRows);
}

function cachedStatusRows(): Promise<StatusRow[]> {
  return cachedEncryptedSWR(STATUS_ROWS_KEY, REFERENCE_FRESH_SECONDS, async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("statuses")
      .select("id, name, color, sort_order, is_complete")
      .order("sort_order")
      .returns<StatusRow[]>();
    if (error) {
      console.error("[workflow] fetchAllStatusRows failed:", error.message);
      return [];
    }
    return data ?? [];
  });
}

function cachedTaskTypeRows(): Promise<TaskTypeRow[]> {
  return cachedEncryptedSWR(TASK_TYPE_ROWS_KEY, REFERENCE_FRESH_SECONDS, async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("task_types")
      .select("id, name, color, sort_order")
      .order("sort_order")
      .returns<TaskTypeRow[]>();
    if (error) {
      console.error("[workflow] fetchAllTaskTypeRows failed:", error.message);
      return [];
    }
    return data ?? [];
  });
}

function cachedCustomerRows(): Promise<CustomerRow[]> {
  return cachedEncryptedSWR(CUSTOMER_ROWS_KEY, REFERENCE_FRESH_SECONDS, async () => {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from("customers")
      .select("id, xpm_client_id, name, partner_id, manager_id, archived")
      .returns<CustomerRow[]>();
    if (error) {
      console.error("[workflow] fetchAllCustomerRows failed:", error.message);
      return [];
    }
    return data ?? [];
  });
}

// Called after anything that writes staff/customers (setStaffIncluded below,
// and syncWorkflowFromXpm's full-replace) so the next read isn't stuck
// serving a stale value for the rest of the fresh window.
export async function invalidateWorkflowReferenceCache(): Promise<void> {
  await Promise.all([
    cacheDelete(STAFF_ROWS_KEY),
    cacheDelete(CUSTOMER_ROWS_KEY),
  ]);
}

export const listStaff = cache(async function listStaff(role?: StaffRole): Promise<WorkflowStaff[]> {
  const rows = await cachedStaffRows();
  const filtered = role ? rows.filter((s) => s.role === role) : rows;
  return filtered.map(mapStaff).sort((a, b) => a.name.localeCompare(b.name));
});

export async function getPartners(): Promise<WorkflowStaff[]> {
  return listStaff("Partner");
}

// The Settings page's include/exclude toggle. `included` lives on the staff
// row rather than in a settings array of ids: the row is already the thing
// every XPM-backed page reads, and the old settings.excludedStaffIds only
// ever reached the legacy Karbon pages.
export async function setStaffIncluded(staffId: string, included: boolean): Promise<void> {
  const admin = getSupabaseAdmin();
  // Agents are never part of reporting; refuse rather than store a value
  // mapStaff would ignore anyway.
  const { error } = await admin.from("staff").update({ included }).eq("id", staffId).eq("is_agent", false);
  if (error) throw new Error(`Failed to update staff: ${error.message}`);
  await invalidateWorkflowReferenceCache();
}

// Creates a bare client with no XPM linkage -- for a Karbon work item whose
// client genuinely doesn't exist in XPM yet (the Karbon Import mapping
// page's "Create a client" option). Assigned straight to the Partner so it
// shows up in every partner-scoped picker immediately, same as a synced
// client would. xpm_client_id stays null; see xpmSync.ts's stale-customer
// prune for why a resync no longer treats that as reason to delete it.
export async function createCustomer(name: string, partnerId: string): Promise<WorkflowCustomer | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customers")
    .insert({ name, partner_id: partnerId })
    .select("id, xpm_client_id, name, partner_id, manager_id, archived")
    .single<CustomerRow>();

  if (error) {
    console.error("[workflow] createCustomer failed:", error.message);
    return null;
  }
  await invalidateWorkflowReferenceCache();
  return mapCustomer(data);
}

// Manual admin override of a client's Manager -- deliberately NOT persisted
// against the next XPM resync (confirmed: it's fine for "Save & resync" to
// revert this back to XPM's own Job Manager field). This is a quick fix
// tool for reassigning a client without needing to change XPM first and
// wait for a resync, not a durable override -- unlike staff.included, which
// the sync payload deliberately excludes to survive every resync.
export async function setCustomerManager(
  customerId: string,
  managerId: string | null
): Promise<{ id: string; managerId: string | null } | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customers")
    .update({ manager_id: managerId })
    .eq("id", customerId)
    .select("id, manager_id")
    .single<{ id: string; manager_id: string | null }>();

  if (error) {
    console.error("[workflow] setCustomerManager failed:", error.message);
    return null;
  }
  await invalidateWorkflowReferenceCache();
  return { id: data.id, managerId: data.manager_id };
}

// Admin-only "hide this client" toggle -- unlike setCustomerManager above,
// this IS meant to survive the next XPM resync: a client archived here stays
// archived until either an admin unarchives it or the client's own isArchived
// flag in XPM changes (see xpmSync.ts, which now sets this column from XPM's
// own archived state instead of hard-deleting the row). Archiving never
// touches the client's existing jobs/tasks/notes/files -- it only drops the
// client out of the default /clients grid and out of new-task client pickers
// (searchClientsForPartner/getClientsForManager/listAllCustomers below).
export async function setCustomerArchived(
  customerId: string,
  archived: boolean,
  actorStaffId: string | null = null
): Promise<{ id: string; archived: boolean; tasksCompleted: number } | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customers")
    .update({ archived })
    .eq("id", customerId)
    .select("id, archived")
    .single<{ id: string; archived: boolean }>();

  if (error) {
    console.error("[workflow] setCustomerArchived failed:", error.message);
    return null;
  }

  // Only on the way into archived -- unarchiving deliberately does NOT
  // reopen anything, since there's no way to tell which of those now-
  // completed tasks genuinely still need doing vs. were legitimately done.
  const tasksCompleted = archived ? await completeOpenTasksForCustomer(customerId, actorStaffId) : 0;

  await invalidateWorkflowReferenceCache();
  return { id: data.id, archived: data.archived, tasksCompleted };
}

// Clients attached to a Partner, optionally narrowed by a search string
// (case-insensitive match on name) for the searchable client picker.
// Archived clients are excluded -- this (and getClientsForManager/
// listAllCustomers below) feeds both the new-task client pickers and, via
// getClientsInScopeForStaff, canAccessClient/canModifyTask's scope checks,
// so an archived client's existing work becomes admin-only once archived,
// consistent with "this client has moved on."
export async function searchClientsForPartner(
  partnerId: string,
  search?: string
): Promise<WorkflowCustomer[]> {
  const admin = getSupabaseAdmin();
  let query = admin
    .from("customers")
    .select("id, xpm_client_id, name, partner_id, manager_id, archived")
    .eq("partner_id", partnerId)
    .eq("archived", false)
    .order("name");

  if (search?.trim()) {
    query = query.ilike("name", `%${search.trim()}%`);
  }

  const { data, error } = await query.returns<CustomerRow[]>();
  if (error) {
    console.error("[workflow] searchClientsForPartner failed:", error.message);
    return [];
  }
  return (data ?? []).map(mapCustomer);
}

// Every active (non-archived) client practice-wide, regardless of partner --
// for admin-only "see everything" pickers (e.g. My Work's "+ New Task" client
// dropdown). Reuses the same cached customer rows fetchLookupMaps draws from
// instead of looping searchClientsForPartner once per partner, which used to
// fire one extra `customers` query per partner on every admin page load.
export async function listAllCustomers(): Promise<WorkflowCustomer[]> {
  const rows = await cachedCustomerRows();
  return [...rows]
    .filter((r) => !r.archived)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(mapCustomer);
}

// Clients attached to a Manager, optionally narrowed by a search string --
// the Manager-scope counterpart to searchClientsForPartner above. Per this
// system's real data, "Staff"-role people are the actual job-manager tier
// (see getClientsInScopeForStaff's comment), so this is queried by
// customers.manager_id regardless of the staff row's role.
export async function getClientsForManager(
  managerId: string,
  search?: string
): Promise<WorkflowCustomer[]> {
  const admin = getSupabaseAdmin();
  let query = admin
    .from("customers")
    .select("id, xpm_client_id, name, partner_id, manager_id, archived")
    .eq("manager_id", managerId)
    .eq("archived", false)
    .order("name");

  if (search?.trim()) {
    query = query.ilike("name", `%${search.trim()}%`);
  }

  const { data, error } = await query.returns<CustomerRow[]>();
  if (error) {
    console.error("[workflow] getClientsForManager failed:", error.message);
    return [];
  }
  return (data ?? []).map(mapCustomer);
}

// Every client a staff member is allowed to create/edit tasks against, per
// their place in the Partner > Manager > Staff hierarchy -- mirrors
// getWorkBoardForStaff's role dispatch. Partners get their whole
// Partner-scope roll-up; Managers (and, per this system's real data,
// "Staff"-role people, who are the actual client-manager tier -- e.g.
// Andre/Joel/Joshua all carry role "Staff" but manage clients directly) get
// only the clients they personally manage. There's no narrower case: Staff
// is the bottom of the scope hierarchy, so it shares the Manager branch.
export async function getClientsInScopeForStaff(staff: WorkflowStaff): Promise<WorkflowCustomer[]> {
  switch (staff.role) {
    case "Partner":
      return searchClientsForPartner(staff.id);
    case "Manager":
    default:
      return getClientsForManager(staff.id);
  }
}

// Wrapped in React's cache() so the four reference-table reads happen once
// per request, not once per caller. A single page render can reach this via
// three or four different paths (work board, client summaries, client
// pickers) -- each of which used to re-fetch all four tables.
//
// jobs is deliberately not read here any more: tasks are client-scoped
// (migration 017), so hydrating a task never needs to look one up.
//
// cache() is per-request and does not persist across requests, so this
// stays as fresh as the un-memoized version was.
const fetchLookupMaps = cache(async function fetchLookupMaps() {
  const [statuses, taskTypes, staff, customers] = await Promise.all([
    cachedStatusRows(),
    cachedTaskTypeRows(),
    cachedStaffRows(),
    cachedCustomerRows(),
  ]);

  return {
    statusesById: new Map(statuses.map((s) => [s.id, s])),
    taskTypesById: new Map(taskTypes.map((t) => [t.id, t])),
    staffById: new Map(staff.map((s) => [s.id, s])),
    customersById: new Map(customers.map((c) => [c.id, c])),
  };
});

function hydrateTask(
  row: TaskRow,
  lookups: Awaited<ReturnType<typeof fetchLookupMaps>>
): TaskWithDetails {
  const status = lookups.statusesById.get(row.status_id);
  const type = row.type_id ? lookups.taskTypesById.get(row.type_id) : undefined;
  const customer = lookups.customersById.get(row.customer_id);
  const assignee = row.assignee_id ? lookups.staffById.get(row.assignee_id) : undefined;
  const tempAssignee = row.temp_assignee_id ? lookups.staffById.get(row.temp_assignee_id) : undefined;

  const today = new Date().toISOString().slice(0, 10);
  const isOverdue = Boolean(row.due_date && row.due_date < today && !status?.is_complete);

  return {
    id: row.id,
    customerId: row.customer_id,
    title: row.title,
    assigneeId: row.assignee_id,
    tempAssigneeId: row.temp_assignee_id,
    tempAssignedAt: row.temp_assigned_at,
    dueDate: row.due_date,
    startDate: row.start_date,
    statusId: row.status_id,
    typeId: row.type_id,
    recurrence: row.recurrence,
    recurrenceParentId: row.recurrence_parent_id,
    completedAt: row.completed_at,
    completedByStaffId: row.completed_by_staff_id,
    completedByName: row.completed_by_staff_id
      ? lookups.staffById.get(row.completed_by_staff_id)?.name ?? null
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    customerName: customer?.name ?? "Unknown client",
    statusName: status?.name ?? "Unknown",
    statusColor: status?.color ?? "#888780",
    statusIsComplete: status?.is_complete ?? false,
    typeName: type?.name ?? null,
    typeColor: type?.color ?? null,
    assigneeName: assignee?.name ?? null,
    tempAssigneeName: tempAssignee?.name ?? null,
    assigneeIsAgent: assignee?.is_agent === true,
    tempAssigneeIsAgent: tempAssignee?.is_agent === true,
    assigneeAvatarUrl: agentAvatarUrl(assignee),
    tempAssigneeAvatarUrl: agentAvatarUrl(tempAssignee),
    isTemporarilyReassigned: Boolean(row.temp_assignee_id && row.temp_assignee_id !== row.assignee_id),
    isOverdue,
    karbonClientName: row.karbon_client_name,
    details: row.details,
    basStage: row.bas_stage,
  };
}

// Every task currently on staffId's board: tasks they permanently own, plus
// tasks temporarily handed to them (which stay on the *owner's* board too --
// callers distinguish the two via isTemporarilyReassigned).
export async function getTasksForStaff(staffId: string): Promise<TaskWithDetails[]> {
  const admin = getSupabaseAdmin();
  const [{ data: owned, error: ownedError }, { data: tempAssigned, error: tempError }, lookups] =
    await Promise.all([
      admin.from("tasks").select("*").eq("assignee_id", staffId).returns<TaskRow[]>(),
      admin.from("tasks").select("*").eq("temp_assignee_id", staffId).returns<TaskRow[]>(),
      fetchLookupMaps(),
    ]);

  if (ownedError) console.error("[workflow] getTasksForStaff (owned) failed:", ownedError.message);
  if (tempError) console.error("[workflow] getTasksForStaff (temp) failed:", tempError.message);

  const byId = new Map<string, TaskRow>();
  for (const row of owned ?? []) byId.set(row.id, row);
  for (const row of tempAssigned ?? []) byId.set(row.id, row);

  return Array.from(byId.values())
    .map((row) => hydrateTask(row, lookups))
    .sort((a, b) => (a.dueDate ?? "9999-99-99").localeCompare(b.dueDate ?? "9999-99-99"));
}

async function getTasksForCustomerIds(customerIds: string[]): Promise<TaskWithDetails[]> {
  if (customerIds.length === 0) return [];

  const admin = getSupabaseAdmin();
  const [{ data, error }, lookups] = await Promise.all([
    admin.from("tasks").select("*").in("customer_id", customerIds).returns<TaskRow[]>(),
    fetchLookupMaps(),
  ]);

  if (error) {
    console.error("[workflow] getTasksForCustomerIds failed:", error.message);
    return [];
  }

  return (data ?? []).map((row) => hydrateTask(row, lookups));
}

function dedupeAndSortTasks(taskLists: TaskWithDetails[][]): TaskWithDetails[] {
  const byId = new Map<string, TaskWithDetails>();
  for (const list of taskLists) for (const task of list) byId.set(task.id, task);
  return Array.from(byId.values()).sort((a, b) =>
    (a.dueDate ?? "9999-99-99").localeCompare(b.dueDate ?? "9999-99-99")
  );
}

// A Manager's board: every task on a client they manage (their team's
// work), plus anything personally assigned/temporarily handed to them
// directly.
export async function getTasksForManager(managerId: string): Promise<TaskWithDetails[]> {
  const managedClients = await getClientsForManager(managerId);
  const [clientTasks, personalTasks] = await Promise.all([
    getTasksForCustomerIds(managedClients.map((c) => c.id)),
    getTasksForStaff(managerId),
  ]);
  return dedupeAndSortTasks([clientTasks, personalTasks]);
}

// A Partner's board: every task on every client attached to their Partner
// scope (a practice-wide roll-up), plus any personal assignments.
export async function getTasksForPartner(partnerId: string): Promise<TaskWithDetails[]> {
  const partnerClients = await searchClientsForPartner(partnerId);
  const [clientTasks, personalTasks] = await Promise.all([
    getTasksForCustomerIds(partnerClients.map((c) => c.id)),
    getTasksForStaff(partnerId),
  ]);
  return dedupeAndSortTasks([clientTasks, personalTasks]);
}

// Dispatches to the right scope for a staff member's own "My Work" board,
// based on their position in the Partner > Manager > Staff hierarchy --
// Partners get a practice-wide roll-up, Managers get their team's work,
// plain Staff get just their own board.
export async function getWorkBoardForStaff(staff: WorkflowStaff): Promise<TaskWithDetails[]> {
  switch (staff.role) {
    case "Partner":
      return getTasksForPartner(staff.id);
    case "Manager":
      return getTasksForManager(staff.id);
    default:
      return getTasksForStaff(staff.id);
  }
}

// The task's current customer_id, no permission check -- lets the PATCH
// route tell a genuine "move to another client" apart from a same-client
// resave that merely echoes customerId back unchanged. NewTaskModal's form
// always carries the Client field, so every edit through it -- including
// just flipping Status to Completed -- sends customerId on every submit,
// identical to what the task already has. Without this, a staff member who
// is a task's assignee but not that client's manager (e.g. doing
// individual tasks on a colleague's client) could open and edit their own
// assigned task, yet have the save rejected as an unauthorized "move",
// since the scope check used to fire on customerId merely being present
// rather than on it actually changing.
export async function getTaskCustomerId(taskId: string): Promise<string | null> {
  const admin = getSupabaseAdmin();
  const { data } = await admin
    .from("tasks")
    .select("customer_id")
    .eq("id", taskId)
    .maybeSingle<Pick<TaskRow, "customer_id">>();
  return data?.customer_id ?? null;
}

// Whether a non-admin staff member may edit/delete taskId -- "theirs"
// (assigned or temporarily-assigned, same as the My Work board's own-tasks
// semantics) or anything within their broader Partner/Manager roll-up.
//
// Previously delegated to getWorkBoardForStaff and checked whether taskId
// appeared in the result -- correct, but for a Partner that means
// recomputing the whole practice-wide board (every client, every task) just
// to answer a single yes/no on one row, on every task edit/delete. This
// checks the one task row directly and cross-references its customer's
// partner_id/manager_id against the cached customer rows fetchLookupMaps
// already draws from, instead of materializing the entire board.
export async function canModifyTask(staff: WorkflowStaff, taskId: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  const { data: task, error } = await admin
    .from("tasks")
    .select("assignee_id, temp_assignee_id, customer_id")
    .eq("id", taskId)
    .maybeSingle<Pick<TaskRow, "assignee_id" | "temp_assignee_id" | "customer_id">>();
  if (error || !task) return false;

  if (task.assignee_id === staff.id || task.temp_assignee_id === staff.id) return true;

  if (staff.role === "Partner" || staff.role === "Manager") {
    const customers = await cachedCustomerRows();
    const customer = customers.find((c) => c.id === task.customer_id);
    if (!customer) return false;
    return staff.role === "Partner" ? customer.partner_id === staff.id : customer.manager_id === staff.id;
  }

  return false;
}

// Whether a non-admin staff member may access customerId's data at all
// (notes, files, jobs, tasks) -- same Partner/Manager/Staff scoping as task
// creation (see getClientsInScopeForStaff). Callers are responsible for
// bypassing this entirely for admins, same convention as canModifyTask.
export async function canAccessClient(staff: WorkflowStaff, customerId: string): Promise<boolean> {
  const scopedClients = await getClientsInScopeForStaff(staff);
  return scopedClients.some((c) => c.id === customerId);
}

// The customer a note belongs to, so a caller can scope-check a note-level
// action (e.g. toggling pinned) before it touches the row -- the pin route
// only ever receives a note id, not the client it's on.
export async function getCustomerIdForNote(noteId: string): Promise<string | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_notes")
    .select("customer_id")
    .eq("id", noteId)
    .maybeSingle<{ customer_id: string }>();
  if (error || !data) return null;
  return data.customer_id;
}

export const listStatuses = cache(async function listStatuses(): Promise<WorkflowStatus[]> {
  const rows = await cachedStatusRows();
  return [...rows]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      sortOrder: s.sort_order,
      isComplete: s.is_complete,
    }));
});

export const listTaskTypes = cache(async function listTaskTypes(): Promise<WorkflowTaskType[]> {
  const rows = await cachedTaskTypeRows();
  return [...rows]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((t) => ({
      id: t.id,
      name: t.name,
      color: t.color,
      sortOrder: t.sort_order,
    }));
});

export async function createTask(input: CreateTaskInput): Promise<{ id: string } | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("tasks")
    .insert({
      customer_id: input.customerId,
      title: input.title,
      assignee_id: input.assigneeId ?? null,
      due_date: input.dueDate ?? null,
      start_date: input.startDate ?? null,
      status_id: input.statusId,
      type_id: input.typeId ?? null,
      recurrence: input.recurrence ?? "none",
      karbon_client_name: input.karbonClientName ?? null,
      details: input.details ?? null,
    })
    .select("id")
    .single<{ id: string }>();

  if (error) {
    console.error("[workflow] createTask failed:", error.message);
    return null;
  }
  return data;
}

// A recurring series is a flat star, not a chain: the first task ever
// created for it is the "root" (recurrence_parent_id null); every occurrence
// generated after that points directly at the root, never at the previous
// occurrence. That keeps "who else is in this series" a single query
// regardless of how many occurrences have accumulated.
function seriesRootIdOf(task: Pick<TaskRow, "id" | "recurrence_parent_id">): string {
  return task.recurrence_parent_id ?? task.id;
}

// Every task in the same series as seriesRootId, root included.
async function getSeriesMembers(seriesRootId: string): Promise<TaskRow[]> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("tasks")
    .select("*")
    .or(`id.eq.${seriesRootId},recurrence_parent_id.eq.${seriesRootId}`)
    .returns<TaskRow[]>();
  if (error) {
    console.error("[workflow] getSeriesMembers failed:", error.message);
    return [];
  }
  return data ?? [];
}

// Picks out the fields that describe the recurring item itself rather than
// one occurrence of it -- customer/title/assignee/category/recurrence. This
// is what "linked" means. due_date/start_date/status/completion are
// deliberately excluded: each occurrence has its own schedule and its own
// progress, and propagating a due-date edit would move every other
// occurrence's deadline along with it.
function sharedFieldUpdate(patch: UpdateTaskInput): Record<string, unknown> | null {
  const update: Record<string, unknown> = {};
  if (patch.customerId !== undefined) update.customer_id = patch.customerId;
  if (patch.title !== undefined) update.title = patch.title;
  if (patch.assigneeId !== undefined) update.assignee_id = patch.assigneeId;
  if (patch.typeId !== undefined) update.type_id = patch.typeId;
  if (patch.recurrence !== undefined) update.recurrence = patch.recurrence;
  return Object.keys(update).length > 0 ? update : null;
}

function advanceDueDate(dueDateIso: string, recurrence: RecurrenceInterval): string {
  const d = new Date(dueDateIso + "T00:00:00Z");
  switch (recurrence) {
    case "daily":
      d.setUTCDate(d.getUTCDate() + 1);
      break;
    case "weekly":
      d.setUTCDate(d.getUTCDate() + 7);
      break;
    case "fortnightly":
      d.setUTCDate(d.getUTCDate() + 14);
      break;
    case "monthly":
      d.setUTCMonth(d.getUTCMonth() + 1);
      break;
    case "quarterly":
      d.setUTCMonth(d.getUTCMonth() + 3);
      break;
    case "none":
      break;
  }
  return d.toISOString().slice(0, 10);
}

// Advances a recurring series on the calendar, not on completion -- backs
// in every occurrence whose period has now begun but doesn't exist yet,
// regardless of whether earlier occurrences were ever completed. A period
// "begins" on its start_date if the series carries one (advanced the same
// way due_date is -- start_date drives My Work's Overdue/Today/This
// week/This month grouping, startBucketOf in MyWorkPageClient.tsx), or on
// its due_date as a fallback for a series with no start_date to key off.
// Loops forward from whichever member has the latest due_date (regardless
// of whether it's been completed), so a series nobody's touched in months
// backfills every missed period in one pass -- this is what actually
// produces "October overdue, November in progress" at the same time for a
// task nobody's completed, matching the practice's own rule for this
// section: "this can leave 2,3,4,5 of the same task in Open/Overdue if
// they haven't been marked as completed."
//
// Idempotent either way: a period whose due_date already has a member (an
// earlier run, the daily cron, or someone else) is never recreated, and
// the loop still advances past it in case an even later period is also
// due. Capped at 60 iterations per series as a sanity limit, not an
// expected case -- a genuine 60-period backlog has bigger problems than
// this loop. Returns how many occurrences it created, for the cron's own
// log line (see backfillAllRecurringSeries).
export async function backfillSeriesOccurrences(members: TaskRow[]): Promise<number> {
  const recurring = members.filter((m) => m.recurrence !== "none");
  if (recurring.length === 0) return 0;

  const today = aestTodayIso();
  const latest = [...recurring].sort((a, b) => (b.due_date ?? b.created_at).localeCompare(a.due_date ?? a.created_at))[0];
  const seriesRootId = seriesRootIdOf(latest);
  const existingDueDates = new Set(members.map((m) => m.due_date).filter((d): d is string => d !== null));

  const statusId = await defaultOpenStatusId();
  if (!statusId) {
    console.error("[workflow] backfillSeriesOccurrences: no statuses configured");
    return 0;
  }

  const admin = getSupabaseAdmin();
  let cursorDue = latest.due_date ?? today;
  let cursorStart = latest.start_date;
  let created = 0;

  for (let i = 0; i < 60; i++) {
    const nextDue = advanceDueDate(cursorDue, latest.recurrence);
    const nextStart = cursorStart ? advanceDueDate(cursorStart, latest.recurrence) : null;
    const triggerDate = nextStart ?? nextDue;
    if (today < triggerDate) break;

    if (existingDueDates.has(nextDue)) {
      cursorDue = nextDue;
      cursorStart = nextStart;
      continue;
    }

    const { error } = await admin.from("tasks").insert({
      customer_id: latest.customer_id,
      title: latest.title,
      assignee_id: latest.assignee_id,
      type_id: latest.type_id,
      recurrence: latest.recurrence,
      due_date: nextDue,
      start_date: nextStart,
      status_id: statusId,
      recurrence_parent_id: seriesRootId,
    });
    if (error) {
      console.error("[workflow] backfillSeriesOccurrences (insert) failed:", error.message);
      break;
    }
    existingDueDates.add(nextDue);
    created++;
    cursorDue = nextDue;
    cursorStart = nextStart;
  }
  return created;
}

// Sweeps every recurring series practice-wide -- the cron entry point (see
// app/api/reports/recurring-task-backfill/route.ts). This is the
// authoritative pass: it's what actually produces the next occurrence for
// a series nobody has touched recently. updateTask's own call to
// backfillSeriesOccurrences is just a UX nicety on top of this, so a save
// doesn't have to wait for tomorrow's cron if the period's already begun.
//
// Excludes archived clients -- completeOpenTasksForCustomer already force-
// completes everything open on archive specifically so a recurring task
// doesn't spawn its next occurrence (see that function's comment); this
// cron running daily thereafter would otherwise undo that by backfilling
// fresh occurrences against a client nobody's meant to be working any more.
export async function backfillAllRecurringSeries(): Promise<{ seriesChecked: number; occurrencesCreated: number }> {
  const admin = getSupabaseAdmin();
  const [{ data, error }, { data: archivedCustomers, error: archivedError }] = await Promise.all([
    admin.from("tasks").select("*").neq("recurrence", "none").returns<TaskRow[]>(),
    admin.from("customers").select("id").eq("archived", true).returns<{ id: string }[]>(),
  ]);
  if (error) {
    console.error("[workflow] backfillAllRecurringSeries failed:", error.message);
    return { seriesChecked: 0, occurrencesCreated: 0 };
  }
  if (archivedError) {
    console.error("[workflow] backfillAllRecurringSeries (archived customers) failed:", archivedError.message);
    return { seriesChecked: 0, occurrencesCreated: 0 };
  }
  const archivedCustomerIds = new Set((archivedCustomers ?? []).map((c) => c.id));

  const bySeriesRoot = new Map<string, TaskRow[]>();
  for (const row of data ?? []) {
    if (archivedCustomerIds.has(row.customer_id)) continue;
    const rootId = seriesRootIdOf(row);
    const group = bySeriesRoot.get(rootId);
    if (group) group.push(row);
    else bySeriesRoot.set(rootId, [row]);
  }

  let occurrencesCreated = 0;
  for (const members of bySeriesRoot.values()) {
    occurrencesCreated += await backfillSeriesOccurrences(members);
  }
  return { seriesChecked: bySeriesRoot.size, occurrencesCreated };
}

// Edits an existing task -- only fields present on patch are touched (see
// UpdateTaskInput's comment), so e.g. reassigning just the assignee doesn't
// require re-sending the client/title/etc. Returns the freshly-hydrated task
// so the caller can drop it straight into its board state without a refetch.
//
// Two side effects beyond the row itself, both confirmed directly:
//  - Editing a shared field (client/title/assignee/category/recurrence)
//    propagates to every other NOT-completed member of the same series --
//    that's what "linked" means. Attempted unconditionally when a shared
//    field changes; if this task has no siblings the update just matches
//    zero rows.
//  - Saving a recurring task re-checks the calendar -- see
//    backfillSeriesOccurrences. Not gated on this save being a completion:
//    generation is purely time-driven now, and the check is idempotent, so
//    it's safe (and cheap -- usually a single no-op comparison) on every
//    save to a recurring task.
//  - Landing on a complete status stamps completed_at/completed_by_staff_id
//    (a small audit note, not a full history log); moving off one clears
//    both, since they describe current state, not "was ever completed."
//    actorStaffId is who's doing this edit -- null if unknown (e.g. an
//    admin login with no linked staff row) -- and is only ever written
//    when patch.statusId actually changes the completion state.
export async function updateTask(
  taskId: string,
  patch: UpdateTaskInput,
  actorStaffId: string | null = null
): Promise<TaskWithDetails | null> {
  const admin = getSupabaseAdmin();
  const lookups = await fetchLookupMaps();

  const update: Record<string, unknown> = {};
  if (patch.customerId !== undefined) update.customer_id = patch.customerId;
  if (patch.title !== undefined) update.title = patch.title;
  if (patch.assigneeId !== undefined) update.assignee_id = patch.assigneeId;
  if (patch.dueDate !== undefined) update.due_date = patch.dueDate;
  if (patch.startDate !== undefined) update.start_date = patch.startDate;
  if (patch.statusId !== undefined) {
    update.status_id = patch.statusId;
    if (lookups.statusesById.get(patch.statusId)?.is_complete) {
      update.completed_at = new Date().toISOString();
      update.completed_by_staff_id = actorStaffId;
    } else {
      update.completed_at = null;
      update.completed_by_staff_id = null;
    }
  }
  if (patch.typeId !== undefined) update.type_id = patch.typeId;
  if (patch.recurrence !== undefined) update.recurrence = patch.recurrence;
  if (patch.details !== undefined) update.details = patch.details;

  const { data, error } = await admin
    .from("tasks")
    .update(update)
    .eq("id", taskId)
    .select("*")
    .single<TaskRow>();

  if (error) {
    console.error("[workflow] updateTask failed:", error.message);
    return null;
  }

  const shared = sharedFieldUpdate(patch);
  if (shared) {
    const seriesRootId = seriesRootIdOf(data);
    const siblingIds = (await getSeriesMembers(seriesRootId))
      .filter((m) => m.id !== data.id && !(lookups.statusesById.get(m.status_id)?.is_complete ?? false))
      .map((m) => m.id);
    if (siblingIds.length > 0) {
      const { error: propagateError } = await admin.from("tasks").update(shared).in("id", siblingIds);
      if (propagateError) {
        console.error("[workflow] updateTask (series propagation) failed:", propagateError.message);
      }
    }
  }

  // Fetched fresh rather than reusing the propagation fetch above, so a
  // shared-field edit just propagated above is reflected in whatever gets
  // copied onto any newly backfilled occurrence.
  if (data.recurrence !== "none") {
    await backfillSeriesOccurrences(await getSeriesMembers(seriesRootIdOf(data)));
  }

  return hydrateTask(data, lookups);
}

// Deletes just this one occurrence -- the rest of its series, if any, is
// untouched. This is the default; see deleteTaskSeries for "remove the
// whole thing".
export async function deleteTask(taskId: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  const { error } = await admin.from("tasks").delete().eq("id", taskId);

  if (error) {
    console.error("[workflow] deleteTask failed:", error.message);
    return false;
  }
  return true;
}

// Removes the whole series: taskId itself plus every other NOT-completed
// member. Completed occurrences are left alone as a record of work actually
// done -- confirmed directly. If the deleted set includes the series root,
// any surviving completed member's recurrence_parent_id is nulled out by
// the column's ON DELETE SET NULL rather than the row itself being
// destroyed, so its own history (title/due date/completion) stays intact,
// just no longer linked to a series that no longer exists.
export async function deleteTaskSeries(taskId: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  const { data: anchor, error: fetchError } = await admin
    .from("tasks")
    .select("id, recurrence_parent_id")
    .eq("id", taskId)
    .single<Pick<TaskRow, "id" | "recurrence_parent_id">>();

  if (fetchError || !anchor) {
    console.error("[workflow] deleteTaskSeries (fetch anchor) failed:", fetchError?.message);
    return false;
  }

  const [members, lookups] = await Promise.all([
    getSeriesMembers(seriesRootIdOf(anchor)),
    fetchLookupMaps(),
  ]);
  const openIds = members
    .filter((m) => !(lookups.statusesById.get(m.status_id)?.is_complete ?? false))
    .map((m) => m.id);
  if (openIds.length === 0) return true;

  const { error } = await admin.from("tasks").delete().in("id", openIds);
  if (error) {
    console.error("[workflow] deleteTaskSeries failed:", error.message);
    return false;
  }
  return true;
}

// Merges sourceId into intoTaskId for cleaning up admin/import mistakes
// (e.g. re-running Karbon Import before dedupe existed produced duplicate
// tasks for the same WorkItem). The target's own values always win; this
// only backfills fields the target is missing using the duplicate's values
// -- most usefully karbon_client_name, so combining a correctly-clientd
// duplicate with the one still carrying the original Karbon reference
// doesn't lose that reference. The source is deleted once backfilled.
export async function combineTasks(sourceId: string, intoTaskId: string): Promise<TaskWithDetails | null> {
  if (sourceId === intoTaskId) return null;

  const admin = getSupabaseAdmin();
  const [{ data: source, error: sourceError }, { data: target, error: targetError }] = await Promise.all([
    admin.from("tasks").select("*").eq("id", sourceId).maybeSingle<TaskRow>(),
    admin.from("tasks").select("*").eq("id", intoTaskId).maybeSingle<TaskRow>(),
  ]);
  if (sourceError || targetError || !source || !target) {
    console.error(
      "[workflow] combineTasks: source or target not found",
      sourceError?.message,
      targetError?.message
    );
    return null;
  }

  const fill: Partial<Record<keyof TaskRow, unknown>> = {};
  if (!target.assignee_id && source.assignee_id) fill.assignee_id = source.assignee_id;
  if (!target.type_id && source.type_id) fill.type_id = source.type_id;
  if (!target.due_date && source.due_date) fill.due_date = source.due_date;
  if (!target.start_date && source.start_date) fill.start_date = source.start_date;
  if (!target.karbon_client_name && source.karbon_client_name) fill.karbon_client_name = source.karbon_client_name;

  if (Object.keys(fill).length > 0) {
    const { error } = await admin.from("tasks").update(fill).eq("id", intoTaskId);
    if (error) {
      console.error("[workflow] combineTasks (backfill) failed:", error.message);
      return null;
    }
  }

  if (!(await deleteTask(sourceId))) {
    console.error("[workflow] combineTasks: backfilled target but failed to delete source", sourceId);
    return null;
  }

  const [{ data: refreshed, error: refreshError }, lookups] = await Promise.all([
    admin.from("tasks").select("*").eq("id", intoTaskId).single<TaskRow>(),
    fetchLookupMaps(),
  ]);
  if (refreshError || !refreshed) {
    console.error("[workflow] combineTasks (refetch) failed:", refreshError?.message);
    return null;
  }
  return hydrateTask(refreshed, lookups);
}

// Hands a task to another staff member temporarily -- the task stays on
// assigneeId's (the owner's) board, but shows up on tempAssigneeId's board
// too, flagged as a temporary reassignment. Pass null to hand it back.
export async function reassignTaskTemporarily(
  taskId: string,
  tempAssigneeId: string | null
): Promise<boolean> {
  const admin = getSupabaseAdmin();
  const { error } = await admin
    .from("tasks")
    .update({
      temp_assignee_id: tempAssigneeId,
      temp_assigned_at: tempAssigneeId ? new Date().toISOString() : null,
    })
    .eq("id", taskId);

  if (error) {
    console.error("[workflow] reassignTaskTemporarily failed:", error.message);
    return false;
  }
  return true;
}

// Moves a BAS/IAS task through the /bas-status approval pipeline, in either
// direction -- Pending <-> Ready for Approval <-> Waiting on Customer (the
// bas-stage API route enforces that a move only ever crosses one adjacent
// stage boundary; this function itself doesn't care which direction it's
// called from). The assignee side effect depends only on the TARGET stage:
// 'ready_for_approval' temporarily hands the task to approverStaffId (Steve)
// via reassignTaskTemporarily, the exact same temp_assignee_id mechanism My
// Work already uses for "Assigned to"; landing on 'pending' or
// 'waiting_on_customer' reverts to the original owner
// (reassignTaskTemporarily(taskId, null)) exactly like today's forward
// "Sent to Client" transition did. Every call also records a
// bas_stage_history row (migration 023) -- fromStage read off the task as it
// stood right before this update, changedByStaffId the acting user if the
// bas-stage route could resolve one (null otherwise, e.g. an admin login
// with no linked staff record -- no new auth plumbing invented for this).
// Callers (the bas-stage API route) are responsible for confirming the task
// is actually BAS/IAS-typed before calling this -- kept generic here since
// bas_stage itself is a plain column, not type-restricted at the DB level
// (see migration 022).
export async function setBasStage(
  taskId: string,
  stage: BasStage,
  approverStaffId: string,
  actorStaffId: string | null
): Promise<{ task: TaskWithDetails; historyEntry: BasStageHistoryEntry } | null> {
  const admin = getSupabaseAdmin();

  const { data: before, error: beforeError } = await admin
    .from("tasks")
    .select("bas_stage")
    .eq("id", taskId)
    .single<Pick<TaskRow, "bas_stage">>();
  if (beforeError || !before) {
    console.error("[workflow] setBasStage (read current stage) failed:", beforeError?.message);
    return null;
  }
  const fromStage: BasStage = before.bas_stage ?? "pending";

  const reassigned = await reassignTaskTemporarily(
    taskId,
    stage === "ready_for_approval" ? approverStaffId : null
  );
  if (!reassigned) return null;

  const { data, error } = await admin
    .from("tasks")
    .update({ bas_stage: stage })
    .eq("id", taskId)
    .select("*")
    .single<TaskRow>();

  if (error) {
    console.error("[workflow] setBasStage failed:", error.message);
    return null;
  }

  const { data: historyRow, error: historyError } = await admin
    .from("bas_stage_history")
    .insert({
      task_id: taskId,
      from_stage: fromStage,
      to_stage: stage,
      changed_by_staff_id: actorStaffId,
    })
    .select("*")
    .single<BasStageHistoryRow>();
  if (historyError || !historyRow) {
    console.error("[workflow] setBasStage (history insert) failed:", historyError?.message);
    return null;
  }

  const lookups = await fetchLookupMaps();
  return {
    task: hydrateTask(data, lookups),
    historyEntry: {
      id: historyRow.id,
      taskId: historyRow.task_id,
      fromStage: historyRow.from_stage,
      toStage: historyRow.to_stage,
      changedByStaffId: historyRow.changed_by_staff_id,
      changedByName: actorStaffId ? lookups.staffById.get(actorStaffId)?.name ?? null : null,
      changedAt: historyRow.changed_at,
    },
  };
}

// Every bas_stage_history row for the given tasks, grouped by task_id and
// sorted oldest-first within each group -- feeds /bas-status's per-card
// "History (n)" expandable section. Fetched in one batch for the whole
// board rather than per-card, same reasoning as fetchLookupMaps.
export async function getBasStageHistoryForTasks(
  taskIds: string[]
): Promise<Map<string, BasStageHistoryEntry[]>> {
  const result = new Map<string, BasStageHistoryEntry[]>();
  if (taskIds.length === 0) return result;

  const admin = getSupabaseAdmin();
  const [{ data, error }, lookups] = await Promise.all([
    admin
      .from("bas_stage_history")
      .select("*")
      .in("task_id", taskIds)
      .order("changed_at", { ascending: true })
      .returns<BasStageHistoryRow[]>(),
    fetchLookupMaps(),
  ]);

  if (error) {
    console.error("[workflow] getBasStageHistoryForTasks failed:", error.message);
    return result;
  }

  for (const row of data ?? []) {
    const entry: BasStageHistoryEntry = {
      id: row.id,
      taskId: row.task_id,
      fromStage: row.from_stage,
      toStage: row.to_stage,
      changedByStaffId: row.changed_by_staff_id,
      changedByName: row.changed_by_staff_id
        ? lookups.staffById.get(row.changed_by_staff_id)?.name ?? null
        : null,
      changedAt: row.changed_at,
    };
    const list = result.get(row.task_id);
    if (list) list.push(entry);
    else result.set(row.task_id, [entry]);
  }
  return result;
}

// Every job attached to a given customer, with its manager's name -- feeds
// the /clients drawer's Jobs section (the standalone /jobs page was
// retired in favour of jobs living under each client's tile).
export async function getJobsForCustomer(customerId: string): Promise<JobWithManager[]> {
  const admin = getSupabaseAdmin();
  const [{ data: jobs, error }, lookups] = await Promise.all([
    admin
      .from("jobs")
      .select("id, customer_id, xpm_job_id, name, partner_id, manager_id")
      .eq("customer_id", customerId)
      .order("name")
      .returns<JobRow[]>(),
    fetchLookupMaps(),
  ]);

  if (error) {
    console.error("[workflow] getJobsForCustomer failed:", error.message);
    return [];
  }

  return (jobs ?? []).map((row) => ({
    ...mapJob(row),
    managerName: row.manager_id ? lookups.staffById.get(row.manager_id)?.name ?? null : null,
  }));
}

// Every task on a given customer -- feeds the /clients drawer's task list.
export async function getTasksForCustomer(customerId: string): Promise<TaskWithDetails[]> {
  return getTasksForCustomerIds([customerId]);
}

// Builds the /clients tile-grid summary for every customer: its Manager
// (from the client's own XPM allocation -- see the note at the derivation
// below) and task counts by tone.
export const getClientSummaries = cache(async function getClientSummaries(): Promise<ClientSummary[]> {
  const admin = getSupabaseAdmin();
  const [
    { data: customers, error: customersError },
    { data: allTasks, error: tasksError },
    { data: allNotes, error: notesError },
    lookups,
  ] = await Promise.all([
    admin.from("customers").select("id, xpm_client_id, name, partner_id, manager_id, archived").order("name").returns<CustomerRow[]>(),
    // Only the four columns the tallies below actually read. This used to
    // be select("*"), which pulled every task body over the wire purely to
    // count them.
    admin.from("tasks").select("customer_id, status_id, type_id, due_date").returns<ClientSummaryTaskRow[]>(),
    admin.from("customer_notes").select("customer_id").returns<{ customer_id: string }[]>(),
    fetchLookupMaps(),
  ]);

  if (customersError) console.error("[workflow] getClientSummaries (customers) failed:", customersError.message);
  if (tasksError) console.error("[workflow] getClientSummaries (tasks) failed:", tasksError.message);
  if (notesError) console.error("[workflow] getClientSummaries (notes) failed:", notesError.message);

  const notesCountByCustomerId = new Map<string, number>();
  for (const note of allNotes ?? []) {
    notesCountByCustomerId.set(note.customer_id, (notesCountByCustomerId.get(note.customer_id) ?? 0) + 1);
  }

  const today = new Date().toISOString().slice(0, 10);

  // Tally every task in a single pass, keyed directly on its own
  // customer_id -- tasks are client-scoped (migration 017), so this no
  // longer needs a job index to attribute a task to its client.
  interface Tally {
    overdueCount: number;
    inProgressCount: number;
    completedCount: number;
    overdueBasCount: number;
    nextDueDate: string | null;
  }
  const tallies = new Map<string, Tally>();
  const tallyFor = (customerId: string): Tally => {
    let t = tallies.get(customerId);
    if (!t) {
      t = { overdueCount: 0, inProgressCount: 0, completedCount: 0, overdueBasCount: 0, nextDueDate: null };
      tallies.set(customerId, t);
    }
    return t;
  };

  for (const task of allTasks ?? []) {
    const tally = tallyFor(task.customer_id);

    const isComplete = lookups.statusesById.get(task.status_id)?.is_complete ?? false;
    const isOverdue = Boolean(task.due_date && task.due_date < today);

    if (isComplete) tally.completedCount += 1;
    else if (isOverdue) tally.overdueCount += 1;
    else tally.inProgressCount += 1;

    if (isOverdue && !isComplete && lookups.taskTypesById.get(task.type_id ?? "")?.name === BAS_TYPE_NAME) {
      tally.overdueBasCount += 1;
    }
    if (!isComplete && task.due_date && (!tally.nextDueDate || task.due_date < tally.nextDueDate)) {
      tally.nextDueDate = task.due_date;
    }
  }

  return (customers ?? []).map((c) => {
    // The client's own XPM Manager (jobManager), not an aggregate of its
    // jobs' managers. Deriving it from jobs produced "Multiple" for any
    // client whose work is legitimately split across service lines (a
    // bookkeeper on the BAS jobs, an advisor on the CFO job), and let stale
    // legacy jobs keep listing managers who no longer look after the client.
    const managerName = c.manager_id ? lookups.staffById.get(c.manager_id)?.name ?? null : null;
    const managerIds = c.manager_id ? [c.manager_id] : [];

    const tally = tallies.get(c.id);

    return {
      id: c.id,
      xpmClientId: c.xpm_client_id,
      name: c.name,
      managerName,
      managerIds,
      overdueCount: tally?.overdueCount ?? 0,
      inProgressCount: tally?.inProgressCount ?? 0,
      completedCount: tally?.completedCount ?? 0,
      overdueBasCount: tally?.overdueBasCount ?? 0,
      nextDueDate: tally?.nextDueDate ?? null,
      notesCount: notesCountByCustomerId.get(c.id) ?? 0,
      archived: c.archived,
    };
  });
});

// Single task lookup, hydrated -- used by the bas-stage route to check a
// task's type before allowing a stage transition, and to report its
// details in the resulting email.
export async function getTaskById(taskId: string): Promise<TaskWithDetails | null> {
  const admin = getSupabaseAdmin();
  const [{ data, error }, lookups] = await Promise.all([
    admin.from("tasks").select("*").eq("id", taskId).maybeSingle<TaskRow>(),
    fetchLookupMaps(),
  ]);
  if (error || !data) {
    if (error) console.error("[workflow] getTaskById failed:", error.message);
    return null;
  }
  return hydrateTask(data, lookups);
}

// Every task in the system, hydrated -- feeds the Monday Report's firm-wide
// aggregation (lib/mondayReport.ts), which needs every open task's due date
// regardless of who (if anyone) currently owns it, not scoped to any one
// staff/manager/partner board the way getTasksForStaff/Manager/Partner are.
export async function getAllTasks(): Promise<TaskWithDetails[]> {
  const admin = getSupabaseAdmin();
  const [{ data, error }, lookups] = await Promise.all([
    admin.from("tasks").select("*").returns<TaskRow[]>(),
    fetchLookupMaps(),
  ]);

  if (error) {
    console.error("[workflow] getAllTasks failed:", error.message);
    return [];
  }

  return (data ?? []).map((row) => hydrateTask(row, lookups));
}

interface CustomerNoteRow {
  id: string;
  customer_id: string;
  title: string | null;
  author_name: string;
  author_email: string | null;
  body: string;
  pinned: boolean;
  created_at: string;
}

// file defaults to null -- the only caller that constructs a note without
// immediately attaching its real file list is addCustomerNote (a single
// fresh insert), which the notes route itself fills in right after if a
// file was uploaded alongside it.
function mapCustomerNote(row: CustomerNoteRow): CustomerNote {
  return {
    id: row.id,
    customerId: row.customer_id,
    title: row.title,
    authorName: row.author_name,
    authorEmail: row.author_email,
    body: row.body,
    pinned: row.pinned,
    createdAt: row.created_at,
    file: null,
  };
}

// Pinned notes first (most-recently-pinned first among those), then
// everything else newest-first -- lets a Partner/Manager keep an important
// note visible at the top of a growing list without it aging out. Each
// note's attached file (if any) is fetched in the same pass, rather than
// the drawer needing a second round trip per note.
export async function getCustomerNotes(customerId: string): Promise<CustomerNote[]> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_notes")
    .select("*")
    .eq("customer_id", customerId)
    .order("pinned", { ascending: false })
    .order("created_at", { ascending: false })
    .returns<CustomerNoteRow[]>();

  if (error) {
    console.error("[workflow] getCustomerNotes failed:", error.message);
    return [];
  }
  const notes = (data ?? []).map(mapCustomerNote);
  if (notes.length === 0) return notes;

  const { data: fileRows, error: filesError } = await admin
    .from("customer_files")
    .select("*")
    .in(
      "note_id",
      notes.map((n) => n.id)
    )
    .returns<CustomerFileRow[]>();
  if (filesError) {
    console.error("[workflow] getCustomerNotes (attached files) failed:", filesError.message);
    return notes;
  }

  const filesWithUrls = await attachSignedUrls((fileRows ?? []).map(mapCustomerFile));
  const fileByNoteId = new Map(filesWithUrls.filter((f) => f.noteId).map((f) => [f.noteId as string, f]));
  return notes.map((n) => ({ ...n, file: fileByNoteId.get(n.id) ?? null }));
}

export async function addCustomerNote(
  customerId: string,
  authorName: string,
  authorEmail: string | null,
  body: string,
  title: string | null
): Promise<CustomerNote | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_notes")
    .insert({ customer_id: customerId, author_name: authorName, author_email: authorEmail, body, title })
    .select("*")
    .single<CustomerNoteRow>();

  if (error) {
    console.error("[workflow] addCustomerNote failed:", error.message);
    return null;
  }
  return mapCustomerNote(data);
}

export async function setCustomerNotePinned(noteId: string, pinned: boolean): Promise<CustomerNote | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_notes")
    .update({ pinned })
    .eq("id", noteId)
    .select("*")
    .single<CustomerNoteRow>();

  if (error) {
    console.error("[workflow] setCustomerNotePinned failed:", error.message);
    return null;
  }
  // mapCustomerNote always defaults file to null -- re-attached here so
  // toggling Pin doesn't make an existing attachment disappear from the
  // caller's optimistic update (both drawers just splice this object
  // straight into their notes list in place of the old one).
  return { ...mapCustomerNote(data), file: await getFileForNote(data.id) };
}

// Single-note counterpart to getCustomerNotes' batched file lookup -- used
// by setCustomerNotePinned, where only one note is ever in play.
async function getFileForNote(noteId: string): Promise<CustomerFile | null> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_files")
    .select("*")
    .eq("note_id", noteId)
    .maybeSingle<CustomerFileRow>();

  if (error) {
    console.error("[workflow] getFileForNote failed:", error.message);
    return null;
  }
  if (!data) return null;
  const [withUrl] = await attachSignedUrls([mapCustomerFile(data)]);
  return withUrl;
}

interface CustomerFileRow {
  id: string;
  customer_id: string;
  file_name: string;
  storage_path: string;
  content_type: string | null;
  size_bytes: number | null;
  uploaded_by_name: string | null;
  uploaded_by_email: string | null;
  created_at: string;
  note_id: string | null;
}

const FILES_BUCKET = "client-files";
const SIGNED_URL_TTL_SECONDS = 600;

function mapCustomerFile(row: CustomerFileRow): CustomerFile {
  return {
    id: row.id,
    customerId: row.customer_id,
    fileName: row.file_name,
    storagePath: row.storage_path,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    uploadedByName: row.uploaded_by_name,
    uploadedByEmail: row.uploaded_by_email,
    createdAt: row.created_at,
    noteId: row.note_id,
  };
}

// One batched call instead of one createSignedUrl round trip per file -- a
// client with many uploads used to fire that many separate Storage API
// calls on every /clients drawer open. Shared by getCustomerFiles and
// getCustomerNotes (for notes' attached files) so both get a usable,
// fresh download link without duplicating this.
async function attachSignedUrls(files: CustomerFile[]): Promise<CustomerFile[]> {
  if (files.length === 0) return files;
  const admin = getSupabaseAdmin();
  const { data: signedUrls, error: signedError } = await admin.storage
    .from(FILES_BUCKET)
    .createSignedUrls(
      files.map((f) => f.storagePath),
      SIGNED_URL_TTL_SECONDS
    );
  if (signedError) {
    console.error("[workflow] createSignedUrls failed:", signedError.message);
    return files;
  }

  const signedUrlByPath = new Map((signedUrls ?? []).map((s) => [s.path, s]));
  return files.map((file) => {
    const signed = signedUrlByPath.get(file.storagePath);
    if (!signed || signed.error) {
      if (signed?.error) {
        console.error("[workflow] createSignedUrls failed for", file.storagePath, signed.error);
      }
      return file;
    }
    return { ...file, downloadUrl: signed.signedUrl ?? undefined };
  });
}

// Lists a customer's STANDALONE files (uploaded via the Files section, not
// as a note's attachment -- see migration 031) with a fresh, time-limited
// signed download URL on each. The bucket is private, so nothing is ever
// served unsigned.
export async function getCustomerFiles(customerId: string): Promise<CustomerFile[]> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("customer_files")
    .select("*")
    .eq("customer_id", customerId)
    .is("note_id", null)
    .order("created_at", { ascending: false })
    .returns<CustomerFileRow[]>();

  if (error) {
    console.error("[workflow] getCustomerFiles failed:", error.message);
    return [];
  }
  return attachSignedUrls((data ?? []).map(mapCustomerFile));
}

// Uploads the file's bytes to Storage, then records its metadata. Returns
// null (and logs) if either step fails -- callers should treat that as a
// failed upload, not a partial one, since an orphaned storage object with
// no metadata row is harmless (just unreachable dead weight). noteId
// attaches the file to a note (customer_notes's row id) instead of leaving
// it standalone -- see getCustomerFiles/getCustomerNotes above for what
// that changes about where the file shows up.
export async function uploadCustomerFile(
  customerId: string,
  file: File,
  uploadedByName: string,
  uploadedByEmail: string | null,
  noteId: string | null = null
): Promise<CustomerFile | null> {
  const admin = getSupabaseAdmin();
  const storagePath = `${customerId}/${crypto.randomUUID()}-${file.name}`;
  const bytes = new Uint8Array(await file.arrayBuffer());

  const { error: uploadError } = await admin.storage
    .from(FILES_BUCKET)
    .upload(storagePath, bytes, { contentType: file.type || undefined });

  if (uploadError) {
    console.error("[workflow] uploadCustomerFile (storage) failed:", uploadError.message);
    return null;
  }

  const { data, error } = await admin
    .from("customer_files")
    .insert({
      customer_id: customerId,
      file_name: file.name,
      storage_path: storagePath,
      content_type: file.type || null,
      size_bytes: file.size,
      uploaded_by_name: uploadedByName,
      uploaded_by_email: uploadedByEmail,
      note_id: noteId,
    })
    .select("*")
    .single<CustomerFileRow>();

  if (error) {
    console.error("[workflow] uploadCustomerFile (metadata) failed:", error.message);
    return null;
  }
  const [withUrl] = await attachSignedUrls([mapCustomerFile(data)]);
  return withUrl;
}

// The status a fresh, unstarted task should land in -- lowest sort_order
// among statuses not marked complete (falls back to the first status if
// every status is somehow marked complete). Same rule NewTaskModal.tsx
// applies client-side for its own default; used here so copied/templated
// tasks never inherit a source task's "Completed" status.
export async function defaultOpenStatusId(): Promise<string | null> {
  const statuses = await listStatuses();
  const openStatus = [...statuses].sort((a, b) => a.sortOrder - b.sortOrder).find((s) => !s.isComplete);
  return openStatus?.id ?? statuses[0]?.id ?? null;
}

// The counterpart to defaultOpenStatusId above, for setCustomerArchived's
// bulk-complete -- this system has exactly one is_complete status today
// ("Completed"), but picked by sortOrder rather than assumed singular in
// case that ever changes.
async function defaultCompleteStatusId(): Promise<string | null> {
  const statuses = await listStatuses();
  const completeStatus = [...statuses].sort((a, b) => a.sortOrder - b.sortOrder).find((s) => s.isComplete);
  return completeStatus?.id ?? null;
}

// Archiving a client ("they've moved on") shouldn't leave its outstanding
// tasks sitting open forever -- they'd keep counting toward Overdue/In
// progress tallies and the dashboard/daily-digest/BAS pipeline even though
// nobody's meant to be working the client any more. Bulk-completes every
// not-already-complete task directly (status + completion stamp only) --
// deliberately NOT going through updateTask/backfillSeriesOccurrences, since a
// recurring task being archived away must not spawn its next occurrence --
// backfillAllRecurringSeries's daily cron also excludes archived clients, so
// this isn't just a one-time skip; see that function's comment.
// actorStaffId is null for the automated XPM-resync path (see xpmSync.ts);
// the manual archive button passes the admin's own staff id when it has one.
export async function completeOpenTasksForCustomer(
  customerId: string,
  actorStaffId: string | null
): Promise<number> {
  const completeStatusId = await defaultCompleteStatusId();
  if (!completeStatusId) {
    console.error("[workflow] completeOpenTasksForCustomer: no complete status configured");
    return 0;
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from("tasks")
    .update({
      status_id: completeStatusId,
      completed_at: new Date().toISOString(),
      completed_by_staff_id: actorStaffId,
    })
    .eq("customer_id", customerId)
    .neq("status_id", completeStatusId)
    .select("id");

  if (error) {
    console.error("[workflow] completeOpenTasksForCustomer failed:", error.message);
    return 0;
  }
  return data?.length ?? 0;
}

// Copies a task onto a (usually different) client: same title/type/
// recurrence, but a fresh due_date/start_date (left null -- a copied task's
// timing is specific to the client it came from, not something that should
// silently carry over onto someone else's schedule), no assignee (the
// destination client likely has a different responsible staff member), and
// the default open status rather than whatever the source task's status was
// (in particular, never copies over "Completed").
export async function copyTaskToClient(
  taskId: string,
  destinationCustomerId: string
): Promise<{ id: string } | null> {
  const admin = getSupabaseAdmin();
  const { data: source, error } = await admin
    .from("tasks")
    .select("title, type_id, recurrence")
    .eq("id", taskId)
    .single<{ title: string; type_id: string | null; recurrence: RecurrenceInterval }>();

  if (error || !source) {
    console.error("[workflow] copyTaskToClient (fetch source) failed:", error?.message);
    return null;
  }

  const statusId = await defaultOpenStatusId();
  if (!statusId) {
    console.error("[workflow] copyTaskToClient: no statuses configured");
    return null;
  }

  return createTask({
    customerId: destinationCustomerId,
    title: source.title,
    typeId: source.type_id,
    recurrence: source.recurrence,
    statusId,
  });
}

interface TaskTemplateRow {
  id: string;
  name: string;
  created_at: string;
}

interface TaskTemplateItemRow {
  id: string;
  template_id: string;
  title: string;
  type_id: string | null;
  recurrence: RecurrenceInterval;
  sort_order: number;
}

// Saves the given tasks' shape (title/type/recurrence only -- deliberately
// not due_date/start_date/assignee_id/status_id/completed_at, since a
// template is a reusable shape, not a snapshot of one client's actual
// schedule/staffing/progress) as a new named template.
export async function saveTasksAsTemplate(
  name: string,
  taskIds: string[]
): Promise<{ id: string } | null> {
  if (taskIds.length === 0) {
    console.error("[workflow] saveTasksAsTemplate: no task ids given");
    return null;
  }

  const admin = getSupabaseAdmin();
  const { data: sourceTasks, error: fetchError } = await admin
    .from("tasks")
    .select("id, title, type_id, recurrence")
    .in("id", taskIds)
    .returns<{ id: string; title: string; type_id: string | null; recurrence: RecurrenceInterval }[]>();

  if (fetchError || !sourceTasks || sourceTasks.length === 0) {
    console.error("[workflow] saveTasksAsTemplate (fetch source tasks) failed:", fetchError?.message);
    return null;
  }

  // Preserve the caller's chosen order (taskIds), not whatever order the
  // DB happened to return rows in.
  const byId = new Map(sourceTasks.map((t) => [t.id, t]));
  const orderedTasks = taskIds.map((id) => byId.get(id)).filter((t): t is NonNullable<typeof t> => Boolean(t));

  const { data: template, error: templateError } = await admin
    .from("task_templates")
    .insert({ name })
    .select("id")
    .single<{ id: string }>();

  if (templateError || !template) {
    console.error("[workflow] saveTasksAsTemplate (create template) failed:", templateError?.message);
    return null;
  }

  const { error: itemsError } = await admin.from("task_template_items").insert(
    orderedTasks.map((t, index) => ({
      template_id: template.id,
      title: t.title,
      type_id: t.type_id,
      recurrence: t.recurrence,
      sort_order: index,
    }))
  );

  if (itemsError) {
    console.error("[workflow] saveTasksAsTemplate (create items) failed:", itemsError.message);
    return null;
  }

  return template;
}

export async function listTaskTemplates(): Promise<TaskTemplateSummary[]> {
  const admin = getSupabaseAdmin();
  const [{ data: templates, error: templatesError }, { data: items, error: itemsError }] = await Promise.all([
    admin.from("task_templates").select("id, name, created_at").order("created_at", { ascending: false }).returns<TaskTemplateRow[]>(),
    admin.from("task_template_items").select("template_id").returns<{ template_id: string }[]>(),
  ]);

  if (templatesError) {
    console.error("[workflow] listTaskTemplates failed:", templatesError.message);
    return [];
  }
  if (itemsError) console.error("[workflow] listTaskTemplates (item counts) failed:", itemsError.message);

  const countByTemplateId = new Map<string, number>();
  for (const item of items ?? []) {
    countByTemplateId.set(item.template_id, (countByTemplateId.get(item.template_id) ?? 0) + 1);
  }

  return (templates ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    createdAt: t.created_at,
    itemCount: countByTemplateId.get(t.id) ?? 0,
  }));
}

export async function getTaskTemplate(templateId: string): Promise<TaskTemplateWithItems | null> {
  const admin = getSupabaseAdmin();
  const [{ data: template, error: templateError }, { data: items, error: itemsError }, lookups] = await Promise.all([
    admin.from("task_templates").select("id, name, created_at").eq("id", templateId).single<TaskTemplateRow>(),
    admin
      .from("task_template_items")
      .select("id, template_id, title, type_id, recurrence, sort_order")
      .eq("template_id", templateId)
      .order("sort_order")
      .returns<TaskTemplateItemRow[]>(),
    fetchLookupMaps(),
  ]);

  if (templateError || !template) {
    console.error("[workflow] getTaskTemplate failed:", templateError?.message);
    return null;
  }
  if (itemsError) console.error("[workflow] getTaskTemplate (items) failed:", itemsError.message);

  const mappedItems: TaskTemplateItem[] = (items ?? []).map((i) => {
    const type = i.type_id ? lookups.taskTypesById.get(i.type_id) : undefined;
    return {
      id: i.id,
      templateId: i.template_id,
      title: i.title,
      typeId: i.type_id,
      typeName: type?.name ?? null,
      typeColor: type?.color ?? null,
      recurrence: i.recurrence,
      sortOrder: i.sort_order,
    };
  });

  return {
    id: template.id,
    name: template.name,
    createdAt: template.created_at,
    itemCount: mappedItems.length,
    items: mappedItems,
  };
}

// Bulk-creates fresh tasks on destinationCustomerId from a template's items
// -- same "no dates, no assignee, default open status" rule as
// copyTaskToClient, since applying a template should never smuggle in stale
// scheduling from whichever client the template was originally captured
// from.
export async function applyTemplateToClient(
  templateId: string,
  destinationCustomerId: string
): Promise<{ created: number } | null> {
  const template = await getTaskTemplate(templateId);
  if (!template) return null;
  if (template.items.length === 0) return { created: 0 };

  const statusId = await defaultOpenStatusId();
  if (!statusId) {
    console.error("[workflow] applyTemplateToClient: no statuses configured");
    return null;
  }

  const admin = getSupabaseAdmin();
  const { error } = await admin.from("tasks").insert(
    template.items.map((item) => ({
      customer_id: destinationCustomerId,
      title: item.title,
      type_id: item.typeId,
      recurrence: item.recurrence,
      status_id: statusId,
    }))
  );

  if (error) {
    console.error("[workflow] applyTemplateToClient failed:", error.message);
    return null;
  }

  return { created: template.items.length };
}
