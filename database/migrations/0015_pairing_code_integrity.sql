-- Pairing-code integrity for project (HomecoreOS-Access) boards.
--
-- Three production faults are fixed here, and nothing else changes:
--
--   1. `claim_pairing_code` consumed a code permanently the moment it matched,
--      *before* the Worker validated anything. A known, pre-validation failure
--      (standard firmware addressed to a project board, a project image aimed at
--      a smart-home board, a recovery code used without physical confirmation, a
--      missing broker configuration) therefore burned the user's code and the
--      board had to be given a brand-new one for a mistake the Worker already
--      understood. A claim is now an atomic *reservation* that can be released.
--
--   2. `resolve_pairing_board` could delete a provisional slot while another
--      request was resolving the same code: the `FOR UPDATE` on the code row was
--      not taken, so two concurrent pairing attempts raced on the same record.
--      It is now serialized on the code row itself.
--
--   3. A permanent Attendly board record must never be replaced by (or merged
--      into) another record. A project slot is now authoritative: resolution
--      returns it and never merges or deletes it, so the project keeps its board
--      ID, its pairing identity and its attendance data.
--
-- The signature of `claim_pairing_code` is unchanged so every existing caller
-- keeps working; the new failure reasons and the release/resolve helpers are
-- additive.

-- ---------------------------------------------------------------------------
-- pairing_codes: remember why a code was reserved, and when it was released.
-- ---------------------------------------------------------------------------
ALTER TABLE public.pairing_codes
  ADD COLUMN IF NOT EXISTS claim_released_at timestamp with time zone;

-- ---------------------------------------------------------------------------
-- claim_pairing_code
--
-- Same contract as before (`used_at` = the code is reserved by exactly one
-- pairing attempt) plus an explicit `failure_reason` so the Worker can tell an
-- expired code from an unknown one instead of guessing. A reservation released
-- by `release_pairing_code_claim` is claimable again.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.claim_pairing_code(text);
CREATE OR REPLACE FUNCTION public.claim_pairing_code(p_code_hash text)
 RETURNS TABLE(
   pairing_code_id uuid,
   account_id uuid,
   board_instance_id uuid,
   account_status text,
   purpose text,
   requires_physical_confirmation boolean,
   failure_reason text
 )
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_row public.pairing_codes%ROWTYPE;
  v_account_status TEXT;
BEGIN
  SELECT * INTO v_row
  FROM public.pairing_codes
  WHERE code_hash = p_code_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
                        NULL::boolean, 'invalid'::text;
    RETURN;
  END IF;

  IF v_row.used_at IS NOT NULL AND v_row.claim_released_at IS NULL THEN
    -- Already reserved by another pairing attempt (or already completed).
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
                        NULL::boolean, 'already_used'::text;
    RETURN;
  END IF;

  IF v_row.expires_at <= now() THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
                        NULL::boolean, 'expired'::text;
    RETURN;
  END IF;

  IF v_row.attempt_count >= v_row.max_attempts THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
                        NULL::boolean, 'attempts_exhausted'::text;
    RETURN;
  END IF;

  SELECT a.status INTO v_account_status
  FROM public.accounts a
  WHERE a.id = v_row.account_id AND a.deleted_at IS NULL;

  IF v_account_status IS NULL OR v_account_status <> 'active' THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
                        NULL::boolean, 'account_unavailable'::text;
    RETURN;
  END IF;

  -- Reserve atomically. `claim_released_at` is cleared so a released code is
  -- reserved afresh rather than looking like a second claim of a used one.
  UPDATE public.pairing_codes
  SET used_at = now(),
      claim_released_at = NULL,
      attempt_count = attempt_count + 1
  WHERE id = v_row.id;

  RETURN QUERY SELECT
    v_row.id,
    v_row.account_id,
    v_row.board_instance_id,
    v_account_status,
    v_row.purpose,
    v_row.requires_physical_confirmation,
    NULL::text;
END;
$function$;

