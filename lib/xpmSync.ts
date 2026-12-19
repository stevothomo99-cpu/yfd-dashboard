import { getSupabaseAdmin } from "./supabase";
import { getSettings } from "./settings";
import { completeOpenTasksForCustomer, invalidateWorkflowReferenceCache } from "./workflow";
import {
  fetchXpmJobsForPartner,
  fetchXpmClientsWithManagerForPartner,
  fetchAllXpmStaffRecords,
  invalidateXpmTimesheets,
  isXpmConfigured,
  XpmNotConfiguredError,
} from "./xpm";

// Full-replace sync of the XPM-native work-item system's reference data
// (staff/customers/jobs) from a live XPM tenant -- the "wire in real data"
// step that replaces the trial dummy rows. Tasks are dashboard-native and
// are never touched here at all, including when a job drops out of the
// partner's InProgress list (completed, reassigned to a different partner,
// etc.) and gets pruned below -- tasks are scoped by customer_id, not by
// job, so a job disappearing has no tasks tied to it to take with it
// (migration 017).
//
// Mapping confirmed directly against the live tenant: clients (not jobs)
// carry the real Partner/Manager assignment -- a client's accountManager
// field is the Partner filter itself (scopes which clients are "ours"),
// and a client's jobManager field is our internal "Staff" role. The
// Partner named in Settings becomes the sole "Partner" role row; everyone
// who manages one of their clients becomes a "Staff" role row. Jobs are
// then matched to whichever of those clients they belong to -- deriving
// the client roster from jobs instead (the original approach) missed
// clients whose jobs happened to fall outside job.api/list's date window,
// and 225 archived/deleted clients get returned by client.api/list
// alongside the ~90 real active ones -- deleted ones are filtered out
// (fetchXpmClientsWithManagerForPartner), archived ones are kept and synced
// with customers.archived set to true rather than being pruned below.

export interface WorkflowSyncResult {
  partnerName: string;
  staffUpserted: number;
  staffRemoved: number;
  customersUpserted: number;
  customersRemoved: number;
  // Of customersUpserted, how many are currently archived (per XPM's own
  // isArchived flag) -- not a delta, just this sync's current count, so an
  // admin can see at a glance whether something just got archived.
  customersArchived: number;
  // How many outstanding tasks got auto-completed this sync because their
  // client just crossed into archived -- see completeOpenTasksForCustomer.
  tasksCompletedForNewlyArchived: number;
  jobsUpserted: number;
  jobsRemoved: number;
}

interface IdXpmIdRow {
  id: string;
  xpm_staff_id?: string | null;
  xpm_client_id?: string | null;
  xpm_job_id?: string | null;
}

