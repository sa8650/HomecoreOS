import type { PinOperationRequirement } from "../board-validation";
import type { ChipFamily } from "../index";

export const FIRMWARE_FAMILIES = ["homecoreos", "homecoreos-access"] as const;
export type FirmwareFamily = (typeof FIRMWARE_FAMILIES)[number];

export const PROJECT_CATEGORIES = [
  "access_attendance",
  "security_monitoring",
  "energy_utilities",
  "environmental",
] as const;

export type ProjectCategory = (typeof PROJECT_CATEGORIES)[number];

export const PROJECT_CATEGORY_LABELS: Record<ProjectCategory, string> = {
  access_attendance: "Access & Attendance",
  security_monitoring: "Security & Entry",
  energy_utilities: "Energy & Utilities",
  environmental: "Environmental",
};

export type ProjectDifficulty = "Beginner" | "Beginner–Intermediate" | "Intermediate" | "Advanced";

export type ProjectStatus = "setup_in_progress" | "active" | "paused";

export type ProjectSetupStep = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type AttendlyDisplayType = "none" | "ssd1306_oled" | "hd44780_i2c";

export type ComponentAvailabilityState = "pending" | "available" | "purchased";

export interface ProjectComponentSpec {
  id: string;
  name: string;
  quantity: number;
  quantityLabel: string;
  required: boolean;
  category: "board" | "reader" | "credential" | "feedback" | "display" | "power" | "accessory";
  operatingVoltage: string;
  interfaceLabel: string;
  purpose: string;
  notes?: string;
}

export interface ProjectPinRoleSpec {
  role: string;
  componentId: string;
  componentName: string;
  terminalLabel: string;
  signalLabel: string;
  requirement: PinOperationRequirement;
  direction: "input" | "output" | "bidirectional";
  busGroup?: "spi" | "i2c";
  preferredAliases: string[];
  required: boolean;
  enabledWhenDisplay?: boolean;
  allowOnboardFeatureKind?: "buzzer";
  wireColor: string;
  description: string;
}

export interface ProjectPowerConnectionSpec {
  id: string;
  componentId: string;
  componentName: string;
  terminalLabel: string;
  rail: "3.3V" | "5V" | "GND";
  required: boolean;
  enabledWhenDisplay?: boolean;
  wireColor: string;
  safetyNote?: string;
}

export interface ProjectAssemblyStepSpec {
  id: string;
  stepNumber: number;
  title: string;
  summary: string;
  details: string[];
  safetyWarning?: string;
  illustrationKind: "power_rails" | "spi_rc522" | "buzzer_display" | "final_check";
}

export interface ProjectFirmwareMapping {
  firmwareFamily: FirmwareFamily;
  displayName: string;
  minVersion: string;
  recommendedVersion: string;
  artifactPattern: string;
  supportsUsbWebSerial: boolean;
  supportsOta: boolean;
  notes: string[];
}

export interface ProjectBoardRequirements {
  requiresWifi: boolean;
  requiresMqtt: boolean;
  requiresEspIdf: boolean;
  excludedChipFamilies: ChipFamily[];
  minSafeDigitalPins: number;
  recommendedDigitalPinsWithOptionalDisplay: number;
  requiresSpi: boolean;
  supportsOptionalI2cDisplay: boolean;
}

export interface ProjectTemplateDefinition {
  id: string;
  slug: string;
  name: string;
  tagline: string;
  category: ProjectCategory;
  categoryLabel: string;
  difficulty: ProjectDifficulty;
  estimatedMinutes: number;
  defaultProjectName: string;
  shortDescription: string;
  overview: string;
  whatYouWillBuild: string[];
  features: Array<{
    id: string;
    title: string;
    description: string;
  }>;
  firmware: ProjectFirmwareMapping;
  boardRequirements: ProjectBoardRequirements;
  components: ProjectComponentSpec[];
  pinRoles: ProjectPinRoleSpec[];
  powerConnections: ProjectPowerConnectionSpec[];
  assemblySteps: ProjectAssemblyStepSpec[];
  workspaceSections: readonly string[];
  troubleshooting: Array<{
    id: string;
    symptom: string;
    cause: string;
    resolution: string[];
  }>;
}

export type AttendlyPinRole =
  | "rc522_sck"
  | "rc522_mosi"
  | "rc522_miso"
  | "rc522_cs"
  | "rc522_rst"
  | "buzzer"
  | "display_sda"
  | "display_scl";

export type ProjectPinConfig = Record<string, number | null>;

export interface ProjectBoardCompatibilityResult {
  boardSlug: string;
  boardId?: string;
  compatible: boolean;
  supportsOptionalDisplay: boolean;
  tier: "recommended" | "compatible" | "incompatible";
  reasons: string[];
  warnings: string[];
  safePinCount: number;
  defaultPins: ProjectPinConfig;
  defaultPinsWithDisplay: ProjectPinConfig;
  supportsBleProvisioning: boolean;
  supportsOta: boolean;
}

export interface ProjectPinValidationIssue {
  role: string;
  pin: number | null;
  severity: "error" | "warning";
  message: string;
}

export interface ProjectResolvedWireConnection {
  id: string;
  kind: "gpio" | "power" | "ground";
  role: string;
  componentId: string;
  componentName: string;
  terminalLabel: string;
  signalLabel: string;
  gpioPin: number | null;
  boardPinName: string;
  headerName: string | null;
  headerPosition: number | null;
  headerKey: string | null;
  side: "left" | "right" | "onboard" | null;
  voltage: string;
  wireColor: string;
  instruction: string;
  warnings: string[];
  valid: boolean;
}

