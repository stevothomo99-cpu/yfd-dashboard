-- AI agent users (Phase 1 of the agent build: "YFD Portal agent users:
-- Sarah Connor build scope").
--
-- An agent is a `staff` row with is_agent = true, so it can be assigned
-- tasks exactly like a person: every picker, board and permission check
-- that reads staff works unchanged. Everything that should NOT treat an
-- agent like a person keys off this one flag:
--   * the XPM sync (lib/xpmSync.ts) never deletes or unassigns an agent row,
--     even though it has no xpm_staff_id;
--   * lib/workflow.ts reports an agent as never `included`, which removes it
--     from timesheets, utilisation, /team, /clients and every staff email;
--   * the UI shows an "AI" badge next to the name.
--
-- An agent has no login (no dashboard_users row) and no XPM record. Its
-- email uses the reserved .invalid TLD (RFC 2606) so it can never match a
-- login's email, and nothing can ever be delivered to it.
--
-- Agent-specific settings live in `agents`, one row per agent staff row.
-- Phase 1 only stores them; the worker that reads system_prompt / model /
-- allowed_tools / limits arrives in Phase 3.
--
-- Idempotent: safe to run more than once.

ALTER TABLE staff ADD COLUMN IF NOT EXISTS is_agent boolean NOT NULL DEFAULT false;

-- An agent must never carry an XPM id: that would make the sync treat it as
-- a real person and overwrite it.
ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_agent_has_no_xpm_id;
ALTER TABLE staff
  ADD CONSTRAINT staff_agent_has_no_xpm_id CHECK (NOT is_agent OR xpm_staff_id IS NULL);

CREATE TABLE IF NOT EXISTS agents (
  staff_id            uuid PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  description         text NOT NULL DEFAULT '',
  avatar_url          text,
  system_prompt       text NOT NULL DEFAULT '',
  model               text NOT NULL DEFAULT 'claude-sonnet-5-5',
  allowed_tools       text[] NOT NULL DEFAULT '{}',
  -- Kill switch. Checked before every run once dispatch exists (Phase 3).
  enabled             boolean NOT NULL DEFAULT false,
  max_tool_calls      int NOT NULL DEFAULT 25 CHECK (max_tool_calls > 0),
  max_tokens          int NOT NULL DEFAULT 200000 CHECK (max_tokens > 0),
  monthly_budget_aud  numeric(10,2) CHECK (monthly_budget_aud IS NULL OR monthly_budget_aud >= 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE agents ENABLE ROW LEVEL SECURITY;

-- Seed Sarah Connor. Starts DISABLED: nothing dispatches in Phase 1, and the
-- kill switch should be turned on deliberately once the worker exists.
-- `included` is false too, belt and braces with the code-level carve-out.
INSERT INTO staff (name, email, role, included, is_agent)
SELECT 'Sarah Connor', 'sarah.connor@agents.invalid', 'Staff', false, true
WHERE NOT EXISTS (SELECT 1 FROM staff WHERE is_agent AND name = 'Sarah Connor');

INSERT INTO agents (staff_id, description, allowed_tools)
SELECT s.id,
       'Xero specialist. Pulls reports from connected client Xero files and creates draft invoices only.',
       ARRAY[
         'list_connected_orgs', 'get_trial_balance', 'get_profit_and_loss',
         'get_balance_sheet', 'get_aged_receivables', 'list_invoices',
         'create_draft_invoice', 'export_to_xlsx'
       ]
FROM staff s
WHERE s.is_agent AND s.name = 'Sarah Connor'
ON CONFLICT (staff_id) DO NOTHING;
