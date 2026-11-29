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

export interface AttendlyPolicySettings {
  attendanceMode: AttendlyAttendanceMode;
  workStartTime: string; // "HH:MM" 24h
  workEndTime: string; // "HH:MM" 24h
  lateGraceMinutes: number; // 0..240
  earlyDepartureGraceMinutes: number; // 0..240
  minCheckoutIntervalMinutes: number; // 0..480
  scanDebounceSeconds: number; // 2..300
  allowRepeatCheckInAfterCheckout: boolean;
}

export type AttendlyEmployeeStatus = "active" | "inactive";

export type AttendlyCardStatus = "active" | "deactivated" | "lost" | "replaced";

export type AttendlyCardTech =
  | "iso14443a_uid"
  | "mifare_classic_uid"
  | "ntag_uid"
  | "desfire_aes_future";

export type AttendlyDailyStatus = "present" | "late" | "checked_out" | "absent";

export type AttendlyScanEventType =
  | "check_in"
  | "late_check_in"
  | "check_out"
  | "enrolled"
  | "duplicate_debounced"
  | "rejected_unregistered"
  | "rejected_inactive_card"
  | "rejected_inactive_employee"
  | "rejected_policy";
