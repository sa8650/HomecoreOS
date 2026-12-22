-- 0021: atomic customer registration, one complete account-purge mechanism,
--        and row-locked authentication rate limits.
--
-- Three problems this migration solves:
--
--   1. Registration used to insert users -> accounts -> staff -> homes ->
--      sessions as five independent PostgREST calls. Any failure after the
--      first insert left an orphaned user row that permanently blocked the
--      email (users_email_kind_unique) with no usable account behind it.
--      `register_customer_account` now performs the whole signup inside one
--      transaction: any error rolls back everything, and the route only sets
--      the session cookie after the RPC reports success.
--
--   2. Account deletion was a soft delete (`deleted_at`) that left every
--      account-owned row behind and kept the email reserved forever.
--      `purge_customer_account` hard-deletes the account (its rows cascade),
--      removes the two account-scoped tables that have no cascade FK
--      (`physical_sensor_instances`, and `sessions.active_account_id` which
--      would only be SET NULL), and deletes the customer identity only when
--      the user has no remaining membership, no other owned account and no
--      platform-admin role. Other tenants' memberships are never touched.
--
--   3. The login lockout lived in `login_attempts` as a non-atomic
--      read-modify-write keyed by (identifier, ip), so concurrent requests
--      under-counted and one IP could never lock a distributed attacker.
--      The counters are now two independent rows per attempt (per-identifier
--      and per-IP) updated with SELECT ... FOR UPDATE inside plpgsql, with
--      self-expiring locks (never permanent) and a cleanup function for
--      stale rows. Customer ("user_login") and administrator ("admin_login")
--      attempts are separate scopes, as are register/bootstrap/password-reset
--      verification throttles.

-- The old (identifier, ip_address) rows used a different key layout than the
-- scope-prefixed keys below; rate-limit data is ephemeral, so start clean.
DELETE FROM public.login_attempts;

-- ---------------------------------------------------------------------------
-- 1. Authentication attempt counters (atomic check / record / reset / cleanup)
-- ---------------------------------------------------------------------------

-- Row layout used by the functions below:
--   identifier row: identifier = <scope> ':' <identifier>, ip_address = '*'
--   ip row:         identifier = <scope> ':ip:' <ip>,       ip_address = <ip>
-- Both rows live in the existing login_attempts table and its
-- (identifier, ip_address) unique constraint.

