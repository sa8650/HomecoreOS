-- =============================================================================
-- Migration 0018: Attendly association-first live enrollment
-- =============================================================================
-- Live card enrollment no longer binds a user when the session starts. The
-- board tap only *detects* the UID (the reader is authenticated and online);
-- the dashboard then associates the detected UID with a user through
-- POST /attendly/enrollments/:sessionId/save. The session therefore carries
-- NULL `employee_id` until that explicit save, so the column must accept NULL.
--
-- Existing rows are unaffected: they already carry the user they were created
-- with, and completed/cancelled sessions keep that history.
-- =============================================================================

ALTER TABLE public.project_rfid_enrollments
  ALTER COLUMN employee_id DROP NOT NULL;
