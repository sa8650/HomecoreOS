import type {
  AttendlyCardStatus,
  AttendlyCardTech,
  AttendlyDailyStatus,
  AttendlyDisplayType,
  AttendlyPolicySettings,
  AttendlyScanEventType,
  BoardProfileSpec,
  ProjectBoardWiringPlan,
  ProjectPinConfig,
  ProjectPinValidationIssue,
  ProjectTemplateDefinition,
} from "@homecoreos/shared";

export interface ProjectBoardSummary {
  id: string;
  name: string;
  board_model: string;
  board_profile_id: string | null;
  chip_variant: string;
  status: string;
  pairing_status: string;
  wifi_connected: boolean;
  mqtt_connected: boolean;
  wifi_rssi: number | null;
  local_ip?: string | null;
  firmware_version: string | null;
  reported_firmware_family: string | null;
  last_communication_at: string | null;
  last_heartbeat_at: string | null;
}

export interface ProjectListMetrics {
  activeEmployees: number;
  activeCards: number;
  presentToday: number;
  lateToday: number;
  checkedOutToday: number;
  absentToday: number;
  localDate: string;
}

export interface ProjectRecord {
  id: string;
  account_id: string;
  home_id: string | null;
  template_id: string;
  template_slug: string;
  name: string;
  status: "setup_in_progress" | "active" | "paused";
  setup_step: number;
  setup_completed_at: string | null;
  selected_board_profile_id: string | null;
  selected_board_slug: string | null;
  board_instance_id: string | null;
  pending_replacement_board_id: string | null;
  installed_firmware_version: string | null;
  firmware_install_status: "pending" | "flashing" | "installed" | "failed";
  firmware_install_method: string | null;
  pin_config: ProjectPinConfig;
  display_type: AttendlyDisplayType;
  component_checklist: Record<string, boolean | "pending" | "available" | "purchased">;
  assembly_checklist: Record<string, boolean | "pending" | "available" | "purchased">;
  hardware_test_status: "untested" | "pending" | "passed" | "failed";
  hardware_tested_at: string | null;
  timezone: string;
  settings: AttendlyPolicySettings & {
    description?: string;
    locationLabel?: string;
    workingDays?: number[];
    shifts?: Array<{
      id: string;
      name: string;
      startTime: string;
      endTime: string;
      gracePeriodMinutes: number;
      earlyCheckoutMinutes: number;
      workingDays: number[];
      isDefault: boolean;
    }>;
    holidays?: Array<{
      id: string;
      holidayDate: string;
      name: string;
      isRecurringAnnual: boolean;
    }>;
  };
  last_activity_at: string;
  created_at: string;
  updated_at: string;
  template?: ProjectTemplateDefinition | null;
  board?: ProjectBoardSummary | null;
  pendingReplacementBoard?: ProjectBoardSummary | null;
  metrics?: ProjectListMetrics;
}

export interface TemplateEvaluatedBoard {
  boardProfileId: string;
  boardSpec: BoardProfileSpec;
  compatible: boolean;
  tier: "recommended" | "compatible" | "incompatible";
  supportsOptionalDisplay: boolean;
  reasons: string[];
  warnings: string[];
  safePinCount: number;
  defaultPins: ProjectPinConfig;
  defaultPinsWithDisplay: ProjectPinConfig;
}

export interface TemplateCatalogSummary extends ProjectTemplateDefinition {
  compatibleBoardCount: number;
  compatibleBoards: Array<{
    boardProfileId: string;
    slug: string;
    manufacturer: string;
    model: string;
    revision: string;
    chipFamily: string;
    chipVariant: string;
    flashSizeMb: number;
    psramSizeMb: number;
    supportsBleWifiProvisioning: boolean;
    usbInterface: string;
    compatible: boolean;
    tier: "recommended" | "compatible" | "incompatible";
    supportsOptionalDisplay: boolean;
    reasons: string[];
    warnings: string[];
    safePinCount: number;
    defaultPins: ProjectPinConfig;
    defaultPinsWithDisplay: ProjectPinConfig;
  }>;
  incompatibleBoards: Array<{
    boardProfileId: string;
    slug: string;
    manufacturer: string;
    model: string;
    chipFamily: string;
    reasons: string[];
  }>;
}

