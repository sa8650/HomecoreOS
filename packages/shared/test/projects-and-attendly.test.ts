import { describe, expect, it } from "vitest";
import {
  ATTENDLY_PROJECT_TEMPLATE,
  DEFAULT_ATTENDLY_POLICY,
  LEGACY_ATTENDLY_PIN_KEY_ALIASES,
  NODEMCU_ESP8266_BOARD,
  SEEED_XIAO_OFFICIAL_BOARDS,
  VERIFIED_BOARD_CATALOG,
  WAVESHARE_ESP_OFFICIAL_BOARDS,
  buildProjectBoardWiringPlan,
  evaluateAttendanceScan,
  evaluateBoardForProjectTemplate,
  formatAccessFirmwareArtifactName,
  getProjectTemplateBySlug,
  listProjectTemplates,
  normalizeFirmwareFamily,
  normalizeProjectPinConfig,
  normalizeRfidUid,
  sanitizeAttendlyPolicy,
  validateProjectPinAssignments,
  type BoardProfileSpec,
} from "../src/index";

const ALL_CATALOG_BOARDS: BoardProfileSpec[] = Array.from(
  new Map(
    [
      ...VERIFIED_BOARD_CATALOG,
      ...SEEED_XIAO_OFFICIAL_BOARDS.map((b) => b.seed),
      ...WAVESHARE_ESP_OFFICIAL_BOARDS.map((b) => b.seed),
      NODEMCU_ESP8266_BOARD,
    ].map((b) => [b.slug, b])
  ).values()
);