CREATE OR REPLACE FUNCTION public.check_auth_attempt_allowed(
  p_scope text,
  p_identifier text,
  p_ip text
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_ident_key text := p_scope || ':' || COALESCE(NULLIF(p_identifier, ''), '');
  v_ip_key text := p_scope || ':ip:' || p_ip;
  v_now timestamptz := now();
  v_allowed boolean := true;
  v_retry int := NULL;
  v_locked_until timestamptz;
  v_row record;
BEGIN
  FOR v_row IN
    SELECT identifier, ip_address, locked_until
    FROM public.login_attempts
    WHERE (identifier = v_ident_key AND ip_address = '*')
       OR (identifier = v_ip_key AND ip_address = p_ip)
  LOOP
    IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
      v_allowed := false;
      IF v_retry IS NULL OR extract(epoch FROM (v_row.locked_until - v_now))::int < v_retry THEN
        v_retry := GREATEST(1, extract(epoch FROM (v_row.locked_until - v_now))::int);
      END IF;
    END IF;
  END LOOP;

  RETURN QUERY SELECT jsonb_build_object(
    'allowed', v_allowed,
    'retry_after_seconds', v_retry
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_auth_attempt(
  p_scope text,
  p_identifier text,
  p_ip text,
  p_max_identifier integer,
  p_max_ip integer,
  p_window_seconds integer,
  p_lock_seconds integer
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_now timestamptz := now();
  v_ident_locked boolean := false;
  v_ip_locked boolean := false;
  v_ident_remaining integer := NULL;
  v_ip_remaining integer := NULL;
  v_ident_retry int := NULL;
  v_ip_retry int := NULL;
BEGIN
  IF p_max_identifier > 0 THEN
    SELECT locked, remaining, retry INTO v_ident_locked, v_ident_remaining, v_ident_retry
    FROM public.record_auth_attempt_key(
      p_scope || ':' || COALESCE(NULLIF(p_identifier, ''), ''),
      '*',
      p_max_identifier,
      p_window_seconds,
      p_lock_seconds,
      v_now
    );
  END IF;

  IF p_max_ip > 0 THEN
    SELECT locked, remaining, retry INTO v_ip_locked, v_ip_remaining, v_ip_retry
    FROM public.record_auth_attempt_key(
      p_scope || ':ip:' || p_ip,
      p_ip,
      p_max_ip,
      p_window_seconds,
      p_lock_seconds,
      v_now
    );
  END IF;

  RETURN QUERY SELECT jsonb_build_object(
    'locked', v_ident_locked OR v_ip_locked,
    'identifier_locked', v_ident_locked,
    'ip_locked', v_ip_locked,
    'attempts_remaining_identifier', v_ident_remaining,
    'attempts_remaining_ip', v_ip_remaining,
    'retry_after_seconds', COALESCE(v_ident_retry, v_ip_retry)
  );
END;
$function$;

-- One counter row, locked with FOR UPDATE so concurrent requests serialize
-- instead of reading the same attempt_count. Locks always expire: after
-- p_lock_seconds the row starts a fresh window, so an attacker can never
-- hold a permanent lock over someone else's identifier or their own IP.
CREATE OR REPLACE FUNCTION public.record_auth_attempt_key(
  p_key text,
  p_ip_address text,
  p_max integer,
  p_window_seconds integer,
  p_lock_seconds integer,
  p_now timestamptz
) RETURNS TABLE(locked boolean, remaining integer, retry integer)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_count integer;
  v_first timestamptz;
  v_lock timestamptz;
  v_locked boolean := false;
  v_remaining integer := NULL;
  v_retry integer := NULL;
BEGIN
  INSERT INTO public.login_attempts (identifier, ip_address, attempt_count, first_attempt_at, updated_at)
  VALUES (p_key, p_ip_address, 0, p_now, p_now)
  ON CONFLICT (identifier, ip_address) DO NOTHING;

  SELECT attempt_count, first_attempt_at, locked_until
  INTO v_count, v_first, v_lock
  FROM public.login_attempts
  WHERE identifier = p_key AND ip_address = p_ip_address
  FOR UPDATE;

  IF v_lock IS NOT NULL AND v_lock > p_now THEN
    -- Already locked: freeze the counter so hammering cannot extend it.
    v_locked := true;
    v_retry := GREATEST(1, extract(epoch FROM (v_lock - p_now))::int);
  ELSE
    IF v_lock IS NOT NULL
       OR v_first < p_now - make_interval(secs => p_window_seconds) THEN
      -- Expired lock or expired window: give a fresh set of attempts.
      v_count := 0;
      v_first := p_now;
    END IF;
    v_count := v_count + 1;
    IF v_count >= p_max THEN
      v_locked := true;
      v_lock := p_now + make_interval(secs => p_lock_seconds);
      v_retry := p_lock_seconds;
    ELSE
      v_lock := NULL;
    END IF;
    UPDATE public.login_attempts
    SET attempt_count = v_count,
        first_attempt_at = v_first,
        locked_until = v_lock,
        updated_at = p_now
    WHERE identifier = p_key AND ip_address = p_ip_address;
    v_remaining := GREATEST(0, p_max - v_count);
  END IF;

  RETURN QUERY SELECT v_locked, v_remaining, v_retry;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reset_auth_attempts(
  p_scope text,
  p_identifier text,
  p_ip text
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.login_attempts
  WHERE (identifier = p_scope || ':' || COALESCE(NULLIF(p_identifier, ''), '') AND ip_address = '*')
     OR (identifier = p_scope || ':ip:' || p_ip AND ip_address = p_ip);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN QUERY SELECT jsonb_build_object('deleted', v_deleted);
END;
$function$;

-- Stale rows (expired windows and locks) are pruned by the Worker's
-- every-minute scheduled tick so login_attempts cannot grow without bound.
CREATE OR REPLACE FUNCTION public.cleanup_auth_attempts(
  p_max_age_seconds integer DEFAULT 86400
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.login_attempts
  WHERE updated_at < now() - make_interval(secs => p_max_age_seconds)
    AND (locked_until IS NULL OR locked_until < now());
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN QUERY SELECT jsonb_build_object('deleted', v_deleted);
END;
$function$;

-- Wrong-guess counter for password-recovery codes. The old flow read
-- `attempts`, added one in the Worker and wrote it back, so a concurrent
-- burst of guesses all observed the same value and sailed past the cap.
-- This UPDATE increments only while the row is still live and still under
-- the limit, so concurrent requests serialize on the row lock and the
-- five-attempt policy holds no matter how many arrive at once.
CREATE OR REPLACE FUNCTION public.bump_password_otp_attempt(
  p_id uuid,
  p_max_attempts smallint
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_attempts smallint;
BEGIN
  UPDATE public.password_reset_otps
  SET attempts = attempts + 1
  WHERE id = p_id
    AND consumed_at IS NULL
    AND reset_token_hash IS NULL
    AND expires_at > now()
    AND attempts < p_max_attempts
  RETURNING attempts INTO v_attempts;

  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('bumped', false, 'attempts', NULL::smallint);
  ELSE
    RETURN QUERY SELECT jsonb_build_object('bumped', true, 'attempts', v_attempts);
  END IF;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 2. Atomic customer registration
-- ---------------------------------------------------------------------------

-- Creates user + account + owner membership + primary home + session in one
-- transaction. p_session_token_hash may be NULL (platform-admin provisioning
-- of an owner does not sign the owner in). Any RAISE aborts the transaction,
-- so no partial account can ever exist.
CREATE OR REPLACE FUNCTION public.register_customer_account(
  p_email text,
  p_password_hash text,
  p_full_name text,
  p_timezone text,
  p_default_timezone text,
  p_home_name text,
  p_account_name text,
  p_account_slug text,
  p_session_token_hash text,
  p_ip_address text,
  p_user_agent text,
  p_account_status text DEFAULT 'active'
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_email text := lower(trim(p_email));
  v_user_id uuid;
  v_account_id uuid;
  v_slug text := p_account_slug;
  v_session_id uuid := NULL;
  v_home_id uuid;
  v_home_name text := COALESCE(NULLIF(trim(p_home_name), ''), 'Primary Home');
  v_home_tz text := COALESCE(NULLIF(p_timezone, ''), NULLIF(p_default_timezone, ''), 'UTC');
  v_legacy uuid;
  v_i integer;
BEGIN
  IF v_email IS NULL OR length(v_email) < 3 THEN
    RAISE EXCEPTION 'INVALID_EMAIL';
  END IF;

  -- An active identity already owns this email.
  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE email = v_email AND user_kind = 'customer' AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'EMAIL_ALREADY_REGISTERED';
  END IF;

  -- Legacy soft-deleted identity with the same email. users_email_kind_unique
  -- is unconditional, so the stale row has to go before a fresh signup can be
  -- inserted. Purge every account it still owns (complete the old soft
  -- deletion), but never touch an identity that still belongs to a live
  -- tenant or to the platform-admin staff.
  FOR v_legacy IN
    SELECT id FROM public.users
    WHERE email = v_email AND user_kind = 'customer' AND deleted_at IS NOT NULL
  LOOP
    IF EXISTS (SELECT 1 FROM public.platform_staff WHERE user_id = v_legacy) THEN
      RAISE EXCEPTION 'EMAIL_IN_USE';
    END IF;
    DELETE FROM public.accounts WHERE owner_user_id = v_legacy;
    IF EXISTS (SELECT 1 FROM public.staff WHERE user_id = v_legacy) THEN
      -- Still a member of another (live) account: keep that identity.
      RAISE EXCEPTION 'EMAIL_IN_USE';
    END IF;
    DELETE FROM public.users WHERE id = v_legacy;
  END LOOP;

  INSERT INTO public.users (email, user_kind, password_hash, full_name, status, timezone)
  VALUES (v_email, 'customer', p_password_hash, p_full_name, 'active', p_timezone)
  RETURNING id INTO v_user_id;

  -- Slug collisions get a fresh suffix instead of failing the signup.
  FOR v_i IN 1..5 LOOP
    BEGIN
      INSERT INTO public.accounts (name, slug, owner_user_id, status, paused_at)
      VALUES (
        p_account_name,
        CASE WHEN v_i = 1 THEN v_slug ELSE v_slug || '-' || substr(md5(random()::text || v_i::text), 1, 4) END,
        v_user_id,
        p_account_status,
        CASE WHEN p_account_status = 'paused' THEN now() ELSE NULL END
      )
      RETURNING id INTO v_account_id;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_i = 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  INSERT INTO public.staff (account_id, user_id, role, status)
  VALUES (v_account_id, v_user_id, 'owner', 'active');

  INSERT INTO public.homes (account_id, name, timezone)
  VALUES (v_account_id, v_home_name, v_home_tz)
  RETURNING id INTO v_home_id;

  IF p_session_token_hash IS NOT NULL THEN
    INSERT INTO public.sessions (user_id, active_account_id, session_scope, token_hash, ip_address, user_agent, expires_at)
    VALUES (v_user_id, v_account_id, 'user_console', p_session_token_hash, p_ip_address, p_user_agent, now() + interval '7 days')
    RETURNING id INTO v_session_id;
  END IF;

  RETURN QUERY SELECT jsonb_build_object(
    'user_id', v_user_id,
    'email', v_email,
    'full_name', p_full_name,
    'appearance_preference', 'system',
    'timezone', p_timezone,
    'account_id', v_account_id,
    'account_name', p_account_name,
    'account_slug', v_slug,
    'account_status', p_account_status,
    'staff_role', 'owner',
    'home_id', v_home_id,
    'session_id', v_session_id
  );
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3. One account purge shared by customer deletion and admin deletion
-- ---------------------------------------------------------------------------

-- Hard-deletes one customer account and everything it owns, then decides the
-- fate of every user who had a membership in it:
--   * platform admins, users with any remaining membership, and users who
--     still own another account keep their identity;
--   * otherwise the identity (and any legacy soft-deleted accounts it still
--     owns) is permanently removed, freeing the email for re-registration.
-- Global data (board_profiles, firmware_releases, project_templates,
-- platform_settings) is never touched.
CREATE OR REPLACE FUNCTION public.purge_customer_account(p_account_id uuid)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_owner uuid;
  v_members uuid[];
  v_uid uuid;
  v_deleted uuid[] := '{}';
  v_preserved uuid[] := '{}';
BEGIN
  SELECT owner_user_id INTO v_owner
  FROM public.accounts
  WHERE id = p_account_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_FOUND';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT user_id), '{}') INTO v_members
  FROM public.staff
  WHERE account_id = p_account_id;

  IF v_owner IS NOT NULL AND NOT (v_owner = ANY (v_members)) THEN
    v_members := array_append(v_members, v_owner);
  END IF;

  -- Sessions bound to this account would only be SET NULL by the cascade;
  -- they must disappear so the account cannot be switched back into.
  DELETE FROM public.sessions WHERE active_account_id = p_account_id;

  -- physical_sensor_instances has an account_id column but no FK, so the
  -- cascade cannot see it; delete it explicitly to avoid orphan rows.
  DELETE FROM public.physical_sensor_instances WHERE account_id = p_account_id;

  -- Cascades every account-owned table (homes, rooms, boards, devices,
  -- switches, sensors, sensor_readings, automations, projects + attendance,
  -- staff, invitations, activity_logs, notifications, mqtt credentials,
  -- realtime web sessions, recovery records, planner plans, custom board
  -- profiles, firmware update history, water-tank calibrations, ...).
  DELETE FROM public.accounts WHERE id = p_account_id;

  FOREACH v_uid IN ARRAY v_members LOOP
    IF EXISTS (SELECT 1 FROM public.platform_staff WHERE user_id = v_uid) THEN
      v_preserved := array_append(v_preserved, v_uid);
    ELSIF EXISTS (SELECT 1 FROM public.staff WHERE user_id = v_uid) THEN
      -- Membership in another account: preserve identity and that tenant.
      v_preserved := array_append(v_preserved, v_uid);
    ELSIF EXISTS (SELECT 1 FROM public.accounts WHERE owner_user_id = v_uid) THEN
      v_preserved := array_append(v_preserved, v_uid);
    ELSE
      -- Complete any legacy soft-deleted accounts this user still owns,
      -- then remove the identity: sessions, OTPs, realtime credentials,
      -- notification state and memberships all cascade with it.
      DELETE FROM public.accounts WHERE owner_user_id = v_uid;
      DELETE FROM public.users WHERE id = v_uid;
      v_deleted := array_append(v_deleted, v_uid);
    END IF;
  END LOOP;

  RETURN QUERY SELECT jsonb_build_object(
    'account_id', p_account_id,
    'deleted_users', to_jsonb(v_deleted),
    'preserved_users', to_jsonb(v_preserved)
  );
END;
$function$;
