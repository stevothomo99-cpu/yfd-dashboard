-- Weekly snapshot tables for SkyNet, Steve's YFD EA agent.
--
-- Timesheets (XPM) and revenue/debtors (Xero Accounting) are fetched live
-- by the portal and only cached in Redis, so nothing outside the app can
-- read them. /api/reports/skynet-snapshot (Vercel Cron, Friday 06:00 AEST)
-- copies the figures the Revenue by Client report already computes into
-- these tables, so SkyNet can read them straight from the database.
--
-- Rows are keyed by snapshot_date so history builds up week by week; a
-- re-run on the same day replaces that day's rows.
--
-- RLS on with no policies: only the service role (the cron route) and
-- direct database access can read or write -- not dashboard users.

CREATE TABLE IF NOT EXISTS skynet_snapshot_runs (
  snapshot_date date PRIMARY KEY,
  ran_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
  charge_rate_per_hour numeric NOT NULL,
  cost_rate_per_hour numeric NOT NULL,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb
);

-- Per client per period. Same maths as /reports/revenue-by-client:
-- hours_budgeted = revenue / charge rate; overrun_hours = hours_logged -
-- hours_budgeted (positive = more time spent than the fees cover);
-- overrun_dollars = overrun_hours * charge rate (time value not recovered).
-- Clients are matched XPM -> Xero by exact name, as the report does, so a
-- Xero contact with revenue but no XPM match still appears (hours 0).
CREATE TABLE IF NOT EXISTS skynet_client_hours (
  snapshot_date date NOT NULL,
  period text NOT NULL CHECK (period IN ('last_7d', 'mtd', 'last_90d')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  client_name text NOT NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  xpm_client_id text,
  manager_name text,
  hours_logged numeric NOT NULL DEFAULT 0,
  billable_hours numeric NOT NULL DEFAULT 0,
  revenue numeric NOT NULL DEFAULT 0,
  hours_budgeted numeric NOT NULL DEFAULT 0,
  overrun_hours numeric NOT NULL DEFAULT 0,
  overrun_dollars numeric NOT NULL DEFAULT 0,
  margin_pct numeric,
  PRIMARY KEY (snapshot_date, period, client_name)
);

-- Per staff member per period, from XPM time entries.
CREATE TABLE IF NOT EXISTS skynet_staff_hours (
  snapshot_date date NOT NULL,
  period text NOT NULL CHECK (period IN ('last_7d', 'mtd', 'last_90d')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  staff_name text NOT NULL,
  total_hours numeric NOT NULL DEFAULT 0,
  billable_hours numeric NOT NULL DEFAULT 0,
  client_hours numeric NOT NULL DEFAULT 0,   -- logged to real clients
  internal_hours numeric NOT NULL DEFAULT 0, -- YFD internal, excluding leave
  leave_hours numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_date, period, staff_id)
);

-- YFD's own overdue debtors from Xero (ACCREC, AUTHORISED, past due date).
CREATE TABLE IF NOT EXISTS skynet_overdue_invoices (
  snapshot_date date NOT NULL,
  invoice_id text NOT NULL,
  invoice_number text,
  contact_name text NOT NULL,
  invoice_date date,
  due_date date,
  total numeric NOT NULL DEFAULT 0,
  amount_due numeric NOT NULL DEFAULT 0,
  days_overdue integer NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_date, invoice_id)
);

ALTER TABLE skynet_snapshot_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE skynet_client_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE skynet_staff_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE skynet_overdue_invoices ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS skynet_client_hours_customer_idx ON skynet_client_hours (customer_id);
CREATE INDEX IF NOT EXISTS skynet_staff_hours_staff_idx ON skynet_staff_hours (staff_id);