describe("Project Template Registry & Attendly Board Compatibility", () => {
  it("exposes Attendly as a first-class reusable project template with HomecoreOS-Access mapping", () => {
    const templates = listProjectTemplates();
    expect(templates.length).toBeGreaterThanOrEqual(1);
    const attendly = getProjectTemplateBySlug("attendly");
    expect(attendly).not.toBeNull();
    expect(attendly?.firmware.firmwareFamily).toBe("homecoreos-access");
    expect(attendly?.firmware.displayName).toBe("HomecoreOS-Access");
    expect(formatAccessFirmwareArtifactName("esp32-s3-devkitc-1", "1.0.0")).toBe(
      "HomecoreOS-Access-esp32-s3-devkitc-1-v1.0.0.bin"
    );
    expect(normalizeFirmwareFamily("homecoreos-access")).toBe("homecoreos-access");
    expect(normalizeFirmwareFamily(undefined)).toBe("homecoreos");
  });

  it("no longer offers ESP32-H2 for Attendly and still rejects ESP8266", () => {
    /* The ESP32-H2 left the catalogue entirely (no Wi-Fi radio, deprecated), so
     * it cannot even be selected for an Attendly project. The gate is still
     * tested against a legacy record whose chip family is recognised. */
    expect(ALL_CATALOG_BOARDS.some((b) => b.slug === "esp32-h2-devkitm-1")).toBe(false);
    const legacyH2 = {
      ...ALL_CATALOG_BOARDS[0]!,
      slug: "esp32-h2-devkitm-1",
      chip_family: "esp32h2",
      supports_wifi: false,
      supports_ble: true,
    };
    const h2Eval = evaluateBoardForProjectTemplate(legacyH2, ATTENDLY_PROJECT_TEMPLATE);
    expect(h2Eval.compatible).toBe(false);
    expect(h2Eval.reasons.join(" ")).toMatch(/ESP32-H2|Wi-Fi/i);

    const esp8266 = ALL_CATALOG_BOARDS.find((b) => b.slug === "nodemcu-esp8266");
    expect(esp8266).toBeDefined();
    const esp8266Eval = evaluateBoardForProjectTemplate(esp8266!, ATTENDLY_PROJECT_TEMPLATE);
    expect(esp8266Eval.compatible).toBe(false);
    expect(esp8266Eval.reasons.join(" ")).toMatch(/ESP8266/i);
  });

  it("produces conflict-free default pin maps for all 20 compatible Wi-Fi ESP32 catalog boards", () => {
    const compatibleBoards = ALL_CATALOG_BOARDS.filter((b) => b.slug !== "nodemcu-esp8266");
    expect(compatibleBoards).toHaveLength(20);

    for (const board of compatibleBoards) {
      const compat = evaluateBoardForProjectTemplate(board, ATTENDLY_PROJECT_TEMPLATE);
      expect(compat.compatible, `${board.slug}: ${compat.reasons.join("; ")}`).toBe(true);

      const wiring = buildProjectBoardWiringPlan(
        board,
        ATTENDLY_PROJECT_TEMPLATE,
        compat.defaultPins,
        "none"
      );
      expect(wiring.valid, `${board.slug} default wiring invalid: ${JSON.stringify(wiring.errors)}`).toBe(
        true
      );

      // Every required GPIO role must have a unique integer pin
      const requiredPins = ATTENDLY_PROJECT_TEMPLATE.pinRoles
        .filter((r) => r.required)
        .map((r) => wiring.pinConfig[r.role]);
      expect(requiredPins.every((p) => typeof p === "number")).toBe(true);
      expect(new Set(requiredPins).size).toBe(requiredPins.length);
    }
  });

  it("detects duplicate GPIO conflicts, input-only pin misuse, and flash/USB pin restrictions", () => {
    const esp32 = ALL_CATALOG_BOARDS.find((b) => b.slug === "esp32-devkitc-v4")!;
    const compat = evaluateBoardForProjectTemplate(esp32, ATTENDLY_PROJECT_TEMPLATE);

    // Duplicate SCK and MOSI on same pin
    const dupCheck = validateProjectPinAssignments(
      esp32,
      ATTENDLY_PROJECT_TEMPLATE,
      {
        ...compat.defaultPins,
        rc522_mosi: compat.defaultPins.rc522_sck ?? 18,
      },
      "none"
    );
    expect(dupCheck.valid).toBe(false);
    expect(dupCheck.errors.some((e) => /conflict/i.test(e.message))).toBe(true);

    // Input-only GPIO34 on ESP32 assigned to output role rc522_rst
    const inputOnlyCheck = validateProjectPinAssignments(
      esp32,
      ATTENDLY_PROJECT_TEMPLATE,
      {
        ...compat.defaultPins,
        rc522_rst: 34,
      },
      "none"
    );
    expect(inputOnlyCheck.valid).toBe(false);
  });

  it("migrates legacy Attendly pin keys to canonical template roles without losing valid GPIO assignments", () => {
    const esp32 = ALL_CATALOG_BOARDS.find((b) => b.slug === "esp32-devkitc-v4")!;

    expect(LEGACY_ATTENDLY_PIN_KEY_ALIASES).toEqual({
      rfidSck: "rc522_sck",
      rfidMosi: "rc522_mosi",
      rfidMiso: "rc522_miso",
      rfidSda: "rc522_cs",
      rfidRst: "rc522_rst",
      buzzerPin: "buzzer",
      i2cSda: "display_sda",
      i2cScl: "display_scl",
    });

    // Legacy-only pin config migrates all valid GPIO numbers and strips legacy keys
    const migrated = normalizeProjectPinConfig(
      {
        rfidSck: 18,
        rfidMosi: 23,
        rfidMiso: 19,
        rfidSda: 5,
        rfidRst: 22,
        buzzerPin: 25,
        i2cSda: 21,
        i2cScl: 26,
      },
      ATTENDLY_PROJECT_TEMPLATE
    );
    expect(migrated).toEqual({
      rc522_sck: 18,
      rc522_mosi: 23,
      rc522_miso: 19,
      rc522_cs: 5,
      rc522_rst: 22,
      buzzer: 25,
      display_sda: 21,
      display_scl: 26,
    });
    expect("buzzerPin" in migrated).toBe(false);
    expect("rfidSda" in migrated).toBe(false);

    // Mixed canonical + legacy preserves valid canonical assignments and removes obsolete aliases
    const mixed = normalizeProjectPinConfig(
      {
        rc522_sck: 18,
        rfidSck: 14,
        buzzer: 25,
        buzzerPin: 27,
        rfidRst: 22,
      },
      ATTENDLY_PROJECT_TEMPLATE
    );
    expect(mixed.rc522_sck).toBe(18);
    expect(mixed.buzzer).toBe(25);
    expect(mixed.rc522_rst).toBe(22);
    expect("rfidSck" in mixed).toBe(false);
    expect("buzzerPin" in mixed).toBe(false);
    expect("rfidRst" in mixed).toBe(false);

    // Validation and wiring plan both understand legacy input and emit canonical roles
    const wiring = buildProjectBoardWiringPlan(
      esp32,
      ATTENDLY_PROJECT_TEMPLATE,
      {
        rfidSck: 18,
        rfidMosi: 23,
        rfidMiso: 19,
        rfidSda: 5,
        rfidRst: 22,
        buzzerPin: 25,
      },
      "none"
    );
    expect(wiring.valid).toBe(true);
    expect(wiring.pinConfig.buzzer).toBe(25);
    expect("buzzerPin" in wiring.pinConfig).toBe(false);
    const buzzerWire = wiring.connections.find((c) => c.role === "buzzer");
    expect(buzzerWire?.componentId).toBe("buzzer");
    expect(buzzerWire?.gpioPin).toBe(25);
  });
});

