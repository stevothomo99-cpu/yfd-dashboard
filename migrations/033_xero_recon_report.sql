-- Bank Reconciliation Status report.
--
-- The data can't come from the Xero API or the Xero Accounting connector --
-- both only show Xero-side entries awaiting a match, not the bank feed
-- lines on the reconcile screen itself. So these tables are written by
-- Sarah Connor (Steve's Xero agent, running in Claude on a weekly scheduled
-- task on Steve's work PC, reading each organisation through Chrome) --
-- not by portal code. The portal only reads them, read-only report page,
-- same as every other RLS-enabled-no-policy table: service role only, via
-- getSupabaseAdmin(). Sarah writes with plain inserts through the Supabase
-- connector and never writes to any other table.
--
-- One row per collection run, one row per bank account per organisation
-- per run. The report computes per-organisation figures (xero_recon_org_status
-- below) from the account rows, so nothing is stored twice.

CREATE TABLE IF NOT EXISTS xero_recon_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  orgs_total    int,          -- organisations Sarah planned to check
  orgs_done     int,          -- organisations checked successfully
  triggered_by  text NOT NULL DEFAULT 'schedule'
                CHECK (triggered_by IN ('schedule', 'manual')),
  notes         jsonb         -- e.g. {"skipped":[...],"errors":[...]}
);

CREATE TABLE IF NOT EXISTS xero_recon_accounts (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id                 uuid NOT NULL REFERENCES xero_recon_runs(id) ON DELETE CASCADE,
  org_name               text NOT NULL,     -- exactly as Xero shows it
  xero_shortcode         text,              -- the !xxxxx code in Xero URLs, e.g. GhRnn
  customer_id            uuid REFERENCES customers(id),  -- null until an org->customer mapping exists
  account_name           text NOT NULL,
  account_last4          text,              -- last 4 digits only, never the full number
  unreconciled_count     int NOT NULL DEFAULT 0,
  oldest_unreconciled    date,              -- null when unreconciled_count = 0
  statement_balance      numeric(14,2),
  xero_balance           numeric(14,2),
  last_yfd_login_at      timestamptz,       -- same value on every account row of an org
  last_yfd_login_user    text,
  error                  text,              -- set when this org or account could not be read
  collected_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS xero_recon_accounts_run_org_idx ON xero_recon_accounts (run_id, org_name);

ALTER TABLE xero_recon_runs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE xero_recon_accounts ENABLE ROW LEVEL SECURITY;

-- Per-organisation view the report reads.
CREATE OR REPLACE VIEW xero_recon_org_status
WITH (security_invoker = true) AS
SELECT
  a.run_id,
  a.org_name,
  max(a.xero_shortcode)                            AS xero_shortcode,
  max(a.customer_id::text)::uuid                   AS customer_id,
  sum(a.unreconciled_count)                        AS unreconciled_count,
  count(*)                                         AS bank_accounts,
  count(*) FILTER (WHERE a.unreconciled_count > 0) AS accounts_with_items,
  min(a.oldest_unreconciled)                       AS oldest_unreconciled,
  sum(abs(coalesce(a.statement_balance, 0) - coalesce(a.xero_balance, 0))) AS balance_gap,
  max(a.last_yfd_login_at)                         AS last_yfd_login_at,
  (array_agg(a.last_yfd_login_user ORDER BY a.last_yfd_login_at DESC NULLS LAST))[1] AS last_yfd_login_user,
  string_agg(a.error, '; ')                        AS errors
FROM xero_recon_accounts a
GROUP BY a.run_id, a.org_name;
