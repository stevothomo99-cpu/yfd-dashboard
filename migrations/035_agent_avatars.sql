-- 035: point Sarah Connor's agent row at her avatar.
--
-- Images live in the app itself (public/agents/<name>.png), so avatar_url is
-- a site-relative path, not a storage URL. Only Sarah exists as an agent so
-- far; the other avatars in public/agents/ wait for their agents' rows.
-- Idempotent: re-running sets the same value.

UPDATE agents
SET avatar_url = '/agents/sarah-connor.png',
    updated_at = now()
FROM staff
WHERE agents.staff_id = staff.id
  AND staff.email = 'sarah.connor@agents.invalid';