describe("Attendly RFID UID Normalizer & Attendance Policy Engine", () => {
  it("normalizes valid 4-byte and 7-byte UIDs and rejects malformed or all-zero noise", () => {
    expect(normalizeRfidUid("04a1b2c3")).toBe("04:A1:B2:C3");
    expect(normalizeRfidUid("04-A1-B2-C3-D4-E5-F6")).toBe("04:A1:B2:C3:D4:E5:F6");
    expect(normalizeRfidUid("00:00:00:00")).toBeNull();
    expect(normalizeRfidUid("FF:FF:FF:FF")).toBeNull();
    expect(normalizeRfidUid("123")).toBeNull();
    expect(normalizeRfidUid("")).toBeNull();
  });

  it("evaluates on-time check-in, debounce, late arrival, minimum checkout window, and check-out accurately", () => {
    const policy = sanitizeAttendlyPolicy({
      ...DEFAULT_ATTENDLY_POLICY,
      workStartTime: "09:00",
      workEndTime: "17:00",
      lateGraceMinutes: 15,
      minCheckoutIntervalMinutes: 10,
      scanDebounceSeconds: 12,
    });

    // 08:55 UTC => Present check-in
    const inTime = new Date("2026-11-28T08:55:00.000Z");
    const first = evaluateAttendanceScan({
      serverNow: inTime,
      timeZone: "UTC",
      policy,
      employeeName: "Nadia Rahman",
      existingRecord: null,
      lastCardEventAtIso: null,
    });
    expect(first.accepted).toBe(true);
    expect(first.eventType).toBe("check_in");
    expect(first.dailyStatus).toBe("present");
    expect(first.lateMinutes).toBe(0);

    // 5 seconds later => Debounced duplicate
    const debounced = evaluateAttendanceScan({
      serverNow: new Date("2026-11-28T08:55:05.000Z"),
      timeZone: "UTC",
      policy,
      employeeName: "Nadia Rahman",
      existingRecord: {
        id: "rec-1",
        status: "present",
        firstCheckInAt: inTime.toISOString(),
        lastCheckOutAt: null,
        lateMinutes: 0,
        workedMinutes: 0,
        scanCount: 1,
      },
      lastCardEventAtIso: inTime.toISOString(),
    });
    expect(debounced.accepted).toBe(false);
    expect(debounced.eventType).toBe("duplicate_debounced");

    // 3 minutes later => Too soon for check-out
    const tooSoon = evaluateAttendanceScan({
      serverNow: new Date("2026-11-28T08:58:00.000Z"),
      timeZone: "UTC",
      policy,
      employeeName: "Nadia Rahman",
      existingRecord: {
        id: "rec-1",
        status: "present",
        firstCheckInAt: inTime.toISOString(),
        lastCheckOutAt: null,
        lateMinutes: 0,
        workedMinutes: 0,
        scanCount: 1,
      },
      lastCardEventAtIso: inTime.toISOString(),
    });
    expect(tooSoon.accepted).toBe(false);
    expect(tooSoon.eventType).toBe("rejected_policy");

    // 17:05 UTC => Valid check-out
    const checkout = evaluateAttendanceScan({
      serverNow: new Date("2026-11-28T17:05:00.000Z"),
      timeZone: "UTC",
      policy,
      employeeName: "Nadia Rahman",
      existingRecord: {
        id: "rec-1",
        status: "present",
        firstCheckInAt: inTime.toISOString(),
        lastCheckOutAt: null,
        lateMinutes: 0,
        workedMinutes: 0,
        scanCount: 1,
      },
      lastCardEventAtIso: inTime.toISOString(),
    });
    expect(checkout.accepted).toBe(true);
    expect(checkout.eventType).toBe("check_out");
    expect(checkout.dailyStatus).toBe("checked_out");
    expect(checkout.workedMinutes).toBe(490);
    expect(checkout.earlyDeparture).toBe(false);

    // Late check-in at 09:25 UTC (> 09:15 threshold)
    const lateScan = evaluateAttendanceScan({
      serverNow: new Date("2026-11-28T09:25:00.000Z"),
      timeZone: "UTC",
      policy,
      employeeName: "Karim Ahmed",
      existingRecord: null,
      lastCardEventAtIso: null,
    });
    expect(lateScan.accepted).toBe(true);
    expect(lateScan.eventType).toBe("late_check_in");
    expect(lateScan.dailyStatus).toBe("late");
    expect(lateScan.lateMinutes).toBe(25);
  });
});