export interface ProjectBoardWiringPlan {
  boardSlug: string;
  boardName: string;
  chipLabel: string;
  valid: boolean;
  displayType: AttendlyDisplayType;
  pinConfig: ProjectPinConfig;
  connections: ProjectResolvedWireConnection[];
  errors: ProjectPinValidationIssue[];
  warnings: ProjectPinValidationIssue[];
  powerRailsAvailable: string[];
}

// ---------------- ATTENDLY DOMAIN & POLICY TYPES ----------------

export type AttendlyAttendanceMode = "check_in_out" | "check_in_only";

/**
 * Behaviour when a card is tapped outside the configured check-in window,
 * or on a day the workspace does not work.
 */
export type AttendlyRejectedScanBehavior = "reject" | "record_and_flag";

/**
 * Workspace attendance policy.
 *
 * This is the single source of truth for every attendance decision. The Worker
 * evaluates it online; the board caches the *same* object (with `policyVersion`)
 * and re-evaluates it with a byte-compatible C implementation
 * (`firmware/access/main/attendance_policy.c`) while offline. Any change here
 * must be mirrored there and in the shared/desk test vectors
 * (`packages/shared/test/attendance-policy-vectors.json`).
 */
export interface AttendlyPolicySettings {
  attendanceMode: AttendlyAttendanceMode;

  /** Check-in window opening (the "opening time"). */
  checkInOpenTime: string; // "HH:MM" 24h
  /** Check-in window closing; scans after this are "after hours". */
  checkInCloseTime: string; // "HH:MM" 24h
  /** Scheduled shift start; a check-in after start + grace is late. */
  workStartTime: string; // "HH:MM" 24h
  /** Scheduled shift end; used for early-departure detection. */
  workEndTime: string; // "HH:MM" 24h
  /** Grace period after `workStartTime` before a check-in counts as late. */
  lateGraceMinutes: number; // 0..240
  /** Allow a late check-in (inside the window) to be recorded as `late`. */
  allowLateCheckIn: boolean;
  /** Allow a check-in after `checkInCloseTime` (recorded and flagged). */
  allowAfterHoursCheckIn: boolean;

  /** Check-out window opening. */
  checkOutOpenTime: string; // "HH:MM" 24h
  /** Check-out window closing; scans after this are "after hours". */
  checkOutCloseTime: string; // "HH:MM" 24h
  /** Grace before `workEndTime` in which a check-out is still on time. */
  earlyDepartureGraceMinutes: number; // 0..240
  /** Allow a check-out earlier than `workEndTime` - grace. */
  allowEarlyCheckout: boolean;
  /** Allow a check-out after `checkOutCloseTime`. */
  allowLateCheckout: boolean;
  /** Minimum minutes between check-in and check-out. */
  minCheckoutIntervalMinutes: number; // 0..480

  /** Ignore repeated scans of the same card inside this window. */
  scanDebounceSeconds: number; // 2..300
  /** Behaviour for an already-checked-in employee scanning again. */
  repeatCheckInPolicy: AttendlyRepeatCheckInPolicy;
  /** Allow a fresh check-in after the employee already checked out. */
  allowRepeatCheckInAfterCheckout: boolean;

  /** ISO weekday numbers (0 = Sunday … 6 = Saturday). */
  workingDays: number[]; // 1..7 entries, unique, 0..6
  /** A scan on a non-working day is rejected (or flagged, see below). */
  enforceWorkingDays: boolean;

  /** What happens to a scan the policy rejects. */
  rejectedScanBehavior: AttendlyRejectedScanBehavior;

  /** Workspace IANA timezone used to resolve the local date/time of a scan. */
  timezone: string;
}

export type AttendlyRepeatCheckInPolicy = "ignore" | "flag_duplicate" | "reject";

/** Reason codes returned by the shared policy evaluator (and the C mirror). */
export type AttendlyPolicyReasonCode =
  | "ok"
  | "duplicate_debounced"
  | "already_checked_in"
  | "shift_already_completed"
  | "check_in_not_open_yet"
  | "check_in_window_closed"
  | "checkout_too_soon"
  | "checkout_not_yet_open"
  | "checkout_window_closed"
  | "early_checkout_not_allowed"
  | "not_checked_in"
  | "non_working_day";

export type AttendlyEmployeeStatus = "active" | "inactive";

export type AttendlyCardStatus = "active" | "deactivated" | "lost" | "replaced";

export type AttendlyCardTech =
  | "iso14443a_uid"
  | "mifare_classic_uid"
  | "ntag_uid"
  | "desfire_aes_future";

export type AttendlyDailyStatus = "present" | "late" | "checked_out" | "absent";

/**
 * Every row the Attendance Log can contain, plus the response-only markers a
 * scan reply may carry.
 *
 * Card-management events (`enrolled`, `card_replaced`, `card_activated`,
 * `card_deactivated`) are audit entries only: they are never produced by an
 * attendance decision and never mutate an attendance record.
 *
 * `card_detected` is **response-only**: live enrollment answers the reader's
 * tap with it while the session waits for the operator to associate the UID
 * with a user. Nothing is registered at that point, so it is never written to
 * `project_attendance_events` (whose CHECK constraint deliberately omits it).
 */
export type AttendlyScanEventType =
  | "check_in"
  | "late_check_in"
  | "check_out"
  | "enrolled"
  | "card_replaced"
  | "card_activated"
  | "card_deactivated"
  | "card_detected"
  | "duplicate_debounced"
  | "rejected_unregistered"
  | "rejected_inactive_card"
  | "rejected_inactive_employee"
  | "rejected_conflict"
  | "rejected_policy"
  | "rejected_non_working_day"
  | "rejected_after_hours"
  | "rejected_stale_offline_cache";

/** How a pending offline event was reported by the device. */
export type AttendlyEventSource = "online" | "offline_queue";