export interface ProjectDetailResponse {
  project: ProjectRecord;
  template: ProjectTemplateDefinition;
  board: ProjectBoardSummary | null;
  boardSpec: BoardProfileSpec | null;
  pendingReplacementBoard: ProjectBoardSummary | null;
  pendingReplacementBoardSpec: BoardProfileSpec | null;
  boardAssignments: Array<{
    id: string;
    board_instance_id: string;
    board_slug: string | null;
    firmware_version: string | null;
    status: string;
    assigned_at: string;
    activated_at: string | null;
    revoked_at: string | null;
    revoked_reason: string | null;
  }>;
  pinValidation: {
    valid: boolean;
    errors: ProjectPinValidationIssue[];
    warnings: ProjectPinValidationIssue[];
  } | null;
  wiringPlan: ProjectBoardWiringPlan | null;
  events: Array<{
    id: string;
    category: string;
    action: string;
    severity: "info" | "warn" | "error";
    summary: string;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
}

export interface AttendlyOverviewResponse {
  localDate: string;
  localTime: string;
  timezone: string;
  kpis: {
    totalActiveEmployees: number;
    presentCount: number;
    currentlyInCount: number;
    lateCount: number;
    checkedOutCount: number;
    absentCount: number;
    activeCardsCount: number;
    employeesWithoutCardCount: number;
  };
  board: ProjectBoardSummary | null;
  activeEnrollment: AttendlyEnrollmentSession | null;
  departmentBreakdown: Array<{
    department: string;
    total: number;
    present: number;
    late: number;
    absent: number;
  }>;
  recentScans: AttendlyScanEventRow[];
  todayRoster: Array<{
    employeeId: string;
    employeeCode: string;
    fullName: string;
    department: string;
    roleTitle: string;
    cardUid: string | null;
    status: AttendlyDailyStatus;
    firstCheckInAt: string | null;
    lastCheckOutAt: string | null;
    lateMinutes: number;
    workedMinutes: number;
  }>;
}

export interface AttendlyEmployeeRow {
  id: string;
  employee_code: string;
  full_name: string;
  department: string | null;
  designation: string | null;
  role_title?: string;
  email: string | null;
  phone: string | null;
  status: "active" | "inactive";
  notes: string | null;
  created_at: string;
  activeCard?: {
    id: string;
    card_uid: string;
    card_label: string | null;
    status: AttendlyCardStatus;
    last_scanned_at: string | null;
  } | null;
  /**
   * The employee's most recent card of any status. Equals `activeCard` when one
   * is active; lets the row offer "Reactivate" after a mistaken deactivation.
   */
  card?: {
    id: string;
    card_uid: string;
    card_label: string | null;
    status: AttendlyCardStatus;
    last_scanned_at: string | null;
  } | null;
}

export interface AttendlyCardRow {
  id: string;
  employee_id: string | null;
  card_uid: string;
  card_label: string | null;
  card_tech: AttendlyCardTech;
  status: AttendlyCardStatus;
  last_scanned_at: string | null;
  created_at: string;
  employee?: {
    id: string;
    full_name: string;
    employee_code: string;
    department: string | null;
    status: string;
  } | null;
}

export interface AttendlyEnrollmentSession {
  id: string;
  employee_id: string;
  board_instance_id: string;
  status: "awaiting_scan" | "completed" | "conflict" | "cancelled" | "expired";
  scanned_card_uid: string | null;
  registered_card_id: string | null;
  error_message: string | null;
  expires_at: string;
  completed_at: string | null;
  expired?: boolean;
}

export interface AttendlyScanEventRow {
  id: string;
  event_id: string;
  card_uid: string;
  event_type: AttendlyScanEventType;
  accepted: boolean;
  rejection_reason: string | null;
  server_received_at: string;
  employee_id: string | null;
  employeeName: string | null;
  employeeCode: string | null;
  department: string | null;
}

export interface AttendlyAttendanceRecordRow {
  id: string;
  employee_id: string;
  attendance_date: string;
  status: AttendlyDailyStatus;
  first_check_in_at: string | null;
  last_check_out_at: string | null;
  late_minutes: number;
  early_departure: boolean;
  worked_minutes: number;
  scan_count: number;
  notes?: string | null;
  is_manually_adjusted: boolean;
  employeeCode: string;
  employeeName: string;
  department: string;
  roleTitle: string;
  synthesized: boolean;
}
