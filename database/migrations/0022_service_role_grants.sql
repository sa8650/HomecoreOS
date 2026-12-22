-- 0022: explicit table privileges for the Worker's database role.
--
-- Root cause of "The recovery code could not be created.": tables created by
-- migrations 0004-0012 and 0020 (password_reset_otps, realtime_web_sessions,
-- recovery_sessions, recovery_events, physical_sensor_instances,
-- board_binding_challenges, board_log_events, water_tank_calibrations)
-- never received the `service_role` grant that 0001 issues for the tables
-- that existed at the time and that 0013/0017 issue only for their own new
-- tables. On the deployed database those tables are owned by `postgres`
-- alone, so every PostgREST write from the Worker fails with
-- 42501 permission denied — which the password-reset route surfaced as
-- "The recovery code could not be created." (HTTP 500).
--
-- In local test databases the `service_role` role does not exist, the guard
-- skips, and tests run as the superuser owner — which is why the gap never
-- showed up in CI. Re-run the blanket grant (matching the 0001 convention)
-- and add default privileges so a future migration that forgets its own
-- GRANT block cannot reproduce the outage.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON ALL TABLES IN SCHEMA public
      TO service_role;
    GRANT USAGE, SELECT, UPDATE
      ON ALL SEQUENCES IN SCHEMA public
      TO service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO service_role;
  END IF;
END $$;
