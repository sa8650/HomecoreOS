// Generates packages/shared/test/attendance-policy-vectors.json
import { writeFileSync } from "node:fs";
import {
  DEFAULT_ATTENDLY_POLICY,
  evaluateAttendanceScan,
  sanitizeAttendlyPolicy,
  type AttendlyPolicySettings,
} from "../src/projects/index";

/**
 * The vector base policy pins an explicit office window rather than inheriting
 * the shipped default. The shipped default is deliberately permissive (an
 * all-day window) so that upgrading a workspace that never configured hours
 * cannot start rejecting taps it used to accept; these vectors exist to pin the
 * window logic itself, so they state the window they test.
 */
const base = sanitizeAttendlyPolicy({
  ...DEFAULT_ATTENDLY_POLICY,
  timezone: "UTC",
  workingDays: [1, 2, 3, 4, 5],
  checkInOpenTime: "07:00",
  checkInCloseTime: "17:00",
  checkOutOpenTime: "07:00",
  checkOutCloseTime: "23:59",
});

const policy = (over: Partial<AttendlyPolicySettings>) => sanitizeAttendlyPolicy({ ...base, ...over });

type Case = {
  name: string;
  policy: AttendlyPolicySettings;
  nowIso: string;
  existing: null | {
    status: "present" | "late" | "checked_out";
    firstCheckInAt: string;
    lastCheckOutAt: string | null;
    lateMinutes: number;
    workedMinutes: number;
    scanCount: number;
  };
  lastCardEventAtIso: string | null;
};

const cases: Case[] = [
  { name: "on_time_check_in", policy: policy({}), nowIso: "2026-11-30T08:55:00Z", existing: null, lastCardEventAtIso: null },
  { name: "grace_boundary_exact_is_on_time", policy: policy({ lateGraceMinutes: 15 }), nowIso: "2026-11-30T09:15:00Z", existing: null, lastCardEventAtIso: null },
  { name: "grace_boundary_plus_one_is_late", policy: policy({ lateGraceMinutes: 15 }), nowIso: "2026-11-30T09:16:00Z", existing: null, lastCardEventAtIso: null },
  { name: "before_opening_rejected", policy: policy({}), nowIso: "2026-11-30T06:30:00Z", existing: null, lastCardEventAtIso: null },
  { name: "after_closing_rejected", policy: policy({}), nowIso: "2026-11-30T18:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "after_hours_allowed", policy: policy({ allowAfterHoursCheckIn: true }), nowIso: "2026-11-30T18:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "late_not_allowed", policy: policy({ allowLateCheckIn: false }), nowIso: "2026-11-30T09:40:00Z", existing: null, lastCardEventAtIso: null },
  { name: "debounce_within_window", policy: policy({ scanDebounceSeconds: 30 }), nowIso: "2026-11-30T09:00:10Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T09:00:00Z" },
  { name: "checkout_too_soon", policy: policy({ minCheckoutIntervalMinutes: 30 }), nowIso: "2026-11-30T09:10:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "checkout_window_not_open", policy: policy({ checkOutOpenTime: "16:00" }), nowIso: "2026-11-30T12:00:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "valid_checkout", policy: policy({}), nowIso: "2026-11-30T17:05:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "early_checkout_flagged", policy: policy({ allowEarlyCheckout: true }), nowIso: "2026-11-30T15:00:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "early_checkout_not_allowed", policy: policy({ allowEarlyCheckout: false }), nowIso: "2026-11-30T15:00:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "checkout_after_window_rejected", policy: policy({ allowLateCheckout: false }), nowIso: "2026-11-30T23:59:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "checkout_after_window_allowed", policy: policy({ allowLateCheckout: true }), nowIso: "2026-11-30T23:59:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "post_checkout_repeat_rejected", policy: policy({ allowRepeatCheckInAfterCheckout: false }), nowIso: "2026-11-30T17:30:00Z", existing: { status: "checked_out", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: "2026-11-30T17:05:00Z", lateMinutes: 0, workedMinutes: 490, scanCount: 2 }, lastCardEventAtIso: "2026-11-30T17:05:00Z" },
  { name: "post_checkout_repeat_allowed", policy: policy({ allowRepeatCheckInAfterCheckout: true, scanDebounceSeconds: 2 }), nowIso: "2026-11-30T17:30:00Z", existing: { status: "checked_out", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: "2026-11-30T17:05:00Z", lateMinutes: 0, workedMinutes: 490, scanCount: 2 }, lastCardEventAtIso: "2026-11-30T17:05:00Z" },
  { name: "check_in_only_repeat_ignore", policy: policy({ attendanceMode: "check_in_only", repeatCheckInPolicy: "ignore" }), nowIso: "2026-11-30T12:00:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "check_in_only_repeat_reject", policy: policy({ attendanceMode: "check_in_only", repeatCheckInPolicy: "reject" }), nowIso: "2026-11-30T12:00:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
  { name: "non_working_day_rejected", policy: policy({ enforceWorkingDays: true, workingDays: [1, 2, 3, 4, 5] }), nowIso: "2026-11-29T09:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "non_working_day_record_and_flag", policy: policy({ enforceWorkingDays: true, rejectedScanBehavior: "record_and_flag" }), nowIso: "2026-11-29T09:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "record_and_flag_before_opening", policy: policy({ rejectedScanBehavior: "record_and_flag" }), nowIso: "2026-11-30T06:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "record_and_flag_after_hours", policy: policy({ rejectedScanBehavior: "record_and_flag" }), nowIso: "2026-11-30T19:00:00Z", existing: null, lastCardEventAtIso: null },
  { name: "record_and_flag_does_not_bypass_min_interval", policy: policy({ rejectedScanBehavior: "record_and_flag", minCheckoutIntervalMinutes: 60 }), nowIso: "2026-11-30T09:10:00Z", existing: { status: "present", firstCheckInAt: "2026-11-30T08:55:00Z", lastCheckOutAt: null, lateMinutes: 0, workedMinutes: 0, scanCount: 1 }, lastCardEventAtIso: "2026-11-30T08:55:00Z" },
];

const out = cases.map((c) => {
  const result = evaluateAttendanceScan({
    serverNow: new Date(c.nowIso),
    timeZone: "UTC",
    policy: c.policy,
    employeeName: "Nadia Rahman",
    existingRecord: c.existing
      ? { id: "rec", ...c.existing }
      : null,
    lastCardEventAtIso: c.lastCardEventAtIso,
  });
  return {
    name: c.name,
    policy: c.policy,
    nowIso: c.nowIso,
    lastCardEventAtIso: c.lastCardEventAtIso,
    existing: c.existing,
    expect: {
      accepted: result.accepted,
      eventType: result.eventType,
      reasonCode: result.reasonCode,
      lateMinutes: result.lateMinutes,
      earlyDeparture: result.earlyDeparture,
      displayLine1: result.displayLine1,
      displayLine2: result.displayLine2,
    },
  };
});

writeFileSync(
  new URL("../test/attendance-policy-vectors.json", import.meta.url).pathname,
  JSON.stringify({ schema: 1, generatedBy: "packages/shared/scripts/generate-attendance-vectors.ts", cases: out }, null, 2) + "\n"
);
console.log(`wrote ${out.length} vectors`);
