-- Pairing-failure diagnostics + ESP32-H2 deprecation.
--
-- Two independent, additive changes. Neither deletes a row, drops a column, or
-- rewrites history.
--
--   1. `board_instances.pairing_diagnostics` stores the *sanitized* reason a
--      board could not finish pairing (claim refused, broker credential
--      rejected, backend unreachable), as reported by the board itself in its
--      heartbeat. Before this, the Worker knew only "not paired": the stage, the
--      HTTP status and the board's own explanation were lost, which is exactly
--      the information a user needs in order to know whether to generate a new
--      code, fix Wi-Fi, or ask an administrator about the broker.
--
--      Only non-secret tokens are stored (a stage name, the Worker's `reason`
--      token, an HTTP status, a human sentence that the Worker itself produced,
--      a peripheral error tag). No pairing code, MQTT password, device API token
--      or Wi-Fi password can reach this column: the firmware does not send them
--      in the heartbeat and the Worker truncates/whitelists what it accepts.
--
--   2. ESP32-H2 is deprecated as a *purchasable/installable* board. The chip has
--      no Wi-Fi radio, so it can never run the Smart Things controller role or
--      the Attendly (HomecoreOS-Access) firmware, and it has been excluded from
--      Attendly since the beginning. Offering it in the catalog produced dead
--      ends: a board record could be created for hardware that can never pair.
--
--      The row is deliberately KEPT (`deleted_at` stays NULL, the id and every
--      foreign key stay valid) and only its availability changes, so existing
--      board records, projects, firmware history and audit trails keep resolving
--      their profile. `firmware_status` moves from `catalog_only` to
--      `unsupported`, which is an allowed value of the existing CHECK
--      constraint. ESP32-H21 and every other chip family are untouched.

-- ---------------------------------------------------------------------------
-- 1. Pairing diagnostics reported by the board
-- ---------------------------------------------------------------------------
ALTER TABLE public.board_instances
  ADD COLUMN IF NOT EXISTS pairing_diagnostics jsonb;

COMMENT ON COLUMN public.board_instances.pairing_diagnostics IS
  'Sanitized pairing/pairing-verification failure reported in the device heartbeat: '
  '{stage, reason, httpStatus, message, firmwareMessage, mqttError, codeCleared, attempts, at}. '
  'Never contains a pairing code, MQTT password, device API token or Wi-Fi password.';

COMMENT ON COLUMN public.board_instances.last_error IS
  'Short human-readable fault shown to the user. Pairing stages live in pairing_diagnostics.';

-- Lookups for "which boards are failing pairing right now" (support + admin).
CREATE INDEX IF NOT EXISTS idx_board_instances_pairing_failing
  ON public.board_instances (account_id, last_heartbeat_at DESC)
  WHERE pairing_diagnostics IS NOT NULL;

-- Running-health facts that are too volatile for a column each: the minimum
-- heap since boot (a leak shows up as a falling floor), the reset reason (a
-- brownout loop is a power fault, not a firmware bug), the supervision task's
-- remaining stack, and the first peripheral error (e.g. an absent MFRC522).
-- Together they answer "why is this board hot / rebooting / silent" from the
-- console, without a serial cable.
ALTER TABLE public.board_instances
  ADD COLUMN IF NOT EXISTS health_telemetry jsonb;

COMMENT ON COLUMN public.board_instances.health_telemetry IS
  'Volatile board health reported in the heartbeat: '
  '{minFreeHeapBytes, resetReason, stackHighWaterBytes, peripheralError, at}.';

-- ---------------------------------------------------------------------------
-- 2. ESP32-H2 is no longer offered (history preserved)
-- ---------------------------------------------------------------------------
UPDATE public.board_profiles
SET
  is_available = false,
  firmware_status = 'unsupported',
  connectivity_note = COALESCE(connectivity_note || ' ', '') ||
    'Deprecated: the ESP32-H2 has no Wi-Fi radio and cannot run Smart Things controller '
    'firmware or the Attendly (HomecoreOS-Access) firmware. Existing board records and '
    'history are preserved; choose a Wi-Fi-capable board for new installations.'
WHERE slug = 'esp32-h2-devkitm-1'
  AND (is_available IS DISTINCT FROM false OR firmware_status IS DISTINCT FROM 'unsupported');

-- A catalogue sync must not silently publish it again: the sync path only ever
-- writes `is_available` from a verified source, and a re-published H2 would put
-- an unusable board back in front of users. Re-assert the deprecation after any
-- update to that row, whoever makes it.
CREATE OR REPLACE FUNCTION public.enforce_deprecated_board_profiles()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.slug = 'esp32-h2-devkitm-1' THEN
    NEW.is_available := false;
    IF NEW.firmware_status IS DISTINCT FROM 'unsupported' THEN
      NEW.firmware_status := 'unsupported';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_board_profiles_deprecated ON public.board_profiles;
CREATE TRIGGER trg_board_profiles_deprecated
  BEFORE INSERT OR UPDATE ON public.board_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_deprecated_board_profiles();
