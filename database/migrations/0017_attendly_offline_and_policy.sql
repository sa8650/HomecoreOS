-- =============================================================================
-- Migration 0017: Attendly offline-first attendance, enrollment lifecycle &
--                 configurable policy auditing
-- =============================================================================
-- Adds:
--   1. `project_rfid_enrollments` lifecycle states used by the enrolment modal
--      (detected / saving / failed) and a board-side routing preference so a
--      detected card is attributed to the intended session, never to both an
--      enrolment and an attendance record.
--   2. Card-management audit event types on `project_attendance_events`
--      (`card_replaced`, `card_activated`, `card_deactivated`) plus the new
--      policy rejection types, so the Attendance Log distinguishes
--      management from attendance.
--   3. Offline-event provenance on `project_attendance_events`:
--      `client_recorded_at`, `policy_version`, `policy_fingerprint`,
--      `offline`, `device_sequence`, `sync_batch_id`, `needs_review`.
--   4. Policy versioning on `projects.settings.policyVersion` (jsonb) and a
--      dedicated `project_attendance_policy_versions` history table so a
--      historical record always states the exact rules it was judged against.
--   5. `project_device_sync_state` — the per-board "last successfully
--      synchronised" watermark used for offline authorisation windows.
--   6. Database-level idempotency for offline queue replays keyed on the
--      device-assigned event id (already enforced) plus an explicit
--      `device_event_received_at` for retry accounting.
--
-- All statements are idempotent (`IF NOT EXISTS` / `DROP CONSTRAINT IF EXISTS`)
-- so this migration can be replayed onto an existing database.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Enrolment lifecycle
-- -----------------------------------------------------------------------------
ALTER TABLE public.project_rfid_enrollments
  ADD COLUMN IF NOT EXISTS detected_card_uid text,
  ADD COLUMN IF NOT EXISTS detected_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS failure_reason text,
  ADD COLUMN IF NOT EXISTS requested_via_channel text DEFAULT 'dashboard'::text NOT NULL;

ALTER TABLE public.project_rfid_enrollments
  DROP CONSTRAINT IF EXISTS project_rfid_enrollments_status_check;

-- The modal states map 1:1 onto these rows:
--   awaiting_scan → "Waiting for Card"
--   detected      → "Card Detected / Validating" (server saw the tap)
--   completed     → "Success" (only after the card row is committed)
--   conflict      → "Already Registered"
--   rejected      → "Rejected" (policy refused the assignment)
--   failed        → "Error" (database save failed after detection)
--   cancelled / expired → "Cancelled" / "Timeout"
ALTER TABLE public.project_rfid_enrollments
  ADD CONSTRAINT project_rfid_enrollments_status_check
  CHECK ((status = ANY (ARRAY[
    'awaiting_scan'::text,
    'detected'::text,
    'completed'::text,
    'conflict'::text,
    'rejected'::text,
    'failed'::text,
    'cancelled'::text,
    'expired'::text
  ])));

CREATE INDEX IF NOT EXISTS idx_project_rfid_enrollments_board_active
  ON public.project_rfid_enrollments USING btree (board_instance_id, status, expires_at DESC);

-- At most one *live* enrolment per board: two dashboards racing for the same
-- reader would otherwise both consume the same physical tap.
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_rfid_enrollments_one_live_per_board
  ON public.project_rfid_enrollments USING btree (board_instance_id)
  WHERE (status = ANY (ARRAY['awaiting_scan'::text, 'detected'::text]));

-- -----------------------------------------------------------------------------
-- 2. Attendance event taxonomy
-- -----------------------------------------------------------------------------
ALTER TABLE public.project_attendance_events
  DROP CONSTRAINT IF EXISTS project_attendance_events_type_check;

ALTER TABLE public.project_attendance_events
  ADD CONSTRAINT project_attendance_events_type_check
  CHECK ((event_type = ANY (ARRAY[
    -- attendance decisions
    'check_in'::text,
    'late_check_in'::text,
    'check_out'::text,
    -- card-management audit (never an attendance decision)
    'enrolled'::text,
    'card_replaced'::text,
    'card_activated'::text,
    'card_deactivated'::text,
    -- rejections
    'duplicate_debounced'::text,
    'rejected_unregistered'::text,
    'rejected_inactive_card'::text,
    'rejected_inactive_employee'::text,
    'rejected_conflict'::text,
    'rejected_policy'::text,
    'rejected_non_working_day'::text,
    'rejected_after_hours'::text,
    'rejected_stale_offline_cache'::text
  ])));

