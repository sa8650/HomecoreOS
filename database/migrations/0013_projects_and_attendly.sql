-- =============================================================================
-- Migration 0013: Reusable Hardware Projects Platform & Attendly (HomecoreOS-Access)
-- =============================================================================
-- Introduces:
--   1. Firmware family isolation (`homecoreos` vs `homecoreos-access`) on
--      `firmware_releases` and `board_instances`.
--   2. Board purpose scoping (`smart_home` vs `project`) on `board_instances`
--      so dedicated project terminals never pollute Controller/Node smart-home
--      device tables while reusing HomecoreOS pairing, TLS MQTT, OTA, recovery,
--      and live board logging infrastructure.
--   3. Reusable `project_templates`, `projects`, `project_board_assignments`,
--      and `project_events` tables.
--   4. Attendly cloud-authoritative tables: `project_employees`,
--      `project_rfid_cards`, `project_rfid_enrollments`,
--      `project_attendance_records`, and `project_attendance_events` (with
--      DB-enforced `event_id` idempotency and active-card uniqueness).
-- =============================================================================

-- 1. Extend firmware_releases for dedicated project firmware families
ALTER TABLE public.firmware_releases
  ADD COLUMN IF NOT EXISTS firmware_family text DEFAULT 'homecoreos'::text NOT NULL,
  ADD COLUMN IF NOT EXISTS project_template_slug text;

ALTER TABLE public.firmware_releases
  DROP CONSTRAINT IF EXISTS firmware_releases_firmware_family_check;

ALTER TABLE public.firmware_releases
  ADD CONSTRAINT firmware_releases_firmware_family_check
  CHECK ((firmware_family = ANY (ARRAY['homecoreos'::text, 'homecoreos-access'::text])));

CREATE INDEX IF NOT EXISTS idx_firmware_releases_family_status
  ON public.firmware_releases USING btree (firmware_family, status, published_at DESC)
  WHERE (deleted_at IS NULL);

-- 2. Extend board_instances with board_purpose and reported_firmware_family
ALTER TABLE public.board_instances
  ADD COLUMN IF NOT EXISTS board_purpose text DEFAULT 'smart_home'::text NOT NULL,
  ADD COLUMN IF NOT EXISTS reported_firmware_family text;

ALTER TABLE public.board_instances
  DROP CONSTRAINT IF EXISTS board_instances_board_purpose_check;

ALTER TABLE public.board_instances
  ADD CONSTRAINT board_instances_board_purpose_check
  CHECK ((board_purpose = ANY (ARRAY['smart_home'::text, 'project'::text])));

CREATE INDEX IF NOT EXISTS idx_board_instances_account_purpose
  ON public.board_instances USING btree (account_id, board_purpose)
  WHERE (deleted_at IS NULL);

-- 3. Allow 'project' category in account activity_logs
ALTER TABLE public.activity_logs
  DROP CONSTRAINT IF EXISTS activity_logs_category_check;

ALTER TABLE public.activity_logs
  ADD CONSTRAINT activity_logs_category_check
  CHECK ((category = ANY (ARRAY[
    'controller'::text,
    'device'::text,
    'switch'::text,
    'sensor'::text,
    'pairing'::text,
    'firmware'::text,
    'account'::text,
    'staff'::text,
    'automation'::text,
    'admin'::text,
    'security'::text,
    'project'::text
  ])));

-- 4. Reusable Project Templates catalog
CREATE TABLE public.project_templates (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  slug text NOT NULL,
  name text NOT NULL,
  tagline text DEFAULT ''::text NOT NULL,
  category text NOT NULL,
  difficulty text DEFAULT 'Beginner–Intermediate'::text NOT NULL,
  short_description text NOT NULL,
  firmware_family text NOT NULL,
  min_firmware_version text DEFAULT '1.0.0'::text NOT NULL,
  is_published boolean DEFAULT true NOT NULL,
  template_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_templates_pkey PRIMARY KEY (id),
  CONSTRAINT project_templates_slug_key UNIQUE (slug),
  CONSTRAINT project_templates_firmware_family_check CHECK ((firmware_family = ANY (ARRAY['homecoreos'::text, 'homecoreos-access'::text])))
);

