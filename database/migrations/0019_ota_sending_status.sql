-- =============================================================================
-- Migration 0019: explicit `sending` phase for OTA update history
-- =============================================================================
-- The OTA progress pipeline reports seven operator-facing stages:
-- Preparing → Sending → Downloading → Verifying → Installing → Rebooting →
-- Completed. `pending` only meant "row created"; there was no state for
-- "command published to the reader, waiting for the device to acknowledge",
-- so the dashboard could not tell a queued job from one the MQTT broker had
-- already accepted. `sending` fills that gap between the Worker publishing
-- `<prefix>/ota/cmd` and the device answering with its first
-- `downloading` progress report.
--
-- Idempotent: safe to replay onto an existing database.
-- =============================================================================

ALTER TABLE public.firmware_update_history
  DROP CONSTRAINT IF EXISTS firmware_update_history_status_check;

ALTER TABLE public.firmware_update_history
  ADD CONSTRAINT firmware_update_history_status_check CHECK (
    status = ANY (
      ARRAY[
        'pending'::text,
        'sending'::text,
        'downloading'::text,
        'flashing'::text,
        'verifying'::text,
        'rebooting'::text,
        'succeeded'::text,
        'rolled_back'::text,
        'failed'::text,
        'cancelled'::text
      ]
    )
  );
