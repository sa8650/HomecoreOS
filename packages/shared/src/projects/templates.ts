import type {
  AttendlyPolicySettings,
  FirmwareFamily,
  ProjectTemplateDefinition,
} from "./types";

export const HOMECOREOS_ACCESS_FIRMWARE_ID: FirmwareFamily = "homecoreos-access";
export const HOMECOREOS_ACCESS_DISPLAY_NAME = "HomecoreOS-Access";
export const HOMECOREOS_STANDARD_FIRMWARE_ID: FirmwareFamily = "homecoreos";

export function formatAccessFirmwareArtifactName(
  boardSlug: string,
  version: string,
  kind: "usb" | "ota" = "usb"
): string {
  const cleanVer = version.trim().replace(/^v/i, "") || "1.0.0";
  const slug = boardSlug.trim().toLowerCase();
  if (kind === "ota") {
    return `HomecoreOS-Access-${slug}-v${cleanVer}-ota.bin`;
  }
  return `HomecoreOS-Access-${slug}-v${cleanVer}.bin`;
}

export function normalizeFirmwareFamily(value: unknown): FirmwareFamily {
  if (typeof value === "string" && value.trim().toLowerCase() === "homecoreos-access") {
    return "homecoreos-access";
  }
  return "homecoreos";
}

/**
 * Defaults for a brand-new Attendly workspace.
 *
 * The defaults are deliberately permissive enough that a fresh install records
 * ordinary attendance without being configured first, while still being driven
 * entirely by the policy object (nothing here is a hidden firmware rule).
 */
export const DEFAULT_ATTENDLY_POLICY: Readonly<AttendlyPolicySettings> = {
  attendanceMode: "check_in_out",

  // A brand-new workspace must be able to record a tap at *any* time of day
  // before anyone configures a window (otherwise a fresh install silently
  // rejects every scan made in the evening). Window enforcement is opt-in and
  // immediately visible in Settings.
  checkInOpenTime: "00:00",
  checkInCloseTime: "23:59",
  workStartTime: "09:00",
  workEndTime: "17:00",
  lateGraceMinutes: 15,
  allowLateCheckIn: true,
  allowAfterHoursCheckIn: false,

  checkOutOpenTime: "00:00",
  checkOutCloseTime: "23:59",
  earlyDepartureGraceMinutes: 15,
  allowEarlyCheckout: true,
  allowLateCheckout: false,
  minCheckoutIntervalMinutes: 5,

  scanDebounceSeconds: 10,
  repeatCheckInPolicy: "ignore",
  allowRepeatCheckInAfterCheckout: false,

  workingDays: [1, 2, 3, 4, 5],
  enforceWorkingDays: false,

  rejectedScanBehavior: "reject",

  timezone: "UTC",
};

/** Places the workspace may reasonably allow a scan to be recorded anyway. */
export const ATTENDLY_POLICY_TIMEZONE_FALLBACK = "UTC";

export const ATTENDLY_WORKSPACE_SECTIONS = [
  "overview",
  "attendance",
  "employees",
  "rfid-cards",
  "devices",
  "setup-guide",
  "logs",
  "settings",
] as const;

export type AttendlyWorkspaceSection = (typeof ATTENDLY_WORKSPACE_SECTIONS)[number];