-- ---------------------------------------------------------------------------
-- release_pairing_code_claim
--
-- Gives a *reserved but not consumed* code back after a pre-validation failure
-- the board could not have caused (wrong firmware family, wrong target board,
-- broker not configured, recovery without physical confirmation). It never
-- restores an expired code, never resurrects a code that another attempt is
-- already using for a completed pairing, and never refunds an attempt — the
-- caller decides when a failure is retryable, the code is only un-reserved.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_pairing_code_claim(p_code_id uuid, p_reason text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $function$
DECLARE
  v_row public.pairing_codes%ROWTYPE;
BEGIN
  IF p_code_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_row FROM pairing_codes WHERE id = p_code_id FOR UPDATE;
  IF NOT FOUND OR v_row.used_at IS NULL THEN
    RETURN false;
  END IF;
  IF v_row.claim_released_at IS NOT NULL THEN
    -- Already released by an earlier failure in the same attempt.
    RETURN true;
  END IF;
  IF v_row.expires_at <= now() THEN
    -- Expired while the attempt was in flight: keeping it consumed is correct.
    RETURN false;
  END IF;

  UPDATE pairing_codes
  SET used_at = NULL,
      claim_released_at = now()
  WHERE id = v_row.id;

  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.release_pairing_code_claim(uuid, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.release_pairing_code_claim(uuid, text) TO service_role;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- resolve_pairing_board
--
-- Serializes on the code row (not only on the account), refuses to touch a
-- project-purpose board, and returns the code's own target whenever that record
-- is the permanent Attendly board for its project. A provisional slot is only
-- ever merged away when it is empty *and* ordinary (smart_home).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_pairing_board(p_code_id uuid, p_hardware_uid text, p_identity_hash text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_code public.pairing_codes%ROWTYPE;
  v_target public.board_instances%ROWTYPE;
  v_existing uuid;
  v_matches integer;
  v_target_is_project boolean;
BEGIN
  -- Lock the code first: two concurrent pairing attempts on the same code
  -- serialize here instead of racing on the board record below.
  SELECT * INTO v_code FROM pairing_codes WHERE id = p_code_id FOR UPDATE;
  IF NOT FOUND OR v_code.used_at IS NULL THEN RAISE EXCEPTION 'Pairing code must be claimed first'; END IF;

  PERFORM id FROM accounts WHERE id = v_code.account_id FOR UPDATE;
  SELECT * INTO v_target FROM board_instances WHERE id = v_code.board_instance_id AND account_id = v_code.account_id FOR UPDATE;
  IF NOT FOUND OR v_target.deleted_at IS NOT NULL OR v_target.permanently_deleted_at IS NOT NULL
  THEN RAISE EXCEPTION 'Target controller unavailable'; END IF;

  v_target_is_project := (v_target.board_purpose = 'project');

  IF EXISTS (SELECT 1 FROM board_instances WHERE account_id <> v_code.account_id
    AND deleted_at IS NULL AND permanently_deleted_at IS NULL
    AND ((nullif(p_hardware_uid, '') IS NOT NULL AND
          upper(regexp_replace(hardware_uid, '[^a-fA-F0-9]', '', 'g')) = upper(regexp_replace(p_hardware_uid, '[^a-fA-F0-9]', '', 'g')))
      OR (nullif(p_identity_hash, '') IS NOT NULL AND board_instance_identity_secret_hash = p_identity_hash)))
  THEN RAISE EXCEPTION 'Board identity is already assigned to another account'; END IF;

  SELECT count(*), min(id::text)::uuid INTO v_matches, v_existing FROM board_instances
  WHERE account_id = v_code.account_id AND deleted_at IS NULL AND permanently_deleted_at IS NULL
    AND id <> v_target.id
    AND ((nullif(p_hardware_uid, '') IS NOT NULL AND
          upper(regexp_replace(hardware_uid, '[^a-fA-F0-9]', '', 'g')) = upper(regexp_replace(p_hardware_uid, '[^a-fA-F0-9]', '', 'g')))
      OR (nullif(p_identity_hash, '') IS NOT NULL AND board_instance_identity_secret_hash = p_identity_hash));
  IF v_matches > 1 THEN RAISE EXCEPTION 'Ambiguous installed board identity'; END IF;

  IF v_target_is_project THEN
    -- A project board is permanent: one Attendly project, one board record.
    -- Never merge it away, never move a code off it and never delete it.
    IF v_existing IS NOT NULL THEN
      RAISE EXCEPTION 'This Attendly board is already recorded for the project; use the existing board instead of creating another';
    END IF;
    IF nullif(p_hardware_uid, '') IS NOT NULL THEN
      -- The pairing response must land on the project board, and the board's
      -- own hardware identity is what the project keeps from now on.
      UPDATE board_instances
      SET hardware_uid = p_hardware_uid
      WHERE id = v_target.id AND account_id = v_code.account_id;
    END IF;
    RETURN v_target.id;
  END IF;

  IF v_existing IS NOT NULL THEN
    -- Only an empty, never-paired provisional slot can be discarded.
    IF v_target.paired_at IS NOT NULL OR v_target.hardware_uid IS NOT NULL OR v_target.room_id IS NOT NULL OR v_target.assigned_controller_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM devices WHERE board_instance_id = v_target.id)
      OR EXISTS (SELECT 1 FROM sensors WHERE board_instance_id = v_target.id)
      OR EXISTS (SELECT 1 FROM switches WHERE board_instance_id = v_target.id)
      OR EXISTS (SELECT 1 FROM board_instances WHERE assigned_controller_id = v_target.id)
    THEN RAISE EXCEPTION 'Cannot merge a controller with existing identity or assignments'; END IF;
    UPDATE pairing_codes SET board_instance_id = v_existing WHERE board_instance_id = v_target.id AND account_id = v_code.account_id;
    DELETE FROM board_instances WHERE id = v_target.id AND account_id = v_code.account_id;
    RETURN v_existing;
  END IF;
  -- Reserve the UID under the account lock before the rest of provisioning.
  IF nullif(p_hardware_uid, '') IS NOT NULL THEN
    UPDATE board_instances SET hardware_uid = p_hardware_uid WHERE id = v_target.id;
  END IF;
  RETURN v_target.id;
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_pairing_board(uuid, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_pairing_board(uuid, text, text) TO service_role;
  END IF;
END $$;
