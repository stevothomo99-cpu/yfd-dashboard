-- 036: agents.main_skill -- a short label ("Xero", "Creative") shown next to
-- an agent's name in the assignee dropdowns only, so whoever is assigning
-- work can see at a glance which agent suits the job. Free text, editable.
-- Idempotent.

ALTER TABLE agents ADD COLUMN IF NOT EXISTS main_skill text NOT NULL DEFAULT '';

UPDATE agents
SET main_skill = 'Xero', updated_at = now()
FROM staff
WHERE agents.staff_id = staff.id
  AND staff.email = 'sarah.connor@agents.invalid'
  AND agents.main_skill = '';