export const ATTENDLY_PROJECT_TEMPLATE: Readonly<ProjectTemplateDefinition> = {
  id: "a11e0d11-7e00-4a11-8001-000000000001",
  slug: "attendly",
  name: "Attendly",
  tagline: "RFID Attendance Management System",
  category: "access_attendance",
  categoryLabel: "Access & Attendance",
  difficulty: "Beginner–Intermediate",
  estimatedMinutes: 25,
  defaultProjectName: "Attendly",
  shortDescription:
    "Cloud-authoritative RFID employee attendance terminal powered by ESP32, RC522, buzzer feedback, optional OLED/LCD status display, and HomecoreOS-Access firmware.",
  overview:
    "Attendly turns a compatible ESP32 board, an RC522 13.56 MHz RFID reader, a piezo buzzer, and an optional I2C display into a dedicated workplace attendance terminal. Every employee profile, RFID card assignment, policy evaluation, and attendance timestamp stays securely in HomecoreOS—never on the physical ESP32—so replacing a damaged board preserves 100% of your records.",
  whatYouWillBuild: [
    "A Wi-Fi & TLS MQTT connected RFID attendance terminal running dedicated HomecoreOS-Access firmware.",
    "One-tap employee card enrollment directly from the Attendly workspace without manually typing hex UIDs.",
    "Server-timestamped check-in, late arrival, and check-out tracking with configurable debounce and shift policies.",
    "Instant local buzzer and optional OLED/LCD confirmation only after HomecoreOS verifies and records the scan.",
    "Hardware-independent cloud storage supporting guided ESP32 board replacement with zero data loss.",
  ],
  features: [
    {
      id: "cloud_authoritative",
      title: "Zero Local PII on ESP32",
      description:
        "No employee directory, card database, or attendance history is stored in flash. A lost or damaged board exposes zero personnel records.",
    },
    {
      id: "live_enrollment",
      title: "Guided Live Card Registration",
      description:
        "Select an employee, trigger Register RFID Card, and tap the badge on the terminal—HomecoreOS validates uniqueness and binds it in real time.",
    },
    {
      id: "policy_engine",
      title: "Configurable Attendance Rules",
      description:
        "Supports Check-In/Check-Out or Check-In-Only modes, late grace windows, minimum check-out intervals, scan debounce, and CSV exports.",
    },
    {
      id: "verified_feedback",
      title: "Truthful Hardware Feedback",
      description:
        "Buzzer tones and optional display prompts distinguish verified check-ins, check-outs, rejected cards, and offline/unavailable states.",
    },
    {
      id: "board_replacement",
      title: "Seamless Board Replacement",
      description:
        "Swap to any compatible ESP32 board, revoke the old board's MQTT credentials atomically, and resume operation with all records intact.",
    },
    {
      id: "dedicated_firmware",
      title: "HomecoreOS-Access Firmware",
      description:
        "Built on the proven HomecoreOS Wi-Fi, BLE Security 1, recovery, and dual-OTA foundation with dedicated SPI RC522, buzzer, and I2C display drivers.",
    },
  ],
  firmware: {
    firmwareFamily: "homecoreos-access",
    displayName: "HomecoreOS-Access",
    minVersion: "1.0.0",
    recommendedVersion: "1.0.0",
    artifactPattern: "HomecoreOS-Access-{board_slug}-v{version}.bin",
    supportsUsbWebSerial: true,
    supportsOta: true,
    notes: [
      "Uses dedicated HomecoreOS-Access application firmware (separate from standard Controller/Node smart-home firmware).",
      "Shares HomecoreOS Wi-Fi Setup AP, BLE Security 1 provisioning, BOOT 3s recovery, and dual-OTA rollback.",
      "ESP8266 and ESP32-H2 boards are excluded from HomecoreOS-Access.",
    ],
  },
  boardRequirements: {
    requiresWifi: true,
    requiresMqtt: true,
    requiresEspIdf: true,
    excludedChipFamilies: ["esp8266", "esp32h2", "esp32h21", "esp32h4", "esp32p4"],
    minSafeDigitalPins: 6,
    recommendedDigitalPinsWithOptionalDisplay: 8,
    requiresSpi: true,
    supportsOptionalI2cDisplay: true,
  },
  components: [
    {
      id: "esp32_board",
      name: "Compatible ESP32 Development Board",
      quantity: 1,
      quantityLabel: "1 × board",
      required: true,
      category: "board",
      operatingVoltage: "5V USB in / 3.3V GPIO logic",
      interfaceLabel: "Wi-Fi + TLS MQTT + SPI + GPIO",
      purpose:
        "Runs HomecoreOS-Access firmware, reads the RC522 over SPI, drives the buzzer and optional display, and communicates with HomecoreOS over TLS MQTT.",
      notes: "ESP32-S3, ESP32, ESP32-C6, ESP32-C3, ESP32-C5, ESP32-C61, ESP32-S2, or ESP8684 supported profile.",
    },
    {
      id: "rc522_reader",
      name: "MFRC522 (RC522) 13.56 MHz RFID Reader",
      quantity: 1,
      quantityLabel: "1 × module",
      required: true,
      category: "reader",
      operatingVoltage: "3.3V DC ONLY (Never 5V)",
      interfaceLabel: "4-wire SPI + RST",
      purpose:
        "Scans ISO/IEC 14443A 13.56 MHz RFID cards and key fobs and transfers the card UID to the ESP32.",
      notes: "Connect VCC strictly to the ESP32 3V3 pin. Connecting RC522 VCC to 5V will permanently damage the reader.",
    },
    {
      id: "rfid_cards",
      name: "13.56 MHz RFID Cards or Key Tags",
      quantity: 5,
      quantityLabel: "2+ cards/tags",
      required: true,
      category: "credential",
      operatingVoltage: "Passive RF (13.56 MHz)",
      interfaceLabel: "ISO/IEC 14443A (MIFARE / NTAG)",
      purpose:
        "Employee attendance badges associated with individual Attendly employee profiles.",
      notes: "Standard UID reading is designed for workplace attendance identification, not high-security cryptographic access control.",
    },
    {
      id: "buzzer",
      name: "Piezo Buzzer Module (3.3V Compatible)",
      quantity: 1,
      quantityLabel: "1 × buzzer",
      required: true,
      category: "feedback",
      operatingVoltage: "3.3V DC",
      interfaceLabel: "Digital / PWM Output",
      purpose:
        "Produces distinct audible tones for confirmed check-in, check-out, card registration, rejected scans, and offline errors.",
      notes: "Passive PWM or 3.3V active buzzer module; boards with an onboard buzzer can use their built-in buzzer pin.",
    },
    {
      id: "optional_display",
      name: "Optional I2C OLED (SSD1306 0.96\") or 16×2 I2C LCD",
      quantity: 1,
      quantityLabel: "1 × display (optional)",
      required: false,
      category: "display",
      operatingVoltage: "3.3V DC (SSD1306 OLED) / 3.3V–5V I2C",
      interfaceLabel: "I2C (SDA + SCL)",
      purpose:
        "Displays live terminal readiness, Wi-Fi/MQTT connectivity state, card enrollment prompts, and verified check-in/check-out messages.",
      notes: "Optional. Power 3.3V SSD1306 OLEDs from 3V3 so I2C pull-ups stay at 3.3V logic levels.",
    },
    {
      id: "power_supply",
      name: "Regulated 5V USB Power Supply & Data Cable",
      quantity: 1,
      quantityLabel: "1 × 5V ≥1A USB adapter + data cable",
      required: true,
      category: "power",
      operatingVoltage: "5V DC ≥ 1A",
      interfaceLabel: "USB-C or Micro-USB (data-capable for initial flashing)",
      purpose:
        "Provides stable continuous power for Wi-Fi transmission peaks and initial Web Serial firmware installation.",
      notes: "Ensure your USB cable carries D+/D- data lines (charge-only cables cannot flash firmware).",
    },
    {
      id: "wiring_accessories",
      name: "Dupont Jumper Wires, Breadboard or Project Enclosure",
      quantity: 1,
      quantityLabel: "1 × wiring kit (10–14 leads)",
      required: true,
      category: "accessory",
      operatingVoltage: "Low-voltage 3.3V DC signals",
      interfaceLabel: "2.54 mm header leads",
      purpose:
        "Connects the ESP32 header pins cleanly to the RC522 reader, buzzer, optional I2C display, 3.3V rail, and common GND.",
      notes: "Keep SPI jumper leads short (< 15 cm) for reliable 13.56 MHz RC522 communication.",
    },
  ],
  pinRoles: [
    {
      role: "rc522_sck",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "SCK",
      signalLabel: "SPI Clock (SCK)",
      requirement: "digital_out",
      direction: "output",
      busGroup: "spi",
      preferredAliases: ["SCK", "VSPI_CLK", "HSPI_CLK", "FSPICLK", "CLK"],
      required: true,
      wireColor: "#3b82f6",
      description: "SPI serial clock driven by the ESP32 to the RC522 SCK pin.",
    },
    {
      role: "rc522_mosi",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "MOSI",
      signalLabel: "SPI MOSI (Controller Out)",
      requirement: "digital_out",
      direction: "output",
      busGroup: "spi",
      preferredAliases: ["MOSI", "VSPI_MOSI", "HSPI_MOSI", "FSPID"],
      required: true,
      wireColor: "#8b5cf6",
      description: "SPI data line from ESP32 MOSI to RC522 MOSI.",
    },
    {
      role: "rc522_miso",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "MISO",
      signalLabel: "SPI MISO (Controller In)",
      requirement: "digital_in",
      direction: "input",
      busGroup: "spi",
      preferredAliases: ["MISO", "VSPI_MISO", "HSPI_MISO", "FSPIQ"],
      required: true,
      wireColor: "#06b6d4",
      description: "SPI data line from RC522 MISO back to the ESP32.",
    },
    {
      role: "rc522_cs",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "SDA (SS)",
      signalLabel: "SPI Chip Select (CS / SS)",
      requirement: "digital_out",
      direction: "output",
      busGroup: "spi",
      preferredAliases: ["CS", "SS", "VSPI_CS0", "FSPICS0"],
      required: true,
      wireColor: "#10b981",
      description: "Active-low SPI chip select connected to the pin labelled SDA (or NSS/CS) on the RC522 PCB.",
    },
    {
      role: "rc522_rst",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "RST",
      signalLabel: "Reader Reset (RST)",
      requirement: "digital_out",
      direction: "output",
      preferredAliases: ["RST_IO"],
      required: true,
      wireColor: "#14b8a6",
      description: "Digital output allowing HomecoreOS-Access to reset and initialize the RC522 transceiver.",
    },
    {
      role: "buzzer",
      componentId: "buzzer",
      componentName: "Piezo Buzzer",
      terminalLabel: "SIG / +",
      signalLabel: "Buzzer PWM / Signal",
      requirement: "pwm",
      direction: "output",
      preferredAliases: ["BUZZ", "BUZZER"],
      required: true,
      allowOnboardFeatureKind: "buzzer",
      wireColor: "#f59e0b",
      description: "PWM/digital output driving audible check-in, check-out, enrollment, and error tones.",
    },
    {
      role: "display_sda",
      componentId: "optional_display",
      componentName: "Optional OLED / LCD Display",
      terminalLabel: "SDA",
      signalLabel: "I2C Data (SDA)",
      requirement: "i2c",
      direction: "bidirectional",
      busGroup: "i2c",
      preferredAliases: ["SDA", "I2C_SDA"],
      required: false,
      enabledWhenDisplay: true,
      wireColor: "#ec4899",
      description: "I2C serial data line for optional SSD1306 OLED (0x3C) or PCF8574 16×2 LCD (0x27).",
    },
    {
      role: "display_scl",
      componentId: "optional_display",
      componentName: "Optional OLED / LCD Display",
      terminalLabel: "SCL",
      signalLabel: "I2C Clock (SCL)",
      requirement: "i2c",
      direction: "output",
      busGroup: "i2c",
      preferredAliases: ["SCL", "I2C_SCL"],
      required: false,
      enabledWhenDisplay: true,
      wireColor: "#f97316",
      description: "I2C serial clock line for optional SSD1306 OLED or 16×2 I2C LCD.",
    },
  ],
  powerConnections: [
    {
      id: "rc522_vcc",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "3.3V (VCC)",
      rail: "3.3V",
      required: true,
      wireColor: "#ef4444",
      safetyNote: "CRITICAL: Connect RC522 3.3V strictly to a 3V3 header pin on the ESP32—never to 5V.",
    },
    {
      id: "rc522_gnd",
      componentId: "rc522_reader",
      componentName: "RFID RC522 Reader",
      terminalLabel: "GND",
      rail: "GND",
      required: true,
      wireColor: "#64748b",
    },
    {
      id: "buzzer_gnd",
      componentId: "buzzer",
      componentName: "Piezo Buzzer",
      terminalLabel: "GND / −",
      rail: "GND",
      required: true,
      wireColor: "#64748b",
    },
    {
      id: "display_vcc",
      componentId: "optional_display",
      componentName: "Optional OLED / LCD Display",
      terminalLabel: "VCC",
      rail: "3.3V",
      required: false,
      enabledWhenDisplay: true,
      wireColor: "#ef4444",
      safetyNote: "Use 3.3V VCC for SSD1306 OLEDs so I2C SDA/SCL stay at 3.3V ESP32 logic levels.",
    },
    {
      id: "display_gnd",
      componentId: "optional_display",
      componentName: "Optional OLED / LCD Display",
      terminalLabel: "GND",
      rail: "GND",
      required: false,
      enabledWhenDisplay: true,
      wireColor: "#64748b",
    },
  ],
  assemblySteps: [
    {
      id: "step_unplug_and_rails",
      stepNumber: 1,
      title: "Unplug USB Power & Prepare 3.3V and Common GND Rails",
      summary:
        "Disconnect USB power before wiring. Identify the 3V3 and GND pins on your selected ESP32 board.",
      details: [
        "Confirm the ESP32 board is completely unplugged from USB and external power.",
        "Connect the RC522 3.3V pin to the ESP32 3V3 header pin (never 5V/VBUS).",
        "Connect RC522 GND and Buzzer GND (−) to a common GND rail connected to the ESP32 GND header pin.",
      ],
      safetyWarning:
        "The MFRC522 IC is NOT 5V-tolerant on VCC. Always verify the wire lands on 3V3 before applying USB power.",
      illustrationKind: "power_rails",
    },
    {
      id: "step_wire_rc522_spi",
      stepNumber: 2,
      title: "Connect the RC522 SPI & Reset Signals",
      summary:
        "Wire SCK, MOSI, MISO, SDA (CS), and RST from the RC522 header to the validated GPIOs on your ESP32 board.",
      details: [
        "Note that on most RC522 breakout PCBs, the SPI Chip Select pin is silkscreened 'SDA' (or 'NSS'). Connect it to the assigned CS GPIO—not to the optional display's I2C SDA.",
        "Keep the five RC522 signal jumpers short (< 15 cm) and firmly seated.",
        "Leave the RC522 IRQ pin unconnected (HomecoreOS-Access uses non-blocking SPI polling).",
      ],
      illustrationKind: "spi_rc522",
    },
    {
      id: "step_wire_buzzer_display",
      stepNumber: 3,
      title: "Wire the Buzzer & Optional I2C Display",
      summary:
        "Connect the buzzer signal pin (and 3.3V VCC if using a 3-pin active/passive module) plus optional OLED/LCD I2C lines.",
      details: [
        "Connect the Buzzer signal (+) lead to the assigned Buzzer GPIO and its ground (−) lead to GND (for 3-pin buzzer modules, connect VCC to 3V3).",
        "If using an optional SSD1306 OLED (0x3C) or I2C LCD (0x27), connect Display VCC → 3V3, GND → GND, SDA → Display SDA GPIO, and SCL → Display SCL GPIO.",
      ],
      illustrationKind: "buzzer_display",
    },
    {
      id: "step_inspect_before_flash",
      stepNumber: 4,
      title: "Inspect Strapping Pins & Continuity Before Connecting USB",
      summary:
        "Double-check every jumper against the board-specific pin table before proceeding to HomecoreOS-Access installation.",
      details: [
        "Verify 3V3 and GND are not shorted together.",
        "Confirm BOOT and USB D+/D− pins remain free so Web Serial flashing and 3-second BOOT recovery always work.",
        "Plug the USB data cable into your computer when ready to flash HomecoreOS-Access in Step 5.",
      ],
      illustrationKind: "final_check",
    },
  ],
  workspaceSections: ATTENDLY_WORKSPACE_SECTIONS,
  troubleshooting: [
    {
      id: "rc522_no_read",
      symptom: "RFID card taps are not detected by the reader",
      cause: "Swapped SPI lines, loose jumper lead, RC522 SDA wired to I2C instead of CS GPIO, or missing 3.3V power.",
      resolution: [
        "Verify RC522 3.3V is receiving 3.3V and the module's power LED is lit.",
        "Confirm RC522 'SDA' is connected to the assigned rc522_cs GPIO in your Setup Guide pin table.",
        "Run Hardware Test from Attendly → Devices to check live SPI RC522 version register communication.",
        "Test with a 13.56 MHz ISO14443A MIFARE/NTAG card (125 kHz EM4100 cards are incompatible with RC522).",
      ],
    },
    {
      id: "board_offline",
      symptom: "Terminal plays error tone and Attendly shows Board Offline",
      cause: "Wi-Fi router unreachable, changed Wi-Fi credentials, or MQTT TLS session disconnected.",
      resolution: [
        "Attendly intentionally refuses to confirm scans while offline so attendance records are never faked or lost.",
        "Check your 2.4 GHz Wi-Fi network and power supply stability.",
        "Hold the board's BOOT button for 3 seconds to open HomecoreOS Recovery Mode (BLE / HomecoreOS-Setup-XXXX) and update Wi-Fi without losing pairing or project data.",
      ],
    },
    {
      id: "card_rejected",
      symptom: "Card scan triggers rejection tone on the buzzer",
      cause: "Card UID is unregistered, card was marked lost/deactivated, employee is inactive, or already checked out.",
      resolution: [
        "Open Attendly → Overview (Recent Scans) or Attendance → Scan Attempts to see the exact rejection reason.",
        "To register the card, open Attendly → Employees, select the employee, and click Register RFID Card.",
      ],
    },
    {
      id: "board_damaged",
      symptom: "Physical ESP32 board was damaged and needs replacement",
      cause: "Hardware failure on the microcontroller.",
      resolution: [
        "Open Attendly → Devices and click Replace Board.",
        "Select any compatible ESP32 board, flash HomecoreOS-Access, pair the new board, and complete cutover.",
        "Old board credentials are automatically revoked and all employees, RFID cards, and attendance records remain intact.",
      ],
    },
  ],
};

export const PROJECT_TEMPLATES: readonly ProjectTemplateDefinition[] = [
  ATTENDLY_PROJECT_TEMPLATE,
];

export function listProjectTemplates(): readonly ProjectTemplateDefinition[] {
  return PROJECT_TEMPLATES;
}

export function getProjectTemplateBySlug(
  slug: string | null | undefined
): ProjectTemplateDefinition | null {
  if (!slug) return null;
  const norm = slug.trim().toLowerCase();
  return PROJECT_TEMPLATES.find((t) => t.slug === norm) ?? null;
}