CREATE TRIGGER trg_project_templates_updated_at
  BEFORE UPDATE ON public.project_templates
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

INSERT INTO public.project_templates (
  id,
  slug,
  name,
  tagline,
  category,
  difficulty,
  short_description,
  firmware_family,
  min_firmware_version,
  is_published,
  template_metadata
) VALUES (
  'a11e0d11-7e00-4a11-8001-000000000001'::uuid,
  'attendly',
  'Attendly',
  'RFID Attendance Management System',
  'access_attendance',
  'Beginner–Intermediate',
  'Cloud-authoritative RFID employee attendance terminal powered by ESP32, RC522, buzzer feedback, optional OLED/LCD status display, and HomecoreOS-Access firmware.',
  'homecoreos-access',
  '1.0.0',
  true,
  '{"excludedChipFamilies":["esp8266","esp32h2","esp32h21","esp32h4","esp32p4"],"defaultProjectName":"Attendly"}'::jsonb
) ON CONFLICT (slug) DO NOTHING;

-- 5. User Projects (permanent hardware-independent project identity)
CREATE TABLE public.projects (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  home_id uuid,
  template_id uuid NOT NULL,
  template_slug text NOT NULL,
  name text NOT NULL,
  status text DEFAULT 'setup_in_progress'::text NOT NULL,
  setup_step integer DEFAULT 1 NOT NULL,
  setup_completed_at timestamp with time zone,
  selected_board_profile_id uuid,
  selected_board_slug text,
  board_instance_id uuid,
  pending_replacement_board_id uuid,
  installed_firmware_version text,
  firmware_install_status text DEFAULT 'pending'::text NOT NULL,
  firmware_install_method text,
  pin_config jsonb DEFAULT '{}'::jsonb NOT NULL,
  display_type text DEFAULT 'none'::text NOT NULL,
  component_checklist jsonb DEFAULT '{}'::jsonb NOT NULL,
  assembly_checklist jsonb DEFAULT '{}'::jsonb NOT NULL,
  hardware_test_status text DEFAULT 'untested'::text NOT NULL,
  hardware_tested_at timestamp with time zone,
  timezone text DEFAULT 'UTC'::text NOT NULL,
  settings jsonb DEFAULT '{}'::jsonb NOT NULL,
  last_activity_at timestamp with time zone DEFAULT now() NOT NULL,
  created_by uuid,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  deleted_at timestamp with time zone,
  CONSTRAINT projects_pkey PRIMARY KEY (id),
  CONSTRAINT projects_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT projects_home_id_fkey FOREIGN KEY (home_id) REFERENCES public.homes(id) ON DELETE SET NULL,
  CONSTRAINT projects_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.project_templates(id) ON DELETE RESTRICT,
  CONSTRAINT projects_selected_board_profile_id_fkey FOREIGN KEY (selected_board_profile_id) REFERENCES public.board_profiles(id) ON DELETE SET NULL,
  CONSTRAINT projects_board_instance_id_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT projects_pending_replacement_board_id_fkey FOREIGN KEY (pending_replacement_board_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT projects_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT projects_status_check CHECK ((status = ANY (ARRAY['setup_in_progress'::text, 'active'::text, 'paused'::text]))),
  CONSTRAINT projects_setup_step_check CHECK (((setup_step >= 1) AND (setup_step <= 7))),
  CONSTRAINT projects_display_type_check CHECK ((display_type = ANY (ARRAY['none'::text, 'ssd1306_oled'::text, 'hd44780_i2c'::text]))),
  CONSTRAINT projects_firmware_install_status_check CHECK ((firmware_install_status = ANY (ARRAY['pending'::text, 'flashing'::text, 'installed'::text, 'failed'::text]))),
  CONSTRAINT projects_hardware_test_status_check CHECK ((hardware_test_status = ANY (ARRAY['untested'::text, 'pending'::text, 'passed'::text, 'failed'::text])))
);

CREATE INDEX idx_projects_account_active
  ON public.projects USING btree (account_id, updated_at DESC)
  WHERE (deleted_at IS NULL);

CREATE UNIQUE INDEX idx_projects_unique_assigned_board
  ON public.projects USING btree (board_instance_id)
  WHERE ((deleted_at IS NULL) AND (board_instance_id IS NOT NULL));

CREATE TRIGGER trg_projects_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 6. Project Board Assignment History & Single-Active-Board Guard
CREATE TABLE public.project_board_assignments (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  board_instance_id uuid NOT NULL,
  board_profile_id uuid,
  board_slug text,
  firmware_version text,
  status text DEFAULT 'provisioning'::text NOT NULL,
  assigned_at timestamp with time zone DEFAULT now() NOT NULL,
  activated_at timestamp with time zone,
  revoked_at timestamp with time zone,
  revoked_reason text,
  assigned_by uuid,
  CONSTRAINT project_board_assignments_pkey PRIMARY KEY (id),
  CONSTRAINT project_board_assignments_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_board_assignments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_board_assignments_board_instance_id_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE CASCADE,
  CONSTRAINT project_board_assignments_board_profile_id_fkey FOREIGN KEY (board_profile_id) REFERENCES public.board_profiles(id) ON DELETE SET NULL,
  CONSTRAINT project_board_assignments_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_board_assignments_status_check CHECK ((status = ANY (ARRAY['provisioning'::text, 'active'::text, 'replaced'::text, 'revoked'::text])))
);

CREATE UNIQUE INDEX idx_project_board_assignments_one_active
  ON public.project_board_assignments USING btree (project_id)
  WHERE (status = 'active'::text);

CREATE INDEX idx_project_board_assignments_board
  ON public.project_board_assignments USING btree (board_instance_id, status);

-- 7. Attendly Employees (zero employee PII ever stored on ESP32)
CREATE TABLE public.project_employees (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  employee_code text NOT NULL,
  full_name text NOT NULL,
  email text,
  phone text,
  department text,
  designation text,
  status text DEFAULT 'active'::text NOT NULL,
  notes text,
  created_by uuid,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  deleted_at timestamp with time zone,
  CONSTRAINT project_employees_pkey PRIMARY KEY (id),
  CONSTRAINT project_employees_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_employees_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_employees_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_employees_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text])))
);

