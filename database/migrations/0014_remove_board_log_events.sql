-- 0014: Remove the per-board live Log storage.
--
-- The per-board live Log feature was removed from HomecoreOS. Its dedicated
-- table and its two housekeeping functions existed only to serve it, so they
-- are dropped here. Nothing else references them:
--
--   * the user-facing Activity Log lives in `activity_logs` and is untouched;
--   * board health, heartbeat, MQTT/ESP-NOW routing and OTA state live on
--     `board_instances` and are untouched;
--   * USB flashing is a browser-side Web Serial flow and never used this table.
--
-- There is no retention job left to run, so the functions are removed with the
-- table instead of being left behind as dead schema.

DROP FUNCTION IF EXISTS public.trim_board_log_events(integer);
DROP FUNCTION IF EXISTS public.prune_board_log_events(integer, uuid);

DROP TABLE IF EXISTS public.board_log_events;