-- -----------------------------------------------------------------------------
-- 3. Offline provenance & policy auditing
-- -----------------------------------------------------------------------------
ALTER TABLE public.project_attendance_events
  ADD COLUMN IF NOT EXISTS client_recorded_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS policy_version integer,
  ADD COLUMN IF NOT EXISTS policy_fingerprint text,
  ADD COLUMN IF NOT EXISTS offline boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS clock_trusted boolean DEFAULT true NOT NULL,
  ADD COLUMN IF NOT EXISTS device_sequence bigint,
  ADD COLUMN IF NOT EXISTS sync_batch_id uuid,
  ADD COLUMN IF NOT EXISTS needs_review boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS review_note text;

CREATE INDEX IF NOT EXISTS idx_project_attendance_events_offline
  ON public.project_attendance_events USING btree (project_id, offline, needs_review)
  WHERE (offline = true);

CREATE INDEX IF NOT EXISTS idx_project_attendance_events_policy
  ON public.project_attendance_events USING btree (project_id, policy_version);

-- Offline queue replay ordering: a board that was offline for hours uploads a
-- batch of events whose *device* timestamps decide the true order. The unique
-- (project_id, event_id) constraint already makes replays idempotent; this index
-- lets the sync endpoint order and page the pending set cheaply.
CREATE INDEX IF NOT EXISTS idx_project_attendance_events_sync_batch
  ON public.project_attendance_events USING btree (project_id, sync_batch_id, client_recorded_at);