CREATE UNIQUE INDEX idx_project_employees_unique_code
  ON public.project_employees USING btree (project_id, lower(employee_code))
  WHERE (deleted_at IS NULL);

CREATE INDEX idx_project_employees_project_lookup
  ON public.project_employees USING btree (account_id, project_id, status, full_name)
  WHERE (deleted_at IS NULL);

CREATE TRIGGER trg_project_employees_updated_at
  BEFORE UPDATE ON public.project_employees
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 8. Attendly RFID Cards (extensible card_tech metadata, duplicate protection)
CREATE TABLE public.project_rfid_cards (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  employee_id uuid,
  card_uid text NOT NULL,
  card_label text,
  card_tech text DEFAULT 'iso14443a_uid'::text NOT NULL,
  status text DEFAULT 'active'::text NOT NULL,
  registered_via_board_id uuid,
  replaced_by_card_id uuid,
  last_scanned_at timestamp with time zone,
  deactivated_at timestamp with time zone,
  created_by uuid,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  deleted_at timestamp with time zone,
  CONSTRAINT project_rfid_cards_pkey PRIMARY KEY (id),
  CONSTRAINT project_rfid_cards_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_cards_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_cards_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.project_employees(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_cards_registered_via_board_id_fkey FOREIGN KEY (registered_via_board_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_cards_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_cards_status_check CHECK ((status = ANY (ARRAY['active'::text, 'deactivated'::text, 'lost'::text, 'replaced'::text]))),
  CONSTRAINT project_rfid_cards_tech_check CHECK ((card_tech = ANY (ARRAY['iso14443a_uid'::text, 'mifare_classic_uid'::text, 'ntag_uid'::text, 'desfire_aes_future'::text])))
);

CREATE UNIQUE INDEX idx_project_rfid_unique_active_uid
  ON public.project_rfid_cards USING btree (project_id, card_uid)
  WHERE ((deleted_at IS NULL) AND (status = 'active'::text));

CREATE UNIQUE INDEX idx_project_rfid_one_active_per_employee
  ON public.project_rfid_cards USING btree (project_id, employee_id)
  WHERE ((deleted_at IS NULL) AND (status = 'active'::text) AND (employee_id IS NOT NULL));

CREATE INDEX idx_project_rfid_project_lookup
  ON public.project_rfid_cards USING btree (account_id, project_id, status, created_at DESC)
  WHERE (deleted_at IS NULL);

CREATE TRIGGER trg_project_rfid_cards_updated_at
  BEFORE UPDATE ON public.project_rfid_cards
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 9. Live RFID Enrollment Sessions (board-scan-to-employee association flow)
CREATE TABLE public.project_rfid_enrollments (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  board_instance_id uuid NOT NULL,
  replace_card_id uuid,
  card_label text,
  status text DEFAULT 'awaiting_scan'::text NOT NULL,
  scanned_card_uid text,
  registered_card_id uuid,
  error_message text,
  requested_by uuid,
  expires_at timestamp with time zone NOT NULL,
  completed_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_rfid_enrollments_pkey PRIMARY KEY (id),
  CONSTRAINT project_rfid_enrollments_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_enrollments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_enrollments_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.project_employees(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_enrollments_board_instance_id_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE CASCADE,
  CONSTRAINT project_rfid_enrollments_replace_card_id_fkey FOREIGN KEY (replace_card_id) REFERENCES public.project_rfid_cards(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_enrollments_registered_card_id_fkey FOREIGN KEY (registered_card_id) REFERENCES public.project_rfid_cards(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_enrollments_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_rfid_enrollments_status_check CHECK ((status = ANY (ARRAY['awaiting_scan'::text, 'completed'::text, 'conflict'::text, 'cancelled'::text, 'expired'::text])))
);

CREATE INDEX idx_project_rfid_enrollments_active
  ON public.project_rfid_enrollments USING btree (project_id, status, expires_at DESC);

-- 10. Daily Authoritative Attendance Records
CREATE TABLE public.project_attendance_records (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  attendance_date text NOT NULL,
  status text NOT NULL,
  first_check_in_at timestamp with time zone NOT NULL,
  last_check_out_at timestamp with time zone,
  check_in_card_uid text,
  check_out_card_uid text,
  check_in_board_id uuid,
  check_out_board_id uuid,
  late_minutes integer DEFAULT 0 NOT NULL,
  early_departure boolean DEFAULT false NOT NULL,
  worked_minutes integer DEFAULT 0 NOT NULL,
  scan_count integer DEFAULT 1 NOT NULL,
  notes text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_attendance_records_pkey PRIMARY KEY (id),
  CONSTRAINT project_attendance_records_unique_day UNIQUE (project_id, employee_id, attendance_date),
  CONSTRAINT project_attendance_records_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_records_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_records_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.project_employees(id) ON DELETE RESTRICT,
  CONSTRAINT project_attendance_records_check_in_board_id_fkey FOREIGN KEY (check_in_board_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_records_check_out_board_id_fkey FOREIGN KEY (check_out_board_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_records_status_check CHECK ((status = ANY (ARRAY['present'::text, 'late'::text, 'checked_out'::text, 'absent'::text])))
);

CREATE INDEX idx_project_attendance_records_date
  ON public.project_attendance_records USING btree (account_id, project_id, attendance_date DESC, first_check_in_at DESC);

CREATE INDEX idx_project_attendance_records_employee
  ON public.project_attendance_records USING btree (project_id, employee_id, attendance_date DESC);

CREATE TRIGGER trg_project_attendance_records_updated_at
  BEFORE UPDATE ON public.project_attendance_records
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 11. Immutable Attendance Scan & Idempotency Ledger
CREATE TABLE public.project_attendance_events (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  board_instance_id uuid,
  employee_id uuid,
  card_id uuid,
  attendance_record_id uuid,
  event_id text NOT NULL,
  card_uid text NOT NULL,
  card_tech text DEFAULT 'iso14443a_uid'::text NOT NULL,
  event_type text NOT NULL,
  accepted boolean NOT NULL,
  rejection_reason text,
  response_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
  server_received_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_attendance_events_pkey PRIMARY KEY (id),
  CONSTRAINT project_attendance_events_idempotent UNIQUE (project_id, event_id),
  CONSTRAINT project_attendance_events_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_events_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_attendance_events_board_instance_id_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_events_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.project_employees(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_events_card_id_fkey FOREIGN KEY (card_id) REFERENCES public.project_rfid_cards(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_events_attendance_record_id_fkey FOREIGN KEY (attendance_record_id) REFERENCES public.project_attendance_records(id) ON DELETE SET NULL,
  CONSTRAINT project_attendance_events_type_check CHECK ((event_type = ANY (ARRAY[
    'check_in'::text,
    'late_check_in'::text,
    'check_out'::text,
    'enrolled'::text,
    'duplicate_debounced'::text,
    'rejected_unregistered'::text,
    'rejected_inactive_card'::text,
    'rejected_inactive_employee'::text,
    'rejected_policy'::text
  ])))
);

CREATE INDEX idx_project_attendance_events_recent
  ON public.project_attendance_events USING btree (account_id, project_id, server_received_at DESC);

CREATE INDEX idx_project_attendance_events_card_debounce
  ON public.project_attendance_events USING btree (project_id, card_uid, server_received_at DESC);

-- 12. Project Operational & Audit Log
CREATE TABLE public.project_events (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  account_id uuid NOT NULL,
  project_id uuid NOT NULL,
  board_instance_id uuid,
  actor_user_id uuid,
  category text NOT NULL,
  action text NOT NULL,
  severity text DEFAULT 'info'::text NOT NULL,
  summary text NOT NULL,
  metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT project_events_pkey PRIMARY KEY (id),
  CONSTRAINT project_events_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT project_events_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  CONSTRAINT project_events_board_instance_id_fkey FOREIGN KEY (board_instance_id) REFERENCES public.board_instances(id) ON DELETE SET NULL,
  CONSTRAINT project_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT project_events_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warn'::text, 'error'::text])))
);

CREATE INDEX idx_project_events_timeline
  ON public.project_events USING btree (account_id, project_id, created_at DESC);

-- 13. Privileges for PostgREST service_role (matching 0001..0012 convention)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.project_templates TO service_role;
    GRANT ALL ON TABLE public.projects TO service_role;
    GRANT ALL ON TABLE public.project_board_assignments TO service_role;
    GRANT ALL ON TABLE public.project_employees TO service_role;
    GRANT ALL ON TABLE public.project_rfid_cards TO service_role;
    GRANT ALL ON TABLE public.project_rfid_enrollments TO service_role;
    GRANT ALL ON TABLE public.project_attendance_records TO service_role;
    GRANT ALL ON TABLE public.project_attendance_events TO service_role;
    GRANT ALL ON TABLE public.project_events TO service_role;
  END IF;
END
$$;
