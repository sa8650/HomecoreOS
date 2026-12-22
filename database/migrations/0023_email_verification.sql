-- 0023: email verification for customer accounts.
--
-- A customer who self-registers now gets a user + account immediately but no
-- session: `users.email_verified_at` stays NULL until a one-time six-digit
-- code (hashed at rest, ten-minute expiry, five attempts, single use) has
-- been confirmed through the dedicated `email_verification_otps` challenge
-- table. Login for an unverified identity issues the same challenge instead
-- of a session cookie, and `resolve_user_session_context` refuses to resolve
-- a session for an identity that was never verified — so no authentication
-- route can hand a session to an unverified user.
--
-- Existing identities are backfilled as verified (they could already sign
-- in), so nothing changes for current users, invitations, account switching
-- or password changes. Platform-admin authentication is untouched.
--
-- Password recovery keeps its own table (password_reset_otps): the two
-- purposes must never share codes.

-- ---------------------------------------------------------------------------
-- 1. Verification state on the identity
-- ---------------------------------------------------------------------------

ALTER TABLE public.users
  ADD COLUMN email_verified_at timestamp with time zone;

-- Everyone who could already sign in keeps working: treat history as verified.
UPDATE public.users
SET email_verified_at = COALESCE(created_at, now())
WHERE email_verified_at IS NULL;

-- New rows default to verified; the registration RPC overrides this with
-- NULL for self-service sign-ups (admin-provisioned owners stay verified).
ALTER TABLE public.users
  ALTER COLUMN email_verified_at SET DEFAULT now();

COMMENT ON COLUMN public.users.email_verified_at IS
  'When the owner confirmed control of the address. NULL = unverified: no session can be created or resolved for the identity.';

-- ---------------------------------------------------------------------------
-- 2. Dedicated verification challenge (never mixed with password reset)
-- ---------------------------------------------------------------------------

CREATE TABLE public.email_verification_otps (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL,
  email text NOT NULL,
  purpose text NOT NULL,
  otp_hash text NOT NULL,
  attempts smallint DEFAULT 0 NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  consumed_at timestamp with time zone,
  request_ip text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT email_verification_otps_pkey PRIMARY KEY (id),
  CONSTRAINT email_verification_otps_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
  CONSTRAINT email_verification_otps_attempts_check CHECK (((attempts >= 0) AND (attempts <= 10))),
  CONSTRAINT email_verification_otps_email_check CHECK (((char_length(email) >= 3) AND (char_length(email) <= 200))),
  CONSTRAINT email_verification_otps_purpose_check CHECK ((purpose = ANY (ARRAY['registration'::text, 'login'::text])))
);

CREATE INDEX idx_email_verification_otps_user
  ON public.email_verification_otps USING btree (user_id, purpose, created_at DESC);

CREATE INDEX idx_email_verification_otps_email
  ON public.email_verification_otps USING btree (email, purpose, created_at DESC);

COMMENT ON TABLE public.email_verification_otps IS
  'One-time six-digit email-verification codes, bound to a user and a purpose (registration or login). Hashed at rest; password reset uses password_reset_otps instead.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.email_verification_otps TO service_role;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Atomic attempt counter for a challenge row
-- ---------------------------------------------------------------------------

-- PostgREST cannot express `attempts = attempts + 1`, and a read-modify-write
-- in the Worker would lose guesses under concurrency. Mirrors
-- bump_password_otp_attempt from 0021.
DROP FUNCTION IF EXISTS public.update_password_reset_attempt(uuid, smallint, smallint);

CREATE OR REPLACE FUNCTION public.bump_email_otp_attempt(
  p_id uuid,
  p_max_attempts smallint
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_attempts smallint;
BEGIN
  UPDATE public.email_verification_otps
  SET attempts = attempts + 1
  WHERE id = p_id
    AND consumed_at IS NULL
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

DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.bump_email_otp_attempt(uuid, smallint) FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.bump_email_otp_attempt(uuid, smallint) TO service_role;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Registration: create the identity unverified unless told otherwise
-- ---------------------------------------------------------------------------

-- Appends p_email_verified_at (default now(), so the admin-provisioning
-- caller keeps its behaviour); self-registration passes NULL explicitly.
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
  p_account_status text DEFAULT 'active',
  p_email_verified_at timestamptz DEFAULT now()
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

  INSERT INTO public.users (email, user_kind, password_hash, full_name, status, timezone, email_verified_at)
  VALUES (v_email, 'customer', p_password_hash, p_full_name, 'active', p_timezone, p_email_verified_at)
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
-- 5. Session resolution refuses unverified identities (middleware gate)
-- ---------------------------------------------------------------------------

-- Same contract as 0001, plus one predicate: an identity that never
-- confirmed its address cannot resolve a session, even if a session row
-- somehow exists. Enforced in the Worker's session path, not in React.
CREATE OR REPLACE FUNCTION public.resolve_user_session_context(p_token_hash text)
 RETURNS TABLE(session_id uuid, user_id uuid, email text, full_name text, appearance_preference text, timezone text, account_id uuid, account_name text, account_slug text, account_status text, staff_id uuid, staff_role text)
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_session_id UUID;
  v_user_id UUID;
  v_active_account_id UUID;
  v_last_seen_at TIMESTAMPTZ;
  v_email TEXT;
  v_full_name TEXT;
  v_appearance TEXT;
  v_timezone TEXT;
  v_account_id UUID;
  v_account_name TEXT;
  v_account_slug TEXT;
  v_account_status TEXT;
  v_staff_id UUID;
  v_staff_role TEXT;
BEGIN
  SELECT s.id, s.user_id, s.active_account_id, s.last_seen_at
  INTO v_session_id, v_user_id, v_active_account_id, v_last_seen_at
  FROM public.sessions s
  WHERE s.token_hash = p_token_hash
    AND s.session_scope = 'user_console'
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT u.email, u.full_name, u.appearance_preference, u.timezone
  INTO v_email, v_full_name, v_appearance, v_timezone
  FROM public.users u
  WHERE u.id = v_user_id
    AND u.user_kind = 'customer'
    AND u.status = 'active'
    AND u.deleted_at IS NULL
    AND u.email_verified_at IS NOT NULL
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT st.id, st.role, a.id, a.name, a.slug, a.status
  INTO v_staff_id, v_staff_role, v_account_id, v_account_name, v_account_slug, v_account_status
  FROM public.staff st
  JOIN public.accounts a ON a.id = st.account_id
  WHERE st.user_id = v_user_id
    AND st.status = 'active'
    AND a.deleted_at IS NULL
  ORDER BY (v_active_account_id IS NOT NULL AND st.account_id = v_active_account_id) DESC,
           st.created_at ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Throttle last_seen_at writes to once per 5 minutes to avoid write amplification on hot reads
  IF v_last_seen_at IS NULL OR v_last_seen_at < now() - INTERVAL '5 minutes' THEN
    UPDATE public.sessions
    SET last_seen_at = now()
    WHERE id = v_session_id;
  END IF;

  RETURN QUERY SELECT
    v_session_id,
    v_user_id,
    v_email,
    v_full_name,
    v_appearance,
    v_timezone,
    v_account_id,
    v_account_name,
    v_account_slug,
    v_account_status,
    v_staff_id,
    v_staff_role;
END;
$function$;
