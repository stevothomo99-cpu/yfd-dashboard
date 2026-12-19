# YFD Dashboard — Project Context Document

**Version:** 5.6
**Last updated:** 9 September 2026
**Owner:** CEO (Steve Thomas), Your Finance Department (YFD)
**Purpose:** Full context for any developer or AI coding assistant picking up this project. Describes what is **actually built and deployed**, not a spec or plan.

v3.0 described the XPM-native practice-management system replacing Karbon. v4.0 keeps that architecture and records a large round of correctness work on top of it: the timesheet figures were wrong in three independent ways (§4.1, §6.1), a client's Manager was being inferred rather than read (§6), and the XPM client silently dropped data under rate limiting (§4.1). v4.1 adds a fourth timesheet correction — a billable-share denominator that omitted a bucket, and unlogged hours that were counted nowhere (§6.1). v4.2 removes the last of Karbon from Settings and makes the Included staff toggles actually take effect (§6.3). v4.3 moves tasks/workflow off jobs and onto clients entirely (§6) — the same job-vs-client confusion already fixed once on Manager allocations, this time in the tasks table's own foreign key. v5.0 is one long session's worth of feature work on top of that foundation: a new BAS approval-pipeline page (§6.5), a weekly Monday Report email (§6.4), a task completion audit trail (§6.6), a `/my-work` and `/timesheets` round of polish, and an in-progress `/team`+`/leaderboard` merge that three earlier attempts had failed to land. v5.0's own "Pick up here" note was closed out in v5.1: the `/team`+`/leaderboard` merge is done — see §6.7. v5.2 adds a full weekly email schedule (§6.4/§6.8/§6.9) — a Sunday firm-wide overdue summary, Monday-morning per-staff workflow update, two timesheet submission reminders, and a midday round of a Partner summary plus a personal whole-FY shortfall overview, all recorded as a standing reference at Settings → Email Schedule. v5.3 adds a Daily Digest (§6.10) — a lighter overdue+due-today email firing every morning except Monday — and, more importantly, records that none of this schedule is actually delivering yet: a live production check on 4 Sep 2026 found every `/api/reports/*` cron firing on schedule but returning `401` from its own `CRON_SECRET` check, meaning that env var isn't actually set correctly in Vercel's Production environment (§6.4) — check this before assuming any of §6.4/§6.8/§6.9/§6.10 is live. v5.4 adds outstanding Dashboard To-Do items to both the Workflow Update and Daily Digest (§6.4/§6.10, via `lib/todos.ts`'s new `listOutstandingTodoLines`) — the one piece of the practice's spec that had no email presence at all — and retimes the Overdue Summary from Sunday 20:00 AEST to the actually-requested Sunday 12:00pm (midday) AEST. v5.5 (§4.8) makes the To-Do modal show the original forwarded email's body (previously only the subject was visible), and adds an "Assign to" picker with a full reassignment loop — migration 026's `assigned_by_staff_id` tracks who last reassigned a to-do (distinct from `created_by_email`/`created_by_name`, the original forwarder), the new owner gets emailed, and whoever assigned it gets emailed back once it's marked done or discarded. **v5.6 turns the static Email Schedule page into an interactive Settings → Notifications page** (§6.9, `lib/notificationRegistry.ts`) — a real "View template" preview per notification (built from live current data) and a recipients checklist (UI only, not yet persisted) — and **starts drafting a second, genuinely different category: client-facing notifications** (§6.11), beginning with "BAS Workflow". That's UI/template only so far — a checkbox + schedule picker on the task modal, a draft email template, all clearly flagged as not wired to anything real yet, since the data model has no client contact email to send to and no per-task schedule engine.

---

## 1. Project Overview

Two things live in one Next.js app:

1. **An internal practice-management tool** (`/my-work`, `/clients`, `/timesheets`, `/dashboard`) — replaces Karbon. Real staff/customers/jobs synced from Xero Practice Manager (XPM); tasks, notes, files, and task templates are native to this app. Role-based scoping (Partner/Manager/Staff) governs who can see and edit what. Multiple real users log in (not just the CEO) via a proper account system with password reset and admin user management.
2. **Business KPIs** (`/personal`, admin-only) — the original CEO-facing page: HubSpot pipeline, Xero Accounting revenue, Google Search Console/GA4 web metrics, FocablyED/SiteMargin churn. Still mostly Tailwind-styled (legacy), unlike the rest of the app.

Repo: `stevothomo99-cpu/yfd-dashboard`. Deploys to Vercel on every push to `main`.

---

## 2. Tech Stack (as built)

| Layer | Choice |
|---|---|
| Framework | Next.js 16 (App Router, Turbopack), React 19 |
| Language | TypeScript |
| Styling | **Inline `style={{...}}` is the convention everywhere except `/personal`**, which stays Tailwind (legacy, never migrated). Don't introduce Tailwind classes into workflow pages or vice versa. |
| Middleware | This Next.js version renamed `middleware.ts` → **`proxy.ts`** (see `node_modules/next/dist/docs/`) — that's where the NextAuth `authorized` callback is actually wired up, not a top-level `middleware.ts`. |
| Auth | NextAuth v5 beta, Credentials provider (`auth.ts`) backed entirely by `dashboard_users` (Supabase Auth for password storage) — see §7. |
| Database | Supabase Postgres, project **`yfd-workflow`** (id `xbjxrvqydcbwldnrexqu`) — dashboard_users, staff, customers, jobs, tasks, and everything else in §6. RLS enabled with no policies on every table; all access goes through the service-role client (`lib/supabase.ts`'s `getSupabaseAdmin()`). Separate Supabase projects exist per-product for FocablyED/SiteMargin metrics (§4.5/4.6) — don't conflate them. |
| Cache | Redis via `ioredis` (`REDIS_URL`, e.g. Upstash attached in Vercel's Storage tab). In-memory `Map` fallback in dev if unset. **Cache only** — nothing is stored solely in Redis any more (see §6.2). Supports stale-while-revalidate (`cachedSWR`/`cachedEncryptedSWR`), which serves an expired value and refreshes after the response via `next/server`'s `after()`. |
| Outbound email | Resend — two separate integrations: Supabase Auth's own SMTP relay (password reset emails) and `lib/resend.ts` (our own backend's transactional emails, e.g. to-do notifications). Same API key, genuinely separate wiring — see §7 and §4.8. |
| Inbound email | Resend's Inbound feature (webhook-based) — see §4.8. |
| Hosting | Vercel — repo push = deploy |

---

## 3. Current Routes

| Route | Who sees it | Purpose |
|---|---|---|
| `/login` | public | Credentials login (username or email + password, optional TOTP step) |
| `/forgot-password` → `/reset-password` | public | Self-service password reset via Supabase Auth's recovery email |
| `/change-password` | any logged-in user | Voluntary password change; also where a forced first-login change lands (see §7) |
| `/dashboard` | everyone | Personal "Work overview" — BAS status, overdue work items, billable utilisation tile, and **two To-Do tiles** side by side at 2:1 — confirmed items (Complete/Edit/Discard, sortable columns) and a to-confirm triage queue (see §4.8) |
| `/my-work` | everyone | Task table, scoped by Partner/Manager/Staff hierarchy. Columns are **drag-reorderable and drag-resizable** (session-only, not persisted); default order is Assigned to/Client/Start/Name/Category/Status/Due/Owner. Row actions (Edit/Move to/Combine/Delete) collapse into a single kebab menu per row instead of four inline links. **Clicking a row itself** opens the task edit modal pre-filled (drill-down) — the kebab menu still works independently (stops propagation). Status filter has a date-derived **"Overdue"** option (start-date-based, matching this page's own convention — see §6.6 for why that's deliberately different from the Monday Report's due-date convention) that combines with real statuses. Displayed dates are `DD-MMM-YYYY` via `formatDate()` in `lib/utils.ts` — applied to every read-only date across the app, never to native `<input type="date">` values |
| `/clients` | everyone | Tile grid — one tile per client, hours logged + revenue for a This Week/Month/Quarter/FY **or custom From/To** slicer, summary bar (Clients/Hours/Revenue/$-per-hr). Click a tile to open the Client drawer: Jobs, **Overdue/In progress/Completed/Recurring** task sections (Recurring is a cross-cutting lens — "what's set to recur against this client at all," a task can appear here and in one of the other three), Notes, Files, copy-task, save/apply template. **Clicking a task row drills into the same edit modal `/my-work` uses** (pre-filled; the Copy… button stops propagation) — required threading `staff`/`statuses`/`taskTypes`/a `WorkflowCustomer`-shaped client list down from `page.tsx` into `TileDrawer` |
| `/timesheets` | everyone | Utilisation by period (fixed buttons, **custom From/To**, or **Last week** — same Monday-Sunday math as "This week" shifted back 7 days), collapsible practice-wide "Time by client" list, and a **By employee** table: Billable / Admin·meetings / Leave / Downtime / Unlogged / **% of logged** / **% of capacity** (relabelled from the ambiguous "% log"/"% cap" — see §6.1), plus a **Total row** summing every column so it can be cross-checked against the KPI tiles above by eye. Each row expandable to that person's own client breakdown. Settings gains a **"Show Partners on Timesheets"** toggle (default on) — separate from Partners already not counting toward practice utilisation; this controls whether they show as a row at all |
| `/bas-status` | admin only, **now server-enforced** (self-gated, same pattern as `/settings/karbon-import` — see §6.5) | **New in v5.0.** BAS/IAS approval pipeline: three tiles (Pending / Ready for Approval / Waiting on Customer), bidirectional moves with a collapsible per-card history log, coloured by stage and by overdue, sortable per-column (due date or client name A-Z), searchable by client, click-through to the same task edit modal. See §6.5 |
| `/personal` | admin only | Business KPIs — see §5, mostly unchanged from v2.0 |
| `/team` | admin only | Ranked staff table — real Supabase/XPM data, the full 50/30/20 leaderboard formula. `/leaderboard` is retired, folded into this page — see §6.7 |
| `/tasks`, `/bas` | nobody (unlinked) | Old Karbon-only pages, deliberately not removed but not in nav either ("quarantined") |
| `/settings` | admin only, **now server-enforced on every sub-route** | Staff & Sync (Partner dropdown + "Save & resync", **Included staff** toggles — see §6.3, **Show Partners on Timesheets** toggle), Dashboard Users (create/list/**pause**/**remove**, with **Last login**), My Security (MFA), **Karbon Import** (moved here in v5.0, was previously its own top-level nav item — verify current shape in a new session, this move happened without full visibility into its details), **Notifications** (new in v5.2 as static notes, made interactive in v5.5, §6.9 — every automated email, a real template preview per notification, and a draft recipients checklist) |

Nav itself (`components/layout/TopNav.tsx`) computes `isAdmin` once in `app/(dashboard)/layout.tsx` and conditionally includes Business KPIs/Team/BAS Status/Settings — Dashboard/My Work/Clients/Timesheets are always shown.

---

## 4. API Routes & Data Sources

### 4.1 XPM (Xero Practice Manager) — `lib/xpm.ts`
OAuth 2.0, auto-refreshed. `XpmNotConfiguredError` thrown/caught throughout so pages degrade gracefully rather than crash. **Must be v3.1** (`XPM_BASE_URL=https://api.xero.com/practicemanager/3.1`) — v3.0 only returns XML.

Two undocumented-until-tested API quirks, both handled by paging across rolling ~360-day windows (`rollingWindowBounds`, shared helper):
- `job.api/list` requires `from`/`to` (yyyyMMdd), span < 1 year.
- `invoice.api/list` has the exact same constraint — this was missing entirely at one point and 400'd in production before being fixed.

**Rate limiting is the single most damaging failure mode in this integration, because it loses data silently rather than erroring.** Xero allows ~5 concurrent requests per tenant. Three separate places fanned out past that — 8 job-list windows in one `Promise.all`, one `time.api` call per staff member in another, plus invoice windows — and the surplus came back `429`. Since `fetchXpmTimesheetsForPartner` catches per staff member (correctly: one person's failure shouldn't sink the whole load), a throttled call became *"that person logged no hours"*. Joshua Manzano's 153 logged hours — the most in the practice — read as 0.0, and the practice total was ~35% short. Which staff lost the race was arbitrary, so the output looked plausible.

Now enforced structurally rather than per call site:
- **`xpmFetch` holds a global concurrency gate** (4 concurrent, module-level semaphore) in front of *every* XPM request. Throttling individual call sites doesn't work — the fan-outs sit at different levels and their totals still collide. New call sites are covered automatically.
- **`xpmFetch` retries 429/5xx** with backoff, honouring `Retry-After` **capped at 2s**. Uncapped it caused the opposite failure: Xero can request thousands of seconds on a daily-limit breach, and sleeping that long inside a request overruns the function timeout, which presents as the sync hanging forever.
- **`fetchAllInProgressXpmJobs` stops paging early**, after two consecutive empty windows instead of always issuing 8. It was reaching back to 2018 for a practice whose oldest open job is mid-2024 — mostly guaranteed-empty calls spending rate-limit budget and making the useful ones fail.
- The four heavy XPM routes declare `maxDuration`, since throttled requests can no longer overlap their way under the default timeout.

**Client roster has no date dependency at all** (`client.api/list`, no date params) — only jobs/invoices are windowed. A client is "ours" if `isArchived !== "Yes" && isDeleted !== "Yes" && accountManager?.name === <Partner name in Settings>`. **Account Manager is a validated dropdown in XPM but is only *required* at the job level, not the client level** — a client can exist with no Account Manager set at all, and it will be silently invisible to this app's sync (indistinguishable from a real exclusion). `GET /api/xpm/client-allocations` (admin-only, unlinked) is a standing audit tool for exactly this: lists every active XPM client with its Account Manager/Job Manager, sorted so unallocated ones surface first.

Real XPM Tax Returns / Activity Statement lodgment status (Draft/To Sign/Filed/etc., shown in XPM's own Tax > Returns screen) is **not exposed by any public XPM API** — confirmed via Xero's own Developer Ideas forum, where getting this is still an open feature request. Don't attempt to build against it; there's nothing to call.

| Endpoint | Fetches |
|---|---|
| `POST /api/xpm/sync-workflow` | Full-replace sync of staff/customers/jobs from XPM into Supabase (`lib/xpmSync.ts`) — admin-gated, triggered manually from Settings → Staff & Sync |
| `GET /api/xpm/timesheets` | Raw time entries for the configured Partner's staff |
| `GET /api/xpm/client-allocations` | Admin audit report, Partner-scoped and gap-first: your clients with no Job Manager, then clients with no Account Manager at all, then healthy ones, then other Partners'. `?partner=` overrides; Account Manager chips show client counts so a name that doesn't match XPM's spelling is obvious. Reads live from XPM deliberately — the gaps it exists to find are the rows that never reached `customers` |
| `GET /api/xpm/timesheet-gaps` | Admin report explaining why someone reads as zero hours. Separates the three causes that look identical on `/timesheets`: logged nothing / `time.api` call failed / logged time discarded because its job isn't in the Partner's job list. Reports raw entry count, hours counted, hours discarded, and which jobs the discarded time was on |
| `GET /api/xpm/diagnose` | Debug endpoint, raw API response samples |

### 4.2 Xero Accounting (revenue) — `lib/xeroAccounting.ts`
A completely separate Xero product/connection from Practice Manager — connects to YFD's own Xero Accounting organisation (real invoicing), not the Practice Manager tenant. One-time OAuth bootstrap: `/api/xero-accounting/authorize` (admin-gated) → `/api/xero-accounting/callback`.

- Scopes: `offline_access accounting.contacts.read accounting.invoices.read`. **`accounting.transactions.read` (the old bundle scope) does not exist in this app's granted scope catalog** — Xero replaced it with granular per-resource scopes; using the old one produces `invalid_scope`.
- **`where` + `summaryOnly=true` together on `/Invoices` returns a 400** ("filter unavailable with summaryOnly flag") once the `where` clause includes a Date range/Status condition — confirmed live. Full invoice bodies are fetched instead, paged at Xero's default 100/page (`fetchAllInvoicesInRange`).
- Revenue = `SubTotal` (ex-GST) on ACCREC invoices in AUTHORISED/PAID status, matched to XPM clients by **exact contact name** (no stored link between the two systems).
- **FY means the Australian financial year (1 Jul–30 Jun)** everywhere in this app except one place that was wrong: the `/personal` Sales tile's "YTD" used to mean calendar-year-to-date, which didn't match anything else and has been fixed/relabelled to "FY".

| Endpoint | Fetches |
|---|---|
| `GET/POST /api/xero-accounting/sales` | `/personal` "YFD — Sales" tile: Month + FY revenue, Month + FY billable hours (from XPM timesheets, practice-wide), and the derived $/hr for each |
| `GET /api/xero-accounting/diagnose` | Admin debug — supports `?tenantIds=a,b` to compare multiple candidate Xero orgs directly (org name + invoice count) when it's unclear which one is the real invoicing file |

`fetchRevenueByClientName`/`getRevenueByClientName` (15-min cached, stale-while-revalidate) feed `/clients`' per-tile and summary-bar revenue figures, prefetched server-side for all four period buttons at once — which is why that slicer feels instant. A **custom** range can't be prefetched, so `/clients` fetches it from `GET /api/xero-accounting/revenue-by-client?from=&to=` on demand, through the same cached loader. The response is keyed by its range and only read when the key matches the current selection, so a slow reply for a range the user has moved on from can't be mistaken for the current one.

### 4.3 Karbon — `lib/karbon.ts`
Bearer token. Legacy — `/tasks` and `/bas` (unlinked pages) are the only remaining consumers.

### 4.4 HubSpot — `lib/hubspot.ts`
Unchanged from v2.0 — `GET/POST /api/hubspot/deals`, feeds `/personal` Sales Pipeline.

### 4.5 Google Search Console + GA4 — `lib/google.ts`
Unchanged from v2.0 — hand-rolled JWT service-account auth, feeds `/personal` Web Metrics.

### 4.6 FocablyED / 4.7 SiteMargin
Unchanged from v2.0 — own Supabase projects, `lib/focably.ts`/`lib/sitemargin.ts`.

### 4.8 Resend — `lib/resend.ts`, `app/api/email/inbound/route.ts`
Two independent integration points, both now on the **same dedicated Resend account** for `dashboard.yourfinancedept.com.au` (a prior version of this used a second Resend account tied to SiteMargin for outbound only — since replaced, don't reintroduce that split without reason):

1. **Outbound, our own backend** (`lib/resend.ts`) — used for To-Do notification emails. Needs `RESEND_API_KEY` + `RESEND_FROM_EMAIL` (`noreply@dashboard.yourfinancedept.com.au`). **This is separate from Supabase's SMTP settings** (§7) — configuring one does nothing for the other. This same API key is also what's entered as Supabase Auth's SMTP password (§7), with the same sender address.
2. **Inbound webhook** (`/api/email/inbound`) — powers the "email-to-todo" feature. Needs `RESEND_INBOUND_API_KEY` — a separate env var from `RESEND_API_KEY` above for historical reasons (kept as two names in case outbound and inbound ever need to split across accounts again), but currently the **same account's key** as `RESEND_API_KEY`. Forward an email to `TODO_INBOUND_EMAIL` — `todo@dashboard.yourfinancedept.com.au`, a dedicated **subdomain**, not the bare domain, so Resend's inbound MX records don't override `yourfinancedept.com.au`'s real Microsoft 365 mail — and it creates a lightweight **To-Do item** (`todo_items` table — see §6) shown on `/dashboard`.
   - **Owner resolution**: if the shared address is in the email's **To** field, the owner is whoever sent it (self to-do). If it's only in **Cc** (someone Cc's the shared address while emailing a colleague directly), the owner is whoever's in **To** instead (delegated to-do) — lets Steve forward work to someone else without it landing on his own dashboard. Multiple To recipients that match staff each get their own item.
   - The webhook payload (`email.received` event) carries metadata (from/to/cc/subject) but **not the body** — the full text is fetched separately via `resend.emails.receiving.get(email_id)`.
   - **Signature verification uses `resend.webhooks.verify()`**, which needs the raw (unparsed) request body and the three `svix-id`/`svix-timestamp`/`svix-signature` headers passed as a plain `{id, timestamp, signature}` object — the SDK's `Headers` type here is its own interface, **not** the Fetch API `Headers` object; passing `request.headers` directly is a type error.
   - A to-do stays lightweight (client + due date) if the owner sets it as one-off; if they set a recurrence, it's promoted into a real Task instead (auto-picks the job like New Task's client-first flow does) since recurring work needs the full Task machinery.
   - **Renaming**: `todo_items.title` (migration 013) overrides the display name; null means never renamed and falls back to `subject`. Deliberately a separate column — `subject` is the forwarded email's actual Subject header and remains the record of where the item came from. Always read the name through `todoDisplayName()` in `lib/utils.ts`, including when converting to a Task (that path hardcoded `todo.subject` and would otherwise silently revert a rename). Search matches both, so a renamed item is still findable by its original subject.
   - **Editing is a distinct API intent from populating** (`{intent: "edit"}` → `updateTodoItemDetails`): it changes client/due date while preserving status, so editing a completed item doesn't silently reopen it. `populateTodoItem` forces status back to `todo`, which is right when triaging and wrong when editing. The Edit modal omits recurrence — converting an existing to-do into a Task from a button labelled "Edit" would be a surprising thing for that button to do.
   - **Original email body is viewable, not just the subject** (v5.5): the populate/edit modal has a "Show original email" toggle revealing `todo.body` in a scrollable box -- previously only the subject line was shown anywhere, so the actual forwarded content was invisible without going back to your inbox.
   - **Reassignment via an "Assign to" picker** (v5.5, migration 026's `assigned_by_staff_id`): both the populate and edit modals let you hand a to-do to a different staff member (unfiltered staff list, so a to-do's current owner is always a valid option even if since excluded from reporting). Reassigning does two things: emails the new owner ("To-do assigned to you"), and records who did the reassigning on `assigned_by_staff_id` -- **distinct from `created_by_email`/`created_by_name`**, which is the original forwarder and never changes, while `assigned_by_staff_id` reflects the most recent manual reassignment via this picker. Assigning to the item's current owner (i.e. not actually changing anything) is a no-op -- no email, no bookkeeping change.
   - **Resolution notifications, back to whoever assigned it**: marking a reassigned to-do done, or discarding it, emails `assigned_by_staff_id` (if set) that it's resolved one way or the other. A to-do nobody manually reassigned (a self to-do, or one resolved purely by the inbound email's To/Cc routing) has no `assigned_by_staff_id` and so triggers no notification -- there's no one to report back to. Reopening a done item (`done: false`) does **not** notify -- only the transition to done, or an outright discard, counts as "resolved."
   - Needs manual setup once deployed: Resend Inbound enabled (MX records) on the `dashboard.yourfinancedept.com.au` subdomain, a webhook registered pointing at `/api/email/inbound` for the `email.received` event, and `RESEND_WEBHOOK_SECRET` set from that.
   - `/api/email/inbound` is a public webhook (Resend can't authenticate as a logged-in user) verified via signature instead of a session — it must stay excluded from `proxy.ts`'s auth matcher alongside `api/auth`, or every delivery gets redirected to `/login` before the route ever runs (this shipped broken once already — see §9).

---

## 5. `/personal` Dashboard — Current Layout

Unchanged from v2.0 except the YFD Sales tile (§4.2): Sales Pipeline (3-col: FocablyED/SiteMargin HubSpot KPIs + YFD Xero Accounting tile with Month/FY revenue, hours, $/hr), Web Metrics (SiteMargin + FocablyED, 24h/week/month selector), User & Churn Metrics, manual Refresh button.

---

## 6. Workflow System — staff/customers/jobs/tasks

The Karbon-replacement data model, all in the `yfd-workflow` Supabase project, all accessed via `lib/workflow.ts` (the single data-access layer for this section) unless noted.

**Two separate role systems — do not conflate them:**
1. `dashboard_users.role`: `"admin" | "user"` — a login-level flag, gates nav and gives full bypass everywhere (task permissions, To-Do visibility, etc.).
2. `staff.role`: `"Partner" | "Manager" | "Staff"` — XPM-derived work hierarchy. **`customers.manager_id` is actually populated by "Staff"-role people's ids**, not "Manager" — confirmed directly against the practice (e.g. Andre/Joel/Joshua all carry role "Staff" but manage clients directly); the schema's "Manager" tier is effectively vestigial. A Staff-role person's own board = `getClientsForManager(staff.id)`.

**Client allocations**: a client carries **both** of its XPM allocations on its own row — `customers.partner_id` (XPM `accountManager`) and `customers.manager_id` (XPM `jobManager`). `/clients` reads the Manager from `customers.manager_id`, *not* by aggregating its jobs' managers: doing that showed "Multiple" for any client whose work is legitimately split across service lines (a bookkeeper on the BAS jobs, an advisor on the CFO job), and let stale legacy jobs keep listing managers who no longer look after the client.

**Tasks/workflow belong to the CLIENT, not the job (migration 017).** Confirmed directly with the practice: time is captured against jobs in XPM, and jobs are billed to clients — that's the *only* place jobs are used; workflow and tasks are recorded against clients. `tasks.job_id` used to be `NOT NULL`, forcing every task through a job purely to reach its client — `hydrateTask` did `job → job.customer_id → customer` just to find out which client a task belonged to, and the job carried no other meaning for a task. That's the same job-vs-client confusion already fixed once on `customers.manager_id` above. `tasks.customer_id` is now the direct, only link; `job_id` is gone from the table entirely. Jobs still exist for XPM/billing reference (the Clients drawer's Jobs section, `getJobsForCustomer`) — a Task just never references one.

**Tables**: `staff`, `customers`, `jobs`, `tasks`, `statuses`, `task_types`, `customer_notes`, `customer_files`, `task_templates` + `task_template_items`, `todo_items` (§4.8). Only staff/customers/jobs are XPM-synced (full-replace, `lib/xpmSync.ts`); everything else is native to this app.

**Task permissions** (`getClientsInScopeForStaff`, `canModifyTask` in `lib/workflow.ts`):
- Non-admin create: only on clients in scope (their own managed clients for Staff/Manager, whole roll-up for Partner).
- Non-admin edit/delete/reassign: only tasks already on their own board (`getWorkBoardForStaff`); reassigning to a different client re-checks scope.
- Admin: unrestricted everywhere.

**New Task creation is a flat client picker** — one dropdown, sorted by name. This used to be a client-then-job picker (only showing the job sub-picker when a client had more than one), which existed purely because a task had to attach to a job at all; with tasks client-scoped there is nothing left to disambiguate.

**Notes** (`customer_notes`) support an optional `title` and a `pinned` boolean (pinned sort first, then newest-first).

**Copy task / templates**: a task can be copied onto another client (fresh due date, unassigned, default open status). A client's current tasks can be saved as a named, reusable template (title/type/recurrence only — not dates/assignee/status) and bulk-applied to any client.

**To-Do items** (`todo_items`, §4.8): distinct from Tasks — no status/type, just owner/client/due-date/title, created from forwarded emails. `status`: `pending_triage` (needs client+due date) → `todo`/`done` (populated one-off) or `converted` (became a real Task). Converting a recurring to-do used to have to resolve a destination *job* first — and would refuse to convert at all if the client had more than one — since tasks are client-scoped that whole failure mode is gone.

**`tasks.type_id` was `NOT NULL` on the live table**, contradicting both migration 004 (no `NOT NULL` specified) and the app, which has always treated Category as optional (`NewTaskModal`'s "None" option, `createTask`'s `type_id: input.typeId ?? null`). Found while testing migration 017: an insert with no category failed on this constraint. Since `tasks` had been empty the whole time this was live, "create a task with no category" had likely never actually succeeded end to end. Fixed by dropping the constraint (`type_id` is genuinely optional now, matching the code that was always written as if it were).

**Note**: the `tasks` table is currently **empty**. Everything task-related — `/my-work`, To-Do→Task conversion, templates, copy-task — is built but carrying no data yet. Verified directly against Supabase rather than relying on a clean build: inserted a task with only `customer_id` (no category), reproduced `hydrateTask`'s exact join, reproduced `getClientSummaries`' tally, reproduced a Manager-scoped board query, reproduced `copyTaskToClient`'s insert shape onto a second client — all correct, then deleted the test rows.

---

## 6.1 Timesheet & utilisation definitions

Getting these wrong produced three separate rounds of "the dashboard is broken" when it was mostly measuring something other than what was assumed. All of it lives in `lib/workOverview.ts`.

**Utilisation is everything except idle, against a 7.6hr day** (38hr/5). The internal client's time is not one lump: alongside `YFD - Idle` it carries `YFD - General Admin`, `YFD - Team Meeting - Paid` and leave — all paid time nobody can be marked down for. Bucketing everything internal-and-not-leave as idle wrote off 54 of 71 internal hours in Jul–Aug 2026 and understated the practice by 12 points. Idle is now identified **on its own** (`isIdleTask`, task name containing "idle") rather than by elimination, so a renamed variant can't quietly start counting as productive; everything else internal lands in `internalOtherHours` and counts.

**Capacity is counted to today, never to the end of the period.** Logged hours are to-date, so measuring them against a whole period's capacity compares to-date effort with a not-yet-elapsed denominator — on 27 Jul the FY tile divided ~4 weeks of work by a full year (261 weekdays × 7.6 × 4 staff = 7934.4 std hrs) and reported 2% instead of 34%.

**Three percentages are shown side by side, on purpose.** They have different denominators and will never agree:
| Tile | Denominator | Answers |
|---|---|---|
| Capacity used | available capacity to date | is the team's time accounted for (falls on under-logging or spare capacity) |
| Billable share (logged) | time actually logged | **this is the figure XPM's own Staff Time Summary Report calls %.** Blind to hours nobody entered, so it flatters anyone who logs little but logs it all to clients |
| Billable utilisation | capacity − leave | billable against what was *available*, so unlogged time counts as non-billable. The one to performance-manage on |

For 6 Jul – 2 Aug 2026 those read **77%, 81% and 65%** off identical data. Comparing the wrong one against XPM's report wastes an afternoon.

**All three are derived inside `computeWagesUtilisation`, never at the call site.** They used to be re-summed in `TimesheetsPageClient`, where the tile and the per-employee row each built their own denominator. When `internalOtherHours` was added as a bucket the tile's line wasn't updated, so it divided by `client + leave + idle` = 315.1 and reported **95%** where the same data gave 81% — with the employee rows beside it reading 99/72/75 on the correct basis. One definition, one place.

**Unlogged hours are a first-class figure, not a gap.** `loggedHours` is all four buckets; `unloggedHours` is `standardHours − loggedHours`, **signed** — positive means time never entered, negative means someone logged past their standard week (clamping it would hide genuine overtime). For 6 Jul – 2 Aug that was 456.0 capacity against 369.0 logged: **87.0 hrs that appeared in no tile, no column, and neither percentage.** Joel showed 72% off 114.0 logged hours against a 152.0hr standard month — a quarter of his time was outside the calculation entirely.

**Leave is netted out of the `Billable utilisation` denominator, not counted as non-billable** — confirmed directly. Approved leave is not available capacity, so charging it against someone's billable percentage would mark them down for taking it: a fortnight off would read as a fortnight of nothing billed.

**Partners are excluded from practice-wide figures** (`staff.role !== "Partner"`, decided in `timesheets/page.tsx`) — both their hours and their capacity, so time they do log can't inflate it either. A Partner carries no delivery workload; one in a team of four dragged the practice percentage down by a quarter. They still appear in the By employee table. This is separate from, and takes precedence over, the `staff.included` toggle in §6.3.

**Custom date ranges**: `DateRange`/`PeriodSelection` — the compute functions take either a period key or an explicit range, so existing callers are unaffected. Bounds are inclusive; a range extending past today still counts capacity only to today; reversed dates are swapped; a half-filled range falls back rather than measuring an open-ended window; a range with no weekdays yields 0% not `NaN`.

**`XpmTimesheet.billable` is never read.** "Billable" throughout means *client-coded* (not against the internal client). The two coincide in current data, so figures reconcile with XPM — but they are different fields and could diverge.

---

## 6.2 Settings storage

`app_settings` (migration 015, single row, `id = 1`) is the **source of truth**; Redis is a cache in front of it with a 5-minute TTL and write-through on update.

This was previously Redis-only with no TTL and nothing behind it. That holds until the cache doesn't: an eviction, a flush or swapping the Upstash instance silently blanked `partnerName` — and since that value scopes which clients, jobs and staff the entire app can see, losing it empties the practice while presenting as "Set a Partner name in Settings", indistinguishable from a genuine first run.

`updateSettings` reads straight from Postgres before merging, bypassing both the request memo and the cache, so a read-modify-write can't drop a concurrent change to the other field. A database read error is **thrown, not defaulted** — returning an empty Partner would look exactly like "not configured yet".

---

## 6.3 Included staff & the email join

Settings → **Included staff** is the switch for who the dashboard reports on. It went through two wrong shapes before this one, both worth knowing about.

**It used to be sourced from Karbon.** The roster came from Karbon's user list and had to be email-joined to XPM to mean anything, which is why each row carried a "Linked / Not linked to XPM" badge. It dragged in entries that were never people here (`Karbon Support`, `onboarding@karbonhq.com`) and needed its own *Refresh staff roster* button beside the real resync — two buttons whose labels both read as "sync from XPM". Karbon roster, button, `lib/staffLink.ts` and `/api/xpm/staff` are all removed.

**The toggles used to do nothing.** They wrote `settings.excludedStaffIds`, which is read by the quarantined Karbon pages (`/tasks`, `/bas`, `/team`, `/leaderboard`) and by nothing else — so a control captioned "excluded staff are hidden everywhere" had no effect on Timesheets, Clients or My Work. They now write **`staff.included`**.

**The list is `dashboard_users`, joined to `staff` on `lower(email)`.** Logins are the thing an admin actually manages, so that's what the rows are; the XPM staff record matched by email is what the toggle writes to, because that's what carries the hours. Both sides of a failed join are surfaced rather than left silent:

| Case | Shown as |
|---|---|
| Login matches an XPM staff row | Normal row with a toggle |
| Login with no XPM match (e.g. `kim@focablyED.com.au`) | Row with "No XPM staff with this email" instead of a toggle — nothing to include or exclude |
| XPM staff with no login | Warning listing them: they stay included in every figure and there is no row to switch them off from |

Case matters here only in that it must *not*: the login and the XPM record are created by different people at different times, so both sides are lowercased for the join.

**What excluding actually does**, and where it deliberately stops:
- `/timesheets` — drops the person's hours **and** their 38hr capacity, so the practice percentages read as if they were never on the team. That's the point for someone departed or non-delivery who still exists in XPM.
- `/clients` — drops them from the staff slicer and the hours totals together, so the two agree.
- `/my-work` — drops them from the admin staff switcher, but **not** from the "+ New Task" assignee picker. Excluded from reporting doesn't mean unassignable.

`staff.included` has existed since migration 003 but was dead until now, because the sync wrote `included: true` on every upsert — any toggle would have been flipped back on the next resync. It's out of the upsert payload; new rows still default true via the column default.

---

## 6.4 Monday Report (weekly email) — `lib/mondayReport.ts`, `lib/emailTemplates/mondayReport.ts`

Every `staff.included` staff member gets a personal weekly email (**"Workflow Update"**); every included Partner additionally gets a combined firm-wide one (**"Overdue Summary"**). **These two now fire from two separate routes at two separate times** (split in v5.2 per the practice's requested schedule — see Settings → Notifications, and §6.8/§6.10 for the full picture including the timesheet reminders and daily digest): the Partner's Overdue Summary a morning ahead of everyone else's Workflow Update, not at the same moment. **Retimed in v5.4** from Sunday 20:00 AEST to **Sunday 12:00pm (midday) AEST** — the practice's actual requested time; "a night ahead" was the original (wrong) interpretation. Both authenticated via `CRON_SECRET` (the header Vercel Cron sends automatically once that env var is set).

**Still not actually delivering, as of a live production check on 4 Sep 2026** — two independent bugs in sequence, not yet both fixed:
1. The first full week live, `proxy.ts`'s matcher didn't exclude `/api/reports/*`, so NextAuth's middleware 307-redirected every cron request to `/login` before the route's own `CRON_SECRET` check ever ran. Fixed by adding `api/reports` to the matcher exclusion list (§9 Gotchas).
2. **That fix deployed, and every `/api/reports/*` cron now fires exactly on schedule — confirmed directly against Vercel's production runtime logs — but every single one comes back `401` from the route's own `authorize()` check**, e.g. `10:00:17 GET /api/reports/overdue-summary 401`. That check fails closed whenever `process.env.CRON_SECRET` is falsy, so `CRON_SECRET` is not actually correctly set for the **Production** environment in Vercel, despite an earlier assumption that it was — that assumption was based on the BAS approval emails sending successfully (§6.5), which are triggered by a button click and never check `CRON_SECRET` at all, so they proved nothing about this. **Action needed**: verify `CRON_SECRET` (and `RESEND_API_KEY`/`RESEND_FROM_EMAIL`) actually exist under Vercel → Project Settings → Environment Variables → Production specifically, not just Preview/Development. No redeploy should be needed once fixed — these are read at request time.

- **`GET /api/reports/overdue-summary`** — fires **Sunday 12:00pm AEST** (`0 2 * * 0` — AEST is UTC+10, no DST assumed since this practice is QLD-based). Sends `buildCombinedReportData`/`renderCombinedReportEmail` to every included Partner.
- **`GET /api/reports/monday-report`** — fires **Monday 07:00 AEST** (`0 21 * * 0`). Sends `buildStaffReportData`/`renderStaffReportEmail` to every included staff member.
- **Uses due date, not start date, for "overdue"** — a deliberate, permanent difference from `/my-work`'s own Overdue filter (start-date-based). This report is deadline-focused (BAS/Payroll have hard ATO dates); `/my-work` is operational (when did work actually start). Don't try to reconcile the two into one definition.
- **Per-staff report (Workflow Update)**: a stand-out **"Prior week timesheet"** tile leads the top row (logged/standard hours for the week that just finished, green if a full week, amber if short, "—" if unavailable — no XPM link, XPM not configured, or the fetch failed; `fetchPriorWeekTimesheet`/`PriorWeekTimesheet` in `lib/mondayReport.ts`), then Overdue / Due this week / Due later / **Dashboard To-Dos** tiles, plus BAS/IAS-due and Payroll-due deadline tiles, a due-this-week task list, "Overdue, by client" grouped and sorted by count descending, and a **Dashboard To-Dos** list (added v5.4 — see below). **The task lists are deliberately uncapped** — every overdue task for every client, no "+N more" truncation. The size of the list is meant to be seen ("nobody should have this many items overdue" — Steve's own words), not hidden. One real consequence: a large backlog (one real case, 360 overdue tasks/26 clients) renders to ~250KB of HTML, over Gmail's ~102KB clip threshold — Gmail shows a "view entire message" link partway through; other clients don't clip at that size. Accepted trade-off, not a bug to fix.
- **Dashboard To-Dos, v5.4**: `StaffReportData.todoItems` (`TodoLine[]`, from `lib/todos.ts`'s new `listOutstandingTodoLines`) — outstanding email-forwarded To-Do items (§4.8) owned by this staff member, `pending_triage` or `todo` only (never `done`/`converted`, since neither needs more action). These live entirely outside the Task system, so without this they'd never appear anywhere but `/dashboard` itself. Same addition made to the Daily Digest (§6.10).
- **Every included Partner is CC'd on every individual's Workflow Update** (`app/api/reports/monday-report/route.ts`, via `getCombinedReportRecipients`) — so whoever's watching the practice sees each person's own report land, not just the separate firm-wide Overdue Summary. A Partner is excluded from the CC line on their own report.
- **Combined/Partner report (Overdue Summary)**: firm-wide totals, a **"Top overdue clients"** section (top 10 firm-wide by count, each with the single staff member holding the most of that client's overdue work), a per-staff mini-summary table, and an XPM-sourced timesheet summary (prior calendar week + FY-to-date logged hours per staff, via `computeWagesUtilisation`). Firm-wide totals are deduplicated across all tasks including unassigned ones, so they can be slightly higher than the sum of the per-staff mini-summary rows — intentional, not a bug.
- **Email HTML is table-based with inline styles only** — no CSS grid/flexbox/`@font-face`, since Outlook and many mobile clients strip anything fancier. This is a different, simpler visual language than the rest of the app (which is free to use flexbox etc.) — don't try to share components between the two. Shared with the timesheet reminder emails via `lib/emailTemplates/shared.ts` — see §6.8.
- `getAllTasks()` (`lib/workflow.ts`) — every task in the system, hydrated, unscoped by owner — feeds the combined report's firm-wide aggregation. Added specifically for this; also reused by `/bas-status` and `/team` (§6.7).

## 6.5 BAS Status pipeline — `app/(dashboard)/bas-status/`, migrations 022-023

A three-stage approval workflow for BAS/IAS-typed tasks specifically, layered on top of the existing task system rather than replacing any of it.

**Stages** (`tasks.bas_stage`, nullable text, `NULL`/`'pending'` both mean the same starting state — see migration 023's comment for why `NULL` isn't backfilled): `pending` (default) → `ready_for_approval` → `waiting_on_customer`. Moves are **bidirectional**, one stage at a time (no skipping), via `setBasStage()` in `lib/workflow.ts`.

- **Reassignment is a side effect of the stage, not a separate action**: landing on `ready_for_approval` temporarily reassigns the task to Steve (`tasks.temp_assignee_id` — the *same* mechanism `/my-work`'s existing "Owner" vs "Assigned to" split already uses, not a new concept); landing on `pending` or `waiting_on_customer` reverts to the original owner (clears `temp_assignee_id`). This applies whichever direction the move came from.
- **Email fires only on arrival at `ready_for_approval`**, in either direction (moving back to it from `waiting_on_customer` re-notifies same as the first arrival) — never on moves to the other two stages. Body: that task plus a live-queried snapshot of every other task currently sitting in `ready_for_approval` at that moment (not a stored/batched digest). Same `isResendConfigured()` gating and degrade-gracefully behaviour as the Monday Report (§6.4) — not sending real mail yet either, pending the same Resend setup.
- **`bas_stage_history`** (migration 023): one row per transition — `from_stage` (null for a task's first-ever recorded move), `to_stage`, `changed_by_staff_id` (resolved from the acting session's linked staff row via the same `getStaffByEmail` lookup the PATCH route already used for permission checks — no new auth plumbing; null for an admin login with no linked staff row), `changed_at`. Shown per card as a collapsible "History (n)" toggle, not always-visible — the cards are intentionally compact (see below).
- **Board UI**: three tiles/columns, each with its own accent colour/header tint (Pending amber, Ready for Approval blue, Waiting on Customer purple) so they read as visually distinct groups without reading the header text — separate from, and doesn't compete with, the per-card red/green overdue colour or the per-card client-name colour (blue/dark-orange/green by stage, a third, independent colour signal). Cards are narrow and compact: due date sits directly under the title (above the assignee), Back/Forward buttons and the History toggle cluster top-right. Each column has independent "Due"/"A-Z" sort toggles. A client-name search box sits next to the employee filter. **Clicking a card drills into the same task edit modal `/my-work` and `/clients` use** — the Back/Forward/History controls stop propagation so they still work independently.
- **Return period label**: shown top-right of each card as e.g. "JUN26 BAS" — this is the month **immediately before** the task's start date, not the start date's own month (a task starting 1-Jul-2026 covers the June period, computed and labelled accordingly). Get this backwards and every card is off by one period.
- **`BAS_TASK_TYPE_ID`** is exported from `lib/workOverview.ts` for exactly this page (and reused by the in-progress `/team`+`/leaderboard` rebuild, §0, for its BAS-on-time scoring).

## 6.6 Task completion audit — migration 024

`tasks.completed_at` existed in the schema since early on but **was never actually written by any code path** until v5.0 (confirmed directly: 0 of 806 live rows had it set before this). `updateTask()` (`lib/workflow.ts`) now stamps `completed_at = now()` and the new `completed_by_staff_id` whenever a status-changing PATCH lands the task on an `is_complete` status, and **clears both** if the task is later reopened — this is a live "current completion state" note, not a historical multi-entry log (contrast with `bas_stage_history` above, which *is* a full log — different asks, deliberately different shapes). The acting staff id comes from the PATCH route's existing session→`getStaffByEmail` lookup, same pattern as `bas_stage_history`'s `changed_by_staff_id`. Surfaced in the task edit modal as a small "Completed by X on Y" note, not an editable field.

**This is why the `/team` rebuild (§6.7) can finally compute "BAS on-time" as `completed_at <= due_date`** — it previously had to approximate on-time as "not currently overdue," which isn't the same thing (a late-but-eventually-completed task and a still-open overdue task both would have read as on-time or not depending only on the moment you asked, never on when it actually finished).

---

## 6.7 `/team` — the real leaderboard (retired `/leaderboard`)

The `/team`+`/leaderboard` merge that v5.0's "Pick up here" note left mid-flight (three prior attempts vanished silently) is done. `/leaderboard`, `lib/dashboardData.ts`, and the seven Karbon/mock-only dashboard components it alone imported (`KpiStrip`, `TopPerformers`, `BillableChart`, `WeeklyTrendChart`, `OverdueTasks`, `BasSnapshot`, `RevenueSnapshot`) are deleted outright — confirmed via a repo-wide grep that nothing else referenced them before removing them.

- **`lib/leaderboard.ts`** now implements the real formula: **50% billable-hours-against-capacity, 30% task completion, 20% BAS on-time** — reachable in full now that both inputs exist (`computeWagesUtilisation`'s `billableCapacityPct`, §6.1; `tasks.completed_at`, §6.6), where the old formula could only manage a 60/40 partial score from Karbon.
  - Task/BAS stats come from `getAllTasks()` (already built for the Monday Report, §6.4, and reused as CONTEXT.md itself anticipated), grouped by `assigneeId` — a task's **permanent** owner, not `tempAssigneeId`, so a BAS task briefly parked on Steve via the approval pipeline (§6.5) doesn't count toward his score.
  - **BAS on-time is `completed_at <= due_date`**, judged only over BAS/IAS tasks that are actually complete (open tasks aren't yet either on-time or late — that's what Overdue already covers). A person with zero completed BAS work reads as no data for that component, not a 0%.
  - **Billable % is `billableCapacityPct`** (client hours against capacity net of leave — "the one to performance-manage on", §6.1), not `billableSharePct` (which flatters under-loggers) — computed over the current calendar month via `getXpmTimesheets(settings.partnerName)` + `computeWagesUtilisation(..., "month", today)`, keyed by `xpmStaffId`.
  - **Missing-component reweighting, generalised**: any of the three components with no data for a given person (no XPM link, zero tasks, zero completed BAS work) drops out and the remaining weights renormalise — the same shape the old 60/40 fallback used, now applied per-component per-person instead of as one global all-or-nothing switch on billable data.
- **`/team`** is the only surviving route — a `PageHeader` explaining the formula plus the ranked table `/leaderboard` used to render (Rank/Staff/Tasks done/Overdue/BAS on-time/Billable %/Score), now fed by `listStaff()` + `getAllTasks()` + XPM timesheets instead of `dashboardData.ts`'s Karbon/mock loader. Ranked staff are `included` (§6.3) and not Partners, consistent with Partners being excluded from delivery-workload figures elsewhere (§6.1).
- **Nav**: the separate "Leaderboard" item is removed from `TopNav.tsx`'s admin-only list; "Team" remains.
- Verified with `tsc --noEmit`, `eslint`, and `next build` all clean (three pre-existing lint errors noted in §10/Gotchas are unrelated and unchanged) — not yet checked against real Karbon-free production data since XPM/Supabase aren't reachable from this session's network egress.

---

## 6.8 Timesheet submission reminders — `lib/timesheetReminders.ts`, `lib/emailTemplates/timesheetReminders.ts`

Three cron entry points (`vercel.json`), same `CRON_SECRET`-header auth and `isResendConfigured()` degrade-gracefully pattern as the Monday Report (§6.4) — Resend/`CRON_SECRET` are now configured (see §6.4), so these should also actually send once deployed. As with the Monday Report, "today"/"this week" are computed against Brisbane's wall clock (`aestNow`/`aestTodayIso`, reused directly from `lib/mondayReport.ts` rather than redefined) since the cron function itself runs in UTC. **Settings → Notifications** is the durable, human-facing record of the full six-email weekly schedule these two sections (§6.4 + §6.8) implement — check there first for "what fires when," this section is the implementation detail behind it.

- **`GET /api/reports/timesheet-reminder`** — **Timesheet Reminder #1**, fires **Monday 08:00 AEST** (`0 22 * * 0`). Sends every `included` staff member with an email (same recipient list as the Monday Report's individual reports, `getIndividualReportRecipients`) a plain "please submit your timesheet for last week" nudge — no hours data, just the ask, regardless of status.
- **`GET /api/reports/timesheet-reminder-2`** — **Timesheet Reminder #2**, fires **Monday 10:00 AEST** (`0 0 * * 1`). For the calendar week that just finished (Monday–Sunday, computed the same way the Monday Report's `buildTimesheetSummaries` finds its "prior week"), compares each XPM-linked staff member's logged hours against `standardHours` (38 for one person, one full week — §6.1's `STANDARD_HOURS_PER_DAY`) and sends a nudge (`renderFollowUpNudgeEmail`) **only to whoever's still short** — hours logged / standard / still short. Someone already at a full week by 10am doesn't get one.
- **`GET /api/reports/timesheet-followup`** — fires **Monday 12:00 AEST** (`0 2 * * 1`) and sends two distinct emails from the one trigger, reusing the same `buildFollowUpData()` week-status computation as Reminder #2 (a separate XPM timesheet fetch per route — an accepted duplicate cost of three independent cron triggers over the same underlying data):
  - **Timesheet Overview, to whoever's still short** (`buildPersonalShortfallData`/`renderPersonalShortfallEmail`) — Reminder #2 only tells someone about *this* week, so a gap from six weeks ago that never got backfilled would otherwise go unmentioned forever. This instead walks every completed week since the start of the current FY (`completedWeeksSince`) and lists every one still short (date range / logged / standard / short), plus a running total, plus that person's own FY-to-date **billable %** (`billableCapacityPct`) and **logged %** (`pct` — how much of their capacity is accounted for at all) so the reminder carries their own YTD context, not just the backlog. A person can receive both this and Reminder #2 in the same morning — they answer different questions ("am I short this week" vs. "what's my open backlog").
  - **Timesheet Summary, to every included Partner** (same recipients as the Monday Report's combined report, `getCombinedReportRecipients`) — sent regardless of whether anyone's short, so "everyone's logged a full week" is visible too, not just problems.
    - A **"Firm YTD billable %"** tile leads the top tiles row — the single firm-wide `billableCapacityPct` (§6.1's "one to performance-manage on" figure, the same one `lib/leaderboard.ts` weighs at 50% — §6.7) computed across every included **non-Partner** staff member at once (not an average of individual %s), colour-coded red/amber/green on the same thresholds as the Timesheets page's own indicator. **Was originally a per-employee "YTD billable overview" table** — dropped in favour of this one stand-out number once it was noticed the full per-employee breakdown already lives on `/timesheets` ("This FY") and would just be re-rendering that page; the email now points there in a one-line footer instead (`billableTone` in `lib/emailTemplates/timesheetReminders.ts`, `computeFirmFytdBillable` in `lib/timesheetReminders.ts`).
    - **"Last week — still incomplete"** table: the same set of people who got Reminder #2, with hours logged/standard/short.
- **`lib/emailTemplates/shared.ts`** (new) — the masthead/tile-row/section-card/`htmlShell` primitives were extracted out of `lib/emailTemplates/mondayReport.ts` into their own module once this feature needed the identical building blocks, so the two email families can't visually drift apart. `mondayReport.ts` now imports from here instead of defining its own copies; its Monday-Report-specific content (task lists, overdue-by-client, firm totals) is unchanged.
- Verified with `tsc --noEmit`, `eslint`, and `next build` all clean. Not yet checked against real XPM/Resend data — built as a draft for review, not merged to `main` yet.

## 6.10 Daily Digest — `lib/dailyDigest.ts`, `lib/emailTemplates/dailyDigest.ts`

A lighter, every-other-morning version of the Workflow Update (§6.4): just **overdue** and **due today**, per included staff member, via `GET /api/reports/daily-digest`. Same `CRON_SECRET`/`isResendConfigured()` pattern as everything else in §6.4/§6.8.

- **Fires Tue–Sun 7:00am AEST only** — `vercel.json`'s cron is `0 21 * * 1-6` (UTC Mon-Sat 21:00), which deliberately **excludes** the UTC-Sunday/AEST-Monday slot. Monday morning already gets the fuller Workflow Update, which covers overdue and due-today as part of its weekly report — a second email at the same moment would be a pure duplicate. The exclusion lives in the cron schedule itself, not a runtime day-of-week check, so there's nothing to misfire.
- **"Overdue"** is `dueDate < today`, **"due today"** is `dueDate === today`, both restricted to non-complete tasks off the staff member's own board (`getTasksForStaff` — owned + temporarily reassigned, same set `/my-work` shows). Deliberately uncapped, same convention as the Workflow Update's "Overdue, by client" section.
- Recipients are the same list as the Workflow Update's individual send (`getIndividualReportRecipients`, reused directly rather than redefined) — every `included` staff member with an email.
- No Partner CC on this one (unlike the Workflow Update, §6.4) — it's a lightweight daily nudge, not a report anyone else needs visibility into.
- **Dashboard To-Dos, v5.4**: same addition as the Workflow Update (§6.4) — a third tile plus a list section, via the same `listOutstandingTodoLines` helper (`DailyDigestData.todoItems`).

## 6.9 Settings → Notifications — `app/(dashboard)/settings/notifications/`, `lib/notificationRegistry.ts`

**Supersedes the old static "Email Schedule" page** (v5.6) — same schedule information, now interactive. `lib/notificationRegistry.ts`'s `NOTIFICATION_DEFINITIONS` is the single source of truth for both this page's listing and the preview route below, so the two can't drift apart on what exists. Lists all seven automated emails from §6.4/§6.8/§6.10 (category "staff"/"partner") plus the new draft client-facing one (§6.11, category "client") — audience/schedule/route/status per entry.

- **"View template"** opens `GET /api/admin/notifications/[key]/preview` (admin-gated) in a new tab — genuinely renders that notification's real template against **live current data** via each definition's `buildPreview()`, which just calls the same `build*`/`render*` functions the actual cron routes use. Deliberately not fabricated sample data: more useful to an admin ("what does this actually look like right now"), and can't drift out of sync with interface changes the way a parallel set of hand-written samples would. Staff-scoped previews use the first included staff member found (no "preview as" picker yet); the two "still short" ones (Timesheet Reminder #2, Timesheet Overview) throw a friendly "nothing to preview right now" message when nobody currently qualifies, shown inline rather than a raw error.
- **Recipients checklist is UI-only, not persisted** — there is no per-notification recipient-override storage in the data model; every staff-facing email still goes to the same `getIndividualReportRecipients()` pool and every Partner-facing one to `getCombinedReportRecipients()`, exactly as before. The checklist reflects that real pool (all checked by default) and toggling/saving is local `useState` only, with an explicit on-screen note and a "Save" button that shows "not saved" rather than silently pretending to persist. Built this way deliberately, to let the interaction be reviewed before committing to a schema for real overrides.
- Six concurrent cron jobs (§6.4/§6.8/§6.10) need to fit this project's Vercel plan limits (confirmed Pro, so this shouldn't bind). **As of 4 Sep 2026, none of them are actually delivering** — see §6.4's note on the `CRON_SECRET`-in-Production gap.

---
## 6.11 Client-facing notifications — draft, not built (v5.6)

Everything in §6.4/§6.8/§6.10/§6.9 emails the practice's own team (staff or Partners). This is the start of a second, genuinely different category: notifications sent to the **client themselves**. First one requested: **BAS Workflow**.

**What exists so far (all draft, nothing sends):**
- `lib/emailTemplates/basWorkflowClient.ts` — a template (`renderBasWorkflowClientEmail`), so "View template" on Settings → Notifications has something real to render. Sample data only (`{ clientName: "Acme Pty Ltd", ... }` in `lib/notificationRegistry.ts`) — see below for why it can't yet use real data.
- A **"Client notification"** checkbox on the task edit modal (`NewTaskModal.tsx`), shown only for BAS/IAS-typed tasks (`typeId === BAS_TASK_TYPE_ID`) — matches the "start with BAS Workflow" scope. When checked, a "fire on" picker: the task's own start date, a specific date, or daily/weekly/monthly/quarterly. **Local component state only** — not read by `handleSubmit`, nothing is persisted. Exists purely so the interaction could be reviewed before committing to a schema.
- Settings → Notifications lists it under a separate "Client Notifications" section (§6.9), badged "Draft".

**What's genuinely missing before any of this could fire for real** — flagged rather than guessed at:
1. **No client contact email anywhere in the data model.** `customers` only carries `partner_id`/`manager_id` (both *internal* staff allocations, §6) — there is no field for a client's own email address to send to. Needs a real decision: a new column on `customers`, a separate `customer_contacts` table (if a client can have more than one recipient), or something else — not decided yet.
2. **No schedule engine for the per-task trigger.** "On the task's start date" is a one-time computation off an existing column; "a specific date" needs a new column to hold it; "daily/weekly/monthly/quarterly" needs something to actually re-fire on a cadence *per task* — nothing like this exists (every cron in §6.4/§6.8/§6.10 is a single fixed practice-wide schedule, not one derived per-row from task data).
3. **No `tasks` columns for any of this** — `notification_enabled`, a trigger-type column, a custom-date column. Migration not yet written; holding off until (1) and (2) are resolved, since a half-designed schema here is worse than none.
4. **No recipient/consent model.** Emailing a client automatically raises questions this app has never had to answer for internal notifications — who at the client should get it, do they need to opt in, what if the BAS task's client has no contact on file yet.

Picking this back up: resolve (1)-(2) as real decisions (not code) first, then a migration, then wire `NewTaskModal`'s already-drafted UI to real fields, then a cron (or per-task scheduling mechanism) that actually sends `renderBasWorkflowClientEmail` with real task/client data instead of the sample in `lib/notificationRegistry.ts`.

---
## 6.12 AI agent users — migration 034, `components/dashboard/AiBadge.tsx`

Phase 1 of the agent build (Claude Doc "YFD Portal agent users: Sarah Connor build scope"). An AI agent is a **`staff` row with `is_agent = true`**, so tasks can be assigned to it exactly like a person; agent settings (prompt, model, allowed tools, kill switch, limits) live in `agents`, one row per agent. Sarah Connor is seeded **disabled** — nothing dispatches work to an agent yet (that's Phase 3).

**The flag is the one switch everything else keys off:**
- **XPM sync never touches agents** (`lib/xpmSync.ts`). The stale-staff prune deletes every row with no `xpm_staff_id` and unassigns its tasks; agents are filtered out of that query, and a check constraint (`staff_agent_has_no_xpm_id`) stops an agent ever carrying an XPM id.
- **Agents are never `included`** — enforced centrally in `mapStaff()` (`included && !is_agent`) rather than at each call site, so timesheets, utilisation, `/team`, `/clients`, Revenue by Client, SkyNet snapshots and every staff/Partner email drop them automatically. `setStaffIncluded` refuses agents.
- **Explicit exclusions where `included` isn't the filter**: Settings' Included staff roster and its "XPM staff with no login" warning, the Notifications recipients list, and the BAS Waiting-on-Customer email to the assignee.
- **Main skill** (migration 036): `agents.main_skill`, a short label (Sarah = "Xero") shown after the name in the assignee dropdowns only (New Task, To-Do Assign to): "Sarah Connor (AI) — Xero", so an admin can pick the best agent for the job. Embedded with the avatar via `STAFF_COLUMNS`; surfaces as `WorkflowStaff.mainSkill`. Not shown on badges or tables.
- **Avatars** (migration 035): images live in the app at `public/agents/<name>.png`, one per planned agent; `agents.avatar_url` holds the site path. Every staff select embeds `agents(avatar_url)` (`STAFF_COLUMNS` in `lib/workflow.ts`), surfacing as `WorkflowStaff.avatarUrl` and `TaskWithDetails.assigneeAvatarUrl`/`tempAssigneeAvatarUrl`; `AiBadge` shows it as a small round image before the pill. Only Sarah has a row so far, so only hers is wired.
- **Shown, with an "AI" badge**: My Work's Owner/Assigned-to columns, BAS Status cards, the New Task assignee picker (an "AI agents" group), and the admin staff switcher on My Work (so an admin can open an agent's board).
- **To-dos can be assigned to an agent**: the To-Do "Assign to" picker has the same "AI agents" group. `notifyTodoAssigned`/`notifyTodoResolved` (`lib/todos.ts`) skip agents, since they have no inbox; admins still see the to-do because they see every to-do.
- An agent has no login. Its email uses the reserved `.invalid` TLD (`sarah.connor@agents.invalid`) so it can never match a login or receive mail.

**Code depends on the column**: every staff query selects `is_agent`, so **034 must be applied before this code reaches production** — otherwise staff lookups fail.

---
## 7. Auth

Single NextAuth `Credentials` provider (`auth.ts`), entirely backed by the `dashboard_users` table — **there is no separate CEO env-var login anymore** (that was v2.0; removed in favour of dashboard_users covering everyone, including the CEO).

- **Password storage**: real passwords live in **Supabase Auth** (`auth.users`), not a column on `dashboard_users`. `verifyDashboardUserPassword` looks up the profile row (by username, falling back to email) then calls `supabase.auth.signInWithPassword`. Creating/updating a user's password goes through `supabaseAdmin.auth.admin.createUser`/`updateUserById`.
- **MFA**: optional TOTP, `lib/mfa.ts` + `getMfaSecret`/`enableMfa`/`disableMfa` in `lib/supabase.ts`. Login is a two-step flow (`/api/auth/mfa-check` pre-validates credentials and reports whether a code is needed, before ever calling NextAuth's `signIn`).
- **Forced first-login password change**: `dashboard_users.must_change_password` is set `true` whenever an admin creates a user (they picked the initial password). `auth.config.ts`'s `authorized` callback redirects to `/change-password` whenever this flag is true, except for `/change-password` itself and its API route (else redirect-loop). Cleared once the user sets their own password.
- **Self-service forgot/reset password**: `/forgot-password` triggers Supabase Auth's own recovery email (`resetPasswordForEmail`) — **this depends on Supabase's SMTP being configured** (Authentication → Emails → SMTP Settings; the built-in default email service is rate-limited and not meant for production). `/reset-password` uses a **separate, fresh browser Supabase client** (not `lib/supabase.ts`'s shared one, which sets `persistSession: false` and would break session detection) to pick up the recovery session — handles both PKCE (`?code=`) and implicit (`#access_token=`) flows since it wasn't obvious which one Supabase would use until tested. Also clears `must_change_password` if it was set.
- **Pause/remove users**: Settings → Dashboard Users has per-row **Pause** (sets `dashboard_users.suspended`, checked in `verifyDashboardUserPassword` before even touching Supabase Auth — fully reversible via Resume) and **Remove** (deletes both the `dashboard_users` row and the underlying Supabase Auth account — irreversible). Both block an admin from acting on their own account, both confirm before executing.
- **Type augmentation** (`types/next-auth.d.ts`): `role` and `mustChangePassword` on `User`/`Session`/`JWT`. Must augment `@auth/core/jwt`, not `next-auth/jwt` (the latter is just a re-export; TS module augmentation doesn't follow re-exports — augmenting the wrong one compiles fine but silently no-ops).

**To add a new user**: Settings → Dashboard Users → Add New User → email, username, a temporary password (they'll be forced to change it), role. To remove a user's access: Pause (reversible) or Remove (permanent) from the same table.

---

## 8. Environment Variables (current, full list)

See `.env.example` for the authoritative list with comments. Summary of what's new/changed since v2.0 — full XPM/HubSpot/Google/product-Supabase blocks are unchanged:

```bash
# XPM token encryption (shared by XPM and Xero Accounting token caches)
XPM_TOKEN_ENCRYPTION_KEY=          # openssl rand -base64 32

# Xero Accounting (separate connection from XPM — see §4.2)
XERO_ACCOUNTING_CLIENT_ID=
XERO_ACCOUNTING_CLIENT_SECRET=
XERO_ACCOUNTING_REFRESH_TOKEN=
XERO_ACCOUNTING_TENANT_ID=

# Resend — outbound (transactional email — see §4.8)
RESEND_API_KEY=
RESEND_FROM_EMAIL=                 # e.g. "YFD Dashboard <noreply@dashboard.yourfinancedept.com.au>"

# Resend — inbound (email-to-todo — see §4.8). Same account/key as
# RESEND_API_KEY above -- kept as a separate env var name in case outbound
# and inbound ever need to split across accounts again.
RESEND_INBOUND_API_KEY=
RESEND_WEBHOOK_SECRET=             # from the inbound webhook's Resend dashboard config
TODO_INBOUND_EMAIL=                # todo@dashboard.yourfinancedept.com.au (subdomain, not the bare domain)
```

All live in Vercel → Project Settings → Environment Variables. Redeploy required after changing any. No new variables were added in v4.0 — the Partner filter moved from Redis to Postgres (§6.2), not to an env var.

---

## 9. Gotchas / Lessons Learned

- **`middleware.ts` is `proxy.ts` in this Next.js version.** If route-protection behaviour seems wrong, check `proxy.ts` first — there is no top-level `middleware.ts` file at all.
- **`proxy.ts`'s matcher must explicitly exclude every route an external caller hits without a session cookie, or NextAuth's `authorized` callback 307-redirects it to `/login` before the route's own body ever runs.** Confirmed live: all five `/api/reports/*` cron routes (§6.4/§6.8) fired exactly on schedule for a full week per Vercel's runtime logs, every single one 307'd to `/login`, and **zero of the five report emails actually sent** despite `CRON_SECRET`/Resend being correctly configured — the routes' own `authorize()` Bearer-token check never even got a chance to run. Fixed by adding `api/reports` to the matcher's exclusion list (same pattern as the pre-existing `api/auth`/`api/email/inbound` exclusions). **Any future route meant for a cron job, webhook, or other non-browser caller needs the same exclusion added up front** — this class of bug is otherwise invisible: the cron fires "successfully" (Vercel logs a 307, not an error) and CI/build has no way to catch it.
- **XPM date-windowed endpoints** (`job.api/list`, `invoice.api/list`) both need `from`/`to` under a year apart, discovered one 400 at a time. **The client roster (`client.api/list`) has no date dependency** — don't assume a client-sync gap is a date-window issue; check its Account Manager/archived flags instead.
- **A client can have no Account Manager set in XPM at all** (only required at the job level) — this silently excludes the client from the whole sync, indistinguishable in our data from a deliberate exclusion. Use `/api/xpm/client-allocations` to audit.
- **XPM Tax Returns/Activity Statement status has no public API** — don't build against it, there's nothing to call (confirmed via Xero's own Developer Ideas forum).
- **Xero Accounting**: `where` + `summaryOnly=true` together 400s once the filter includes Date/Status conditions. `accounting.transactions.read` doesn't exist in the granted scope catalog — use the granular `accounting.invoices.read`/`accounting.contacts.read` instead.
- **FY = 1 Jul–30 Jun everywhere** in this app. A tile/route that says "YTD" and means calendar-year is a bug, not a valid alternate convention — this exact mistake shipped once and had to be fixed.
- **Google JWT auth / Turbopack build errors / NextAuth JWT module augmentation** — see v2.0 notes, still accurate, unchanged.
- **Resend webhook verification** needs the RAW request body (parsing as JSON first breaks the signature) and its own `{id, timestamp, signature}` header shape — not the Fetch API `Headers` object despite the SDK naming a type `Headers`.
- **Supabase's SMTP settings only affect Supabase Auth's own emails** (password reset, etc.) — sending email from our own backend code (e.g. To-Do notifications) requires a second, separate integration via the Resend SDK directly (`lib/resend.ts`), same API key or not.
- A reset-password page needs its **own** browser Supabase client instance (not the shared server-oriented one with `persistSession: false`), or session/recovery-token detection silently doesn't work.
- **`lib/supabase.ts` must never throw at import time** — `auth.ts` imports it on every request. Always lazy-init. **`lib/google.ts` violated this** and was fixed in v4.0: it built credentials in a module-level `const`, so importing it threw when `GOOGLE_PRIVATE_KEY_BASE64` was unset and took down `next build` at page-data collection rather than failing the one route that needed Google.
- **XPM rate limiting loses data silently, it does not error.** See §4.1. Never add an unthrottled `Promise.all` over XPM calls — `xpmFetch` gates concurrency globally, so just call it. And never honour `Retry-After` uncapped inside a request.
- **A per-item `catch` that returns an empty array converts a failure into believable missing data.** This is why a whole staff member's timesheet vanished without a trace. The catch was right; the silence wasn't. Log it.
- **The workflow sync does not refresh everything XPM-derived.** It rebuilds `staff`/`customers`/`jobs` in Postgres, but timesheets are served from the `xpm:timesheets:<partner>` cache. It now invalidates that cache explicitly — without it, a sync left stale (possibly rate-limit-truncated) hours in place, which reads as "I synced and the numbers are still wrong".
- **Categories defined by elimination are a trap.** Idle was "internal and not leave", which swallowed paid admin and meeting time (§6.1). `getClientSummaries`'s "Multiple" manager was inferred from a client's jobs rather than read from the client (§6). Both looked like data problems and were definition problems.
- **Two buttons whose labels both meant "sync from XPM" cost real debugging time.** `/api/xpm/staff` refreshed only the legacy Karbon-linking roster while `/api/xpm/sync-workflow` was the real one. Both that button and that route are **gone** (§6.3); `sync-workflow` is the only sync now, and it **saves the Partner first** — previously only the roster button persisted that field, so changing the Partner and pressing resync rebuilt everything against the *old* Partner with no indication anything had been ignored.
- **Vercel deploys lag your testing.** Several rounds of "still wrong" were the previous deployment still serving. Check the retry/backoff numbers or `dep=` in the runtime logs before re-diagnosing.
- **A background coding agent without `isolation: "worktree"` shares the same working directory and git checkout as whatever dispatched it.** One agent asked to "search every branch" for context ran `git checkout`/`reset`-style exploration that silently moved the shared branch pointer backward mid-session — later work looked like it had vanished (files/functions "didn't exist") when actually the working copy had just been rolled back under everything else. Nothing on `origin` was ever touched or lost; `git reset --hard origin/main` recovered it instantly once noticed. **Any agent task that might explore or compare branches should run in an isolated worktree**, not the main checkout.
- **This session's container appeared to occasionally restore local git state to an earlier point between turns** (a `git reset --hard origin/main` done in one turn wasn't still in effect at the start of a later turn — a previously-discarded duplicate commit reappeared as "unpushed"). Always re-check `git log`/`git status` against `origin` before pushing or trusting "already handled" state carried over from earlier in a long session — don't assume a prior turn's cleanup is still standing.
- **This repo's PR convention is squash-merge**, which means the feature branch's own commit history diverges from `main`'s the moment a PR lands (the branch still has the pre-squash commits; `main` has one squashed commit covering the same net change). A plain `git rebase origin/main` on the feature branch replays that entire pre-squash history against a base that already contains its squashed equivalent and reliably conflicts. **Fix**: identify exactly which commits on the branch are NOT yet in `main` (`git log --oneline <last-known-merged-sha>..HEAD`), then `git checkout -B <branch> origin/main && git cherry-pick <those-shas>` — rebuilds the branch from a clean base plus only the genuinely new work, and cherry-picks onto identical content apply cleanly.
- **Migration numbering is up to `036` as of the agent-users work (§6.12)** (`036_agent_main_skill.sql`) — check `migrations/` for the actual latest before adding a new one; this file will lag reality.
- **`bas_stage_history` (migration 023) was created without RLS enabled** — an oversight, since every other business table (`003_workflow_schema.sql`) does enable it, with no policies (a deny-all for the anon/authenticated roles, since the app only ever reads/writes through the service-role key). Fixed in `025_bas_stage_history_rls.sql`. Worth double-checking any *future* new table migration includes the `ENABLE ROW LEVEL SECURITY` line — nothing currently enforces it.

---

## 10. Future / Not Yet Built

- Full role-based read-only access — `dashboard_users.role` still only gates nav + a handful of specific checks (task permissions, To-Do visibility, user pause/remove), not a general read-only mode.
- Mobile responsive layout — not yet tested/optimized.
- Sync failure alerts (email an admin if a scheduled XPM/Karbon/Google sync errors silently) — no XPM dependency, not yet built.
- **Resend account/domain + `RESEND_API_KEY`/`RESEND_FROM_EMAIL`/`CRON_SECRET` are set in Vercel** — BAS Status approval emails (§6.5) are confirmed sending in production (landed in Junk initially, since resolved by marking not-junk). The Monday Report (§6.4) and timesheet reminder emails (§6.8) were **not** sending despite this — see §9's `proxy.ts` matcher gotcha, now fixed; confirm the next Sunday/Monday cycle actually lands before trusting it.
- **Dependabot backlog**: several open PRs, of which TypeScript 5.9→7.0 and ESLint 9→10 are major versions needing a build check.
- **Three pre-existing lint errors** remain (`settings/users/page.tsx`, `api/hubspot/deals/route.ts`, `lib/hubspot.ts`) — unrelated to v4.0 work, verified as pre-existing.

Deliberately **not** on this list, per direct confirmation from the practice: FocablyED Search Console + GA4 (a different project's backlog, out of scope here); job-level manager gaps in XPM (moot now that work boards are entirely client-scoped, not job-scoped — see §6); per-person exclusion from practice figures beyond Partners (Partner-only exclusion is sufficient at this stage, no further toggle needed).

*Closed in v4.0*: `/api/settings` PATCH and the staff routes now enforce admin server-side; `partnerName` is durably stored (§6.2); `lib/google.ts` no longer throws at import; `getClientSummaries` no longer walks the tasks table per customer.

*Closed in v5.0*: weekly performance summary / overdue-task digest emails (§6.4, built but not yet sending — see above); a task's completion date/actor is finally recorded (§6.6, `completed_at` existed but was dead code before this); `/my-work`'s Status filter gains a date-derived Overdue option; `/clients` and `/bas-status` both drill into the same task edit modal `/my-work` already used.

*Closed in v5.1*: the `/team`+`/leaderboard` merge (§6.7) — real Supabase/XPM data, the full 50/30/20 formula, `/leaderboard` retired.

*Added in v5.2 (in review)*: the full six-email weekly schedule (§6.4/§6.8/§6.9) — Sunday-night Overdue Summary to the Partner, Monday-morning Workflow Update to everyone, two timesheet reminders through the morning, and a midday round of a Partner summary plus a personal whole-FY shortfall overview. Documented as a standing reference at Settings → Email Schedule, not just here.

*Closed in v5.2*: the BAS Status page (§6.5) is now self-gated server-side, same pattern as `/settings/karbon-import` — `page.tsx` checks `session.user.role === "admin"` itself and renders an "Admins only." notice instead of the board for non-admins, rather than relying on the nav link's admin-gate alone. Stage-change actions were already covered by the per-task `canModifyTask` check either way.

---

*Keep this file at repo root as `CONTEXT.md`, update it whenever a new chat picks up meaningful work.*