export async function syncWorkflowFromXpm(): Promise<WorkflowSyncResult> {
  if (!isXpmConfigured()) throw new XpmNotConfiguredError();

  const settings = await getSettings();
  const partnerName = settings.partnerName.trim();
  if (!partnerName) {
    throw new Error("Set a Partner name in Settings before syncing.");
  }

  const [clients, jobs, allStaff] = await Promise.all([
    fetchXpmClientsWithManagerForPartner(partnerName),
    fetchXpmJobsForPartner(partnerName),
    fetchAllXpmStaffRecords(),
  ]);

  const partnerRecord = allStaff.find((s) => s.name === partnerName);
  if (!partnerRecord) {
    throw new Error(
      `No XPM staff member named "${partnerName}" -- check the Partner filter spelling in Settings.`,
    );
  }

  const managerIds = new Set<string>();
  for (const c of clients) {
    if (c.managerId) managerIds.add(c.managerId);
  }
  // The Partner is sometimes also their own client's manager -- exclude
  // their uuid here so they don't appear twice in the same upsert batch
  // (once as Partner, once as Staff), which Postgres rejects.
  managerIds.delete(partnerRecord.uuid);
  const managerRecords = allStaff.filter((s) => managerIds.has(s.uuid));
  const clientManagerId = new Map(clients.map((c) => [c.id, c.managerId]));

  const admin = getSupabaseAdmin();

  // -- Staff: Partner + everyone who manages one of their jobs. Deduped by
  // xpm_staff_id (Map, so a later entry for the same id just overwrites the
  // earlier one) -- Postgres rejects an upsert whose VALUES list touches
  // the same ON CONFLICT key twice, and XPM's own data has repeatedly shown
  // up with unexpected self-references (e.g. the Partner also managing one
  // of their own jobs), so dedup defensively rather than chasing each case
  // individually. --
  //
  // `included` is deliberately NOT in this payload. It's the include/exclude
  // toggle on the Settings page, so the sync must leave whatever is stored
  // alone -- writing `included: true` here (as it used to) silently switched
  // every excluded person back on the next time anyone pressed resync. New
  // rows still default to true via the column default (migration 003).
  const staffById = new Map<
    string,
    { xpm_staff_id: string; name: string; email: string; role: "Partner" | "Staff" }
  >();
  staffById.set(partnerRecord.uuid, {
    xpm_staff_id: partnerRecord.uuid,
    name: partnerRecord.name,
    email: partnerRecord.email,
    role: "Partner",
  });
  for (const s of managerRecords) {
    if (staffById.has(s.uuid)) continue;
    staffById.set(s.uuid, { xpm_staff_id: s.uuid, name: s.name, email: s.email, role: "Staff" });
  }
  const staffUpserts = Array.from(staffById.values());

  const { data: upsertedStaff, error: staffUpsertError } = await admin
    .from("staff")
    .upsert(staffUpserts, { onConflict: "xpm_staff_id" })
    .select("id, xpm_staff_id");
  if (staffUpsertError) throw new Error(`Staff upsert failed: ${staffUpsertError.message}`);

  const staffIdByXpmId = new Map(
    (upsertedStaff ?? []).map((s) => [s.xpm_staff_id as string, s.id as string]),
  );
  const partnerLocalId = staffIdByXpmId.get(partnerRecord.uuid);
  if (!partnerLocalId) throw new Error("Partner staff upsert did not return an id.");

  // -- Customers: every client (active or archived, not deleted) whose
  // accountManager is the Partner (deduped by xpm_client_id, same reasoning
  // as staff above) -- manager_id is the client's own XPM jobManager --
  // stored on the client rather than only used as a per-job fallback, so
  // /clients can show "who manages this client" without inferring it from
  // the client's job list (which conflates service-line splits and stale
  // legacy jobs). `archived` mirrors the client's own isArchived flag in
  // XPM -- see fetchXpmClientsWithManagerForPartner's comment -- so a client
  // archived there gets archived here too instead of hard-deleted by the
  // stale-customer prune below.
  const customerById = new Map<
    string,
    { xpm_client_id: string; name: string; partner_id: string; manager_id: string | null; archived: boolean }
  >();
  for (const c of clients) {
    if (customerById.has(c.id)) continue;
    customerById.set(c.id, {
      xpm_client_id: c.id,
      name: c.name,
      partner_id: partnerLocalId,
      manager_id: c.managerId ? staffIdByXpmId.get(c.managerId) ?? null : null,
      archived: c.archived,
    });
  }
  const customerUpserts = Array.from(customerById.values());

  // Fetched before the upsert below overwrites it -- needed to tell "just
  // archived this sync" apart from "was already archived last sync", so a
  // client's outstanding tasks only get swept once, right when it crosses
  // over, not re-checked (harmlessly, but needlessly) on every future sync.
  const { data: customersBeforeSync, error: customersBeforeSyncError } = await admin
    .from("customers")
    .select("id, xpm_client_id, archived")
    .returns<(IdXpmIdRow & { archived: boolean })[]>();
  if (customersBeforeSyncError) throw new Error(`Customer lookup failed: ${customersBeforeSyncError.message}`);
  const wasArchivedByXpmId = new Map(
    (customersBeforeSync ?? [])
      .filter((c): c is typeof c & { xpm_client_id: string } => Boolean(c.xpm_client_id))
      .map((c) => [c.xpm_client_id, c.archived]),
  );

  const { data: upsertedCustomers, error: customerUpsertError } = await admin
    .from("customers")
    .upsert(customerUpserts, { onConflict: "xpm_client_id" })
    .select("id, xpm_client_id");
  if (customerUpsertError) throw new Error(`Customer upsert failed: ${customerUpsertError.message}`);

  const customerIdByXpmId = new Map(
    (upsertedCustomers ?? []).map((c) => [c.xpm_client_id as string, c.id as string]),
  );

  // Same reasoning as the manual Archive button (setCustomerArchived in
  // lib/workflow.ts) -- a client that just became archived this sync
  // shouldn't leave outstanding tasks sitting open, counting toward
  // Overdue/In progress and the dashboard, now that nobody's meant to be
  // working it.
  const newlyArchivedLocalIds = clients
    .filter((c) => c.archived && wasArchivedByXpmId.get(c.id) !== true)
    .map((c) => customerIdByXpmId.get(c.id))
    .filter((id): id is string => Boolean(id));
  let tasksCompletedForNewlyArchived = 0;
  for (const customerId of newlyArchivedLocalIds) {
    tasksCompletedForNewlyArchived += await completeOpenTasksForCustomer(customerId, null);
  }

  // -- Jobs (deduped by xpm_job_id, same reasoning as staff above). Manager
  // falls back to the job's client's jobManager when the job itself
  // doesn't set one (several automated/ad-hoc jobs have no manager field
  // at all). --
  const jobById = new Map<
    string,
    { xpm_job_id: string; customer_id: string; name: string; partner_id: string; manager_id: string | null }
  >();
  for (const job of jobs) {
    if (!job.client?.uuid || !customerIdByXpmId.has(job.client.uuid)) continue;
    if (jobById.has(job.uuid)) continue;
    const managerXpmId = job.manager?.uuid ?? clientManagerId.get(job.client.uuid) ?? null;
    jobById.set(job.uuid, {
      xpm_job_id: job.uuid,
      customer_id: customerIdByXpmId.get(job.client.uuid)!,
      name: job.name,
      partner_id: partnerLocalId,
      manager_id: managerXpmId ? staffIdByXpmId.get(managerXpmId) ?? null : null,
    });
  }
  const jobUpserts = Array.from(jobById.values());

  const { error: jobUpsertError } =
    jobUpserts.length > 0
      ? await admin.from("jobs").upsert(jobUpserts, { onConflict: "xpm_job_id" })
      : { error: null };
  if (jobUpsertError) throw new Error(`Job upsert failed: ${jobUpsertError.message}`);

  // -- Prune stale rows: anything left over from the dummy trial data (no
  // xpm_*_id) or previously synced but no longer in the Partner's current
  // InProgress book of business. --
  //
  // No companion task cleanup here (there used to be one, deleting tasks by
  // job_id) -- migration 017 dropped tasks.job_id entirely and moved tasks
  // to being scoped directly by customer_id instead ("No task field carries
  // any job-specific meaning"), so a job going stale has no tasks tied to
  // it to clean up. The leftover delete-by-job_id call just threw ("column
  // tasks.job_id does not exist") the first time staleJobIds was non-empty
  // since that migration.
  const keepJobXpmIds = new Set(jobUpserts.map((j) => j.xpm_job_id));
  const { data: existingJobs, error: existingJobsError } = await admin
    .from("jobs")
    .select("id, xpm_job_id")
    .returns<IdXpmIdRow[]>();
  if (existingJobsError) throw new Error(`Job lookup failed: ${existingJobsError.message}`);

  const staleJobIds = (existingJobs ?? [])
    .filter((j) => !j.xpm_job_id || !keepJobXpmIds.has(j.xpm_job_id))
    .map((j) => j.id);

  if (staleJobIds.length > 0) {
    const { error: jobDeleteError } = await admin.from("jobs").delete().in("id", staleJobIds);
    if (jobDeleteError) throw new Error(`Stale job cleanup failed: ${jobDeleteError.message}`);
  }

  const keepCustomerXpmIds = new Set(customerUpserts.map((c) => c.xpm_client_id));

  // A null xpm_client_id no longer means "leftover dummy trial data" -- the
  // Karbon Import mapping page can now create a bare client with no XPM
  // linkage on purpose (createCustomer in lib/workflow.ts, for a Karbon
  // client that genuinely isn't in XPM yet), and that client needs to
  // survive every future resync, not get silently deleted by the next one.
  // Only prune a customer that WAS XPM-synced (has an xpm_client_id) but has
  // since dropped out of customerUpserts above -- which, since that list
  // now includes archived clients too, only happens when a client is
  // genuinely deleted in XPM or reassigned to a different Partner. An
  // archived-in-XPM client is never in this set; it was upserted with
  // archived: true instead. Reuses customersBeforeSync (fetched above,
  // before the upsert) rather than a second identical query.
  const staleCustomerIds = (customersBeforeSync ?? [])
    .filter((c) => c.xpm_client_id && !keepCustomerXpmIds.has(c.xpm_client_id))
    .map((c) => c.id);

  if (staleCustomerIds.length > 0) {
    const { error: customerDeleteError } = await admin
      .from("customers")
      .delete()
      .in("id", staleCustomerIds);
    if (customerDeleteError) throw new Error(`Stale customer cleanup failed: ${customerDeleteError.message}`);
  }

  const keepStaffXpmIds = new Set(staffUpserts.map((s) => s.xpm_staff_id));
  // Agents (staff.is_agent, migration 034) are never XPM staff, so they'd
  // all look stale below -- and deleting one would also unassign every task
  // it holds. Filtered out in the query itself so an agent can never become
  // a deletion candidate, whatever the filter below does.
  const { data: existingStaff, error: existingStaffError } = await admin
    .from("staff")
    .select("id, xpm_staff_id")
    .eq("is_agent", false)
    .returns<IdXpmIdRow[]>();
  if (existingStaffError) throw new Error(`Staff lookup failed: ${existingStaffError.message}`);

  const staleStaffIds = (existingStaff ?? [])
    .filter((s) => !s.xpm_staff_id || !keepStaffXpmIds.has(s.xpm_staff_id))
    .map((s) => s.id);

  if (staleStaffIds.length > 0) {
    // Defensive: clear any remaining task assignments to a staff row that's
    // about to be removed before deleting it (should only ever be dummy
    // trial tasks left dangling by the job/customer cleanup above).
    await admin.from("tasks").update({ assignee_id: null }).in("assignee_id", staleStaffIds);
    await admin.from("tasks").update({ temp_assignee_id: null }).in("temp_assignee_id", staleStaffIds);

    const { error: staffDeleteError } = await admin.from("staff").delete().in("id", staleStaffIds);
    if (staffDeleteError) throw new Error(`Stale staff cleanup failed: ${staffDeleteError.message}`);
  }

  // Timesheets are served from a cache this sync doesn't otherwise touch, so
  // without this a sync leaves stale (possibly rate-limit-truncated) hours in
  // place -- which reads as "I synced and the numbers are still wrong".
  await invalidateXpmTimesheets(partnerName);
  // Same reasoning for the staff/customers reference cache (lib/workflow.ts)
  // this full-replace just rewrote -- without this, pages can serve the
  // pre-sync roster for the rest of the fresh window.
  await invalidateWorkflowReferenceCache();

  return {
    partnerName,
    staffUpserted: staffUpserts.length,
    staffRemoved: staleStaffIds.length,
    customersUpserted: customerUpserts.length,
    customersRemoved: staleCustomerIds.length,
    customersArchived: customerUpserts.filter((c) => c.archived).length,
    tasksCompletedForNewlyArchived,
    jobsUpserted: jobUpserts.length,
    jobsRemoved: staleJobIds.length,
  };
}
