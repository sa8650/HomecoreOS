import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateAttendanceScan,
  sanitizeAttendlyPolicy,
  type AttendlyCardStatus,
  type AttendlyPolicySettings,
} from "../src/projects/index";

/**
 * Cross-runtime conformance.
 *
 * The same JSON vectors are replayed by the firmware host test
 * `firmware/test/test_attendance_policy.c` after
 * `firmware/scripts/generate_attendance_policy_vectors.py` converts them to C.
 * The two implementations must agree on every field, so a change to either
 * side that is not mirrored fails CI here or in the Access host job.
 */
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

interface VectorCase {
  name: string;
  policy: AttendlyPolicySettings;
  nowIso: string;
  lastCardEventAtIso: string | null;
  existing: {
    status: "present" | "late" | "checked_out";
    firstCheckInAt: string;
    lastCheckOutAt: string | null;
    lateMinutes: number;
    workedMinutes: number;
    scanCount: number;
  } | null;
  expect: {
    accepted: boolean;
    eventType: string;
    reasonCode: string;
    lateMinutes: number;
    earlyDeparture: boolean;
    displayLine1: string;
    displayLine2: string;
  };
}

const vectors = JSON.parse(
  readFileSync(path.join(THIS_DIR, "attendance-policy-vectors.json"), "utf8")
) as { schema: number; cases: VectorCase[] };

describe("Attendly attendance policy — shared conformance vectors", () => {
  it("ships a non-trivial vector set", () => {
    expect(vectors.schema).toBe(1);
    expect(vectors.cases.length).toBeGreaterThanOrEqual(20);
  });

  for (const vector of vectors.cases) {
    it(`matches the firmware decision table: ${vector.name}`, () => {
      const policy = sanitizeAttendlyPolicy(vector.policy);
      const result = evaluateAttendanceScan({
        serverNow: new Date(vector.nowIso),
        timeZone: policy.timezone,
        policy,
        employeeName: "Nadia Rahman",
        existingRecord: vector.existing
          ? { id: "rec", ...vector.existing }
          : null,
        lastCardEventAtIso: vector.lastCardEventAtIso,
      });

      expect({
        accepted: result.accepted,
        eventType: result.eventType,
        reasonCode: result.reasonCode,
        lateMinutes: result.lateMinutes,
        earlyDeparture: result.earlyDeparture,
        displayLine1: result.displayLine1,
        displayLine2: result.displayLine2,
      }).toEqual(vector.expect);
    });
  }
});

describe("Attendly policy sanitising", () => {
  it("defaults every new field and clamps out-of-range values", () => {
    const p = sanitizeAttendlyPolicy({
      lateGraceMinutes: 1000,
      minCheckoutIntervalMinutes: -5,
      scanDebounceSeconds: 1,
      workingDays: [9, 3, 3, 1],
      attendanceMode: "nonsense",
      repeatCheckInPolicy: "nope",
      rejectedScanBehavior: "maybe",
      timezone: "Not/AZone",
    });
    expect(p.lateGraceMinutes).toBe(240);
    expect(p.minCheckoutIntervalMinutes).toBe(0);
    expect(p.scanDebounceSeconds).toBe(2);
    expect(p.workingDays).toEqual([1, 3]);
    expect(p.attendanceMode).toBe("check_in_out");
    expect(p.repeatCheckInPolicy).toBe("ignore");
    expect(p.rejectedScanBehavior).toBe("reject");
    expect(p.timezone).toBe("UTC");
    // check-in window falls back to the shift start/end it was derived from.
    expect(p.checkInOpenTime).toBe("09:00");
    expect(p.checkInCloseTime).toBe("17:00");
  });
});

describe("Attendly card status values used by the log", () => {
  it("keeps management events distinct from attendance event names", () => {
    /* The Attendance Log must distinguish card management from attendance.
     * These are the only management event names the Worker may persist, and
     * none of them is an attendance decision. */
    const management = ["enrolled", "card_replaced", "card_activated", "card_deactivated"];
    const attendance = ["check_in", "late_check_in", "check_out"];
    for (const name of management) {
      expect(attendance).not.toContain(name);
    }

    const statuses: AttendlyCardStatus[] = ["active", "deactivated", "lost", "replaced"];
    expect(statuses).toContain("active");
  });
});