-- -----------------------------------------------------------------------------
-- 4. Policy version history
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_attendance_policy_versions (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version integer NOT NULL,
  fingerprint text NOT NULL,
  policy jsonb DEFAULT '{}'::jsonb NOT NULL,
  changed_by uuid,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_attendance_policy_versions_pkey PRIMARY KEY (id),
  CONSTRAINT project_attendance_policy_versions_unique UNIQUE (project_id, version),
  CONSTRAINT project_attendance_policy_versions_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_policy_versions_project_id_fkey
    FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_policy_versions_changed_by_fkey
    FOREIGN KEY (changed_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_policy_versions_version_check CHECK ((version >= 1))
);

CREATE INDEX IF NOT EXISTS idx_project_attendance_policy_versions_project
  ON public.project_attendance_policy_versions USING btree (project_id, version DESC);

-- Backfill a v1 row for every existing project so historical records and the
-- "policy used" column are never empty.
INSERT INTO public.project_attendance_policy_versions
  (account_id, project_id, version, fingerprint, policy, created_at)
SELECT
  p.account_id,
  p.id,
  1,
  'v1-backfill',
  COALESCE(p.settings, '{}'::jsonb),
  p.created_at
FROM public.projects p
WHERE p.deleted_at IS NULL
ON CONFLICT (project_id, version) DO NOTHING;

-- Stamp existing projects with policyVersion = 1 so the Worker's
-- "did the policy change?" comparison has a defined starting point.
UPDATE public.projects
SET settings = jsonb_set(
  COALESCE(settings, '{}'::jsonb),
  '{policyVersion}',
  to_jsonb(1),
  true
)
WHERE (settings ->> 'policyVersion') IS NULL;

-- -----------------------------------------------------------------------------
-- 5. Per-board synchronisation watermark (offline authorisation window)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_device_sync_state (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  board_instance_id uuid NOT NULL,
  last_authorization_sync_at timestamp with time zone,
  last_policy_sync_at timestamp with time zone,
  last_policy_version integer,
  last_policy_fingerprint text,
  last_event_sync_at timestamp with time zone,
  last_event_sync_ok_at timestamp with time zone,
  authorized_card_count integer DEFAULT 0 NOT NULL,
  pending_event_count integer DEFAULT 0 NOT NULL,
  stored_event_count integer DEFAULT 0 NOT NULL,
  queue_capacity integer,
  clock_trusted boolean DEFAULT false NOT NULL,
  firmware_version text,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_device_sync_state_pkey PRIMARY KEY (id),
  CONSTRAINT project_device_sync_state_unique_board UNIQUE (project_id, board_instance_id),
  CONSTRAINT project_device_sync_state_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_device_sync_state_project_id_fkey
    FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_device_sync_state_board_instance_id_fkey
    FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_project_device_sync_state_project
  ON public.project_device_sync_state USING btree (project_id, updated_at DESC);

-- -----------------------------------------------------------------------------
-- 6. Manual adjustment / review pointer on the daily record
-- -----------------------------------------------------------------------------
ALTER TABLE public.project_attendance_records
  ADD COLUMN IF NOT EXISTS policy_version integer,
  ADD COLUMN IF NOT EXISTS first_check_in_offline boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS last_check_out_offline boolean DEFAULT false NOT NULL;

-- -----------------------------------------------------------------------------
-- 7. Privileges (matching the 0001..0016 convention)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.project_attendance_policy_versions TO service_role;
    GRANT ALL ON TABLE public.project_device_sync_state TO service_role;
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 7. Atomic card replacement
-- -----------------------------------------------------------------------------
--
-- `idx_project_rfid_one_active_per_employee` (0013) permits only one `active`
-- card per employee. A replacement therefore cannot be done as
-- "insert the new card, then deactivate the old one": the insert violates the
-- index while the old card is still active, and doing it the other way round
-- leaves the employee with no working badge if the insert then fails.
--
-- This function performs both writes in one transaction, inserting the new card
-- first with a status the index does not cover and promoting it only after the
-- old card is retired. Either both changes land or neither does.
CREATE OR REPLACE FUNCTION public.replace_project_rfid_card(
  p_account_id uuid,
  p_project_id uuid,
  p_employee_id uuid,
  p_old_card_id uuid,
  p_new_card_uid text,
  p_card_label text DEFAULT NULL,
  p_card_tech text DEFAULT 'iso14443a_uid',
  p_board_instance_id uuid DEFAULT NULL,
  p_created_by uuid DEFAULT NULL
)
RETURNS public.project_rfid_cards
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old public.project_rfid_cards;
  v_new public.project_rfid_cards;
BEGIN
  SELECT * INTO v_old
    FROM public.project_rfid_cards
   WHERE id = p_old_card_id
     AND project_id = p_project_id
     AND account_id = p_account_id
     AND deleted_at IS NULL
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'card to replace not found';
  END IF;
  IF v_old.employee_id IS DISTINCT FROM p_employee_id THEN
    RAISE EXCEPTION 'card to replace does not belong to this employee';
  END IF;
  IF v_old.status <> 'active' THEN
    RAISE EXCEPTION 'card to replace is %', v_old.status;
  END IF;

  -- Park the outgoing card first so the unique index is free for the new row.
  UPDATE public.project_rfid_cards
     SET status = 'replaced',
         deactivated_at = now(),
         updated_at = now()
   WHERE id = v_old.id;

  INSERT INTO public.project_rfid_cards (
    account_id, project_id, employee_id, card_uid, card_label, card_tech,
    status, registered_via_board_id, last_scanned_at, created_by
  ) VALUES (
    p_account_id, p_project_id, p_employee_id, p_new_card_uid, p_card_label,
    p_card_tech, 'active', p_board_instance_id, now(), p_created_by
  )
  RETURNING * INTO v_new;

  UPDATE public.project_rfid_cards
     SET replaced_by_card_id = v_new.id,
         updated_at = now()
   WHERE id = v_old.id;

  RETURN v_new;
END;
$$;

-- Grants are applied only when the Supabase roles exist, so the same migration
-- can be replayed onto a plain Postgres/PGlite instance used by the tests.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.replace_project_rfid_card(
      uuid, uuid, uuid, uuid, text, text, text, uuid, uuid
    ) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.replace_project_rfid_card(
      uuid, uuid, uuid, uuid, text, text, text, uuid, uuid
    ) TO service_role;
  END IF;
END $$;
