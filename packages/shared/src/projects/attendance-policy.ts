import { DEFAULT_ATTENDLY_POLICY } from "./templates";
import type {
  AttendlyAttendanceMode,
  AttendlyDailyStatus,
  AttendlyPolicyReasonCode,
  AttendlyPolicySettings,
  AttendlyRepeatCheckInPolicy,
  AttendlyRejectedScanBehavior,
  AttendlyScanEventType,
} from "./types";

/**
 * ============================================================================
 * Attendly attendance policy engine
 * ============================================================================
 *
 * This module is the ONE definition of an attendance decision. The Worker calls
 * `evaluateAttendanceScan()` for every online scan. The HomecoreOS-Access
 * firmware caches `AttendlyPolicySettings` (plus `policyVersion`) and re-runs the
 * identical algorithm on the board while it has no uplink
 * (`firmware/access/main/attendance_policy.c`).
 *
 * Rules for keeping both implementations identical:
 *
 *   1. Integer minutes-of-day only. No floating point, no locale formatting.
 *   2. The same ordered chain of checks (see `evaluateAttendanceScan`).
 *   3. The same nullable-daily-record input shape.
 *   4. The shared test vectors in
 *      `packages/shared/test/attendance-policy-vectors.json` are executed both
 *      by Vitest (TypeScript) and by the firmware host test
 *      (`firmware/test/test_attendance_policy.c`). A divergence fails CI.
 *
 * Any change to one side must land with new vectors that both sides run.
 */

export function normalizeRfidUid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^0x/i, "")
    .replace(/[:\-\s]/g, "")
    .toUpperCase();

  // Valid ISO14443A UIDs are 4, 7, or 10 bytes (allow 4..10 bytes = 8..20 even hex chars)
  if (
    cleaned.length < 8 ||
    cleaned.length > 20 ||
    cleaned.length % 2 !== 0 ||
    !/^[0-9A-F]+$/.test(cleaned)
  ) {
    return null;
  }

  // Reject degenerate all-00 or all-FF bus noise reads
  if (/^0+$/.test(cleaned) || /^F+$/.test(cleaned)) {
    return null;
  }

  const bytes: string[] = [];
  for (let i = 0; i < cleaned.length; i += 2) {
    bytes.push(cleaned.slice(i, i + 2));
  }
  return bytes.join(":");
}

export function isValidHhMm(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = value.trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return false;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

export function parseHhMmToMinutes(hhmm: string): number {
  const m = hhmm.trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return 9 * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isValidIanaTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

const REPEAT_POLICIES: readonly AttendlyRepeatCheckInPolicy[] = [
  "ignore",
  "flag_duplicate",
  "reject",
];

const REJECTED_SCAN_BEHAVIORS: readonly AttendlyRejectedScanBehavior[] = [
  "reject",
  "record_and_flag",
];

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeWorkingDays(raw: unknown): number[] {
  const fallback = [...DEFAULT_ATTENDLY_POLICY.workingDays];
  if (!Array.isArray(raw)) return fallback;
  const valid = raw
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  if (valid.length === 0) return fallback;
  return Array.from(new Set(valid)).sort((a, b) => a - b);
}

/**
 * Normalises any stored/partial policy object into a complete, valid policy.
 *
 * Unknown fields are dropped; every field is clamped to its documented range.
 * This is what the Worker persists and what the board receives, so the board
 * never has to defend against a malformed policy of its own.
 */
export function sanitizeAttendlyPolicy(
  partial?: Partial<AttendlyPolicySettings> | Record<string, unknown> | null
): AttendlyPolicySettings {
  const src = (partial ?? {}) as Record<string, unknown>;

  const attendanceMode: AttendlyAttendanceMode =
    src.attendanceMode === "check_in_only" ? "check_in_only" : "check_in_out";

  const workStartTime = isValidHhMm(src.workStartTime)
    ? src.workStartTime.trim()
    : DEFAULT_ATTENDLY_POLICY.workStartTime;
  const workEndTime = isValidHhMm(src.workEndTime)
    ? src.workEndTime.trim()
    : DEFAULT_ATTENDLY_POLICY.workEndTime;

  const checkInOpenTime = isValidHhMm(src.checkInOpenTime)
    ? src.checkInOpenTime.trim()
    : workStartTime;
  const checkInCloseTime = isValidHhMm(src.checkInCloseTime)
    ? src.checkInCloseTime.trim()
    : workEndTime;

  const checkOutOpenTime = isValidHhMm(src.checkOutOpenTime)
    ? src.checkOutOpenTime.trim()
    : workStartTime;
  const checkOutCloseTime = isValidHhMm(src.checkOutCloseTime)
    ? src.checkOutCloseTime.trim()
    : workEndTime;

  const repeatCheckInPolicy: AttendlyRepeatCheckInPolicy = REPEAT_POLICIES.includes(
    src.repeatCheckInPolicy as AttendlyRepeatCheckInPolicy
  )
    ? (src.repeatCheckInPolicy as AttendlyRepeatCheckInPolicy)
    : DEFAULT_ATTENDLY_POLICY.repeatCheckInPolicy;

  const rejectedScanBehavior: AttendlyRejectedScanBehavior = REJECTED_SCAN_BEHAVIORS.includes(
    src.rejectedScanBehavior as AttendlyRejectedScanBehavior
  )
    ? (src.rejectedScanBehavior as AttendlyRejectedScanBehavior)
    : DEFAULT_ATTENDLY_POLICY.rejectedScanBehavior;

  const bool = (val: unknown, fallback: boolean): boolean =>
    typeof val === "boolean" ? val : fallback;

  return {
    attendanceMode,

    checkInOpenTime,
    checkInCloseTime,
    workStartTime,
    workEndTime,
    lateGraceMinutes: clampInt(
      src.lateGraceMinutes,
      DEFAULT_ATTENDLY_POLICY.lateGraceMinutes,
      0,
      240
    ),
    allowLateCheckIn: bool(src.allowLateCheckIn, DEFAULT_ATTENDLY_POLICY.allowLateCheckIn),
    allowAfterHoursCheckIn: bool(
      src.allowAfterHoursCheckIn,
      DEFAULT_ATTENDLY_POLICY.allowAfterHoursCheckIn
    ),

    checkOutOpenTime,
    checkOutCloseTime,
    earlyDepartureGraceMinutes: clampInt(
      src.earlyDepartureGraceMinutes,
      DEFAULT_ATTENDLY_POLICY.earlyDepartureGraceMinutes,
      0,
      240
    ),
    allowEarlyCheckout: bool(
      src.allowEarlyCheckout,
      DEFAULT_ATTENDLY_POLICY.allowEarlyCheckout
    ),
    allowLateCheckout: bool(src.allowLateCheckout, DEFAULT_ATTENDLY_POLICY.allowLateCheckout),
    minCheckoutIntervalMinutes: clampInt(
      src.minCheckoutIntervalMinutes,
      DEFAULT_ATTENDLY_POLICY.minCheckoutIntervalMinutes,
      0,
      480
    ),

    scanDebounceSeconds: clampInt(
      src.scanDebounceSeconds,
      DEFAULT_ATTENDLY_POLICY.scanDebounceSeconds,
      2,
      300
    ),
    repeatCheckInPolicy,
    allowRepeatCheckInAfterCheckout: bool(
      src.allowRepeatCheckInAfterCheckout,
      DEFAULT_ATTENDLY_POLICY.allowRepeatCheckInAfterCheckout
    ),

    workingDays: sanitizeWorkingDays(src.workingDays),
    enforceWorkingDays: bool(
      src.enforceWorkingDays,
      DEFAULT_ATTENDLY_POLICY.enforceWorkingDays
    ),

    rejectedScanBehavior,

    timezone: isValidIanaTimeZone(src.timezone)
      ? (src.timezone as string).trim()
      : DEFAULT_ATTENDLY_POLICY.timezone,
  };
}

export interface LocalWallTime {
  dateKey: string; // YYYY-MM-DD
  minutesOfDay: number; // 0..1439
  /** 0 = Sunday … 6 = Saturday, in the resolved timezone. */
  isoWeekday: number;
  timeLabel: string; // HH:MM:SS
  shortTimeLabel: string; // HH:MM
  timeZone: string;
}

export function resolveLocalWallTime(
  instant: Date,
  requestedTimeZone?: string | null
): LocalWallTime {
  const tz = isValidIanaTimeZone(requestedTimeZone) ? requestedTimeZone.trim() : "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(instant);

  const pick = (type: string, fallback: string): string =>
    parts.find((p) => p.type === type)?.value ?? fallback;

  const year = pick("year", "1970");
  const month = pick("month", "01");
  const day = pick("day", "01");
  const rawHour = Number(pick("hour", "00")) % 24;
  const rawMin = Number(pick("minute", "00"));
  const rawSec = Number(pick("second", "00"));

  const hh = String(rawHour).padStart(2, "0");
  const mm = String(rawMin).padStart(2, "0");
  const ss = String(rawSec).padStart(2, "0");

  const WEEKDAYS: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const weekdayLabel = pick("weekday", "Sun");
  const isoWeekday = WEEKDAYS[weekdayLabel] ?? 0;

  return {
    dateKey: `${year}-${month}-${day}`,
    minutesOfDay: rawHour * 60 + rawMin,
    isoWeekday,
    timeLabel: `${hh}:${mm}:${ss}`,
    shortTimeLabel: `${hh}:${mm}`,
    timeZone: tz,
  };
}

export interface ExistingDailyAttendanceSnapshot {
  id: string;
  status: AttendlyDailyStatus;
  /** ISO instant. */
  firstCheckInAt: string;
  /** ISO instant. */
  lastCheckOutAt: string | null;
  lateMinutes: number;
  workedMinutes: number;
  scanCount: number;
}

export type AttendlyBuzzerTone =
  | "success_in"
  | "success_late"
  | "success_out"
  | "enrolled"
  /** Short read-blip: the reader saw a *new* card during live enrollment. */
  | "detected"
  | "warn_duplicate"
  | "error_rejected";

/** How a realtime event should be summarised for the UI. */
export interface AttendanceScanEvaluation {
  accepted: boolean;
  eventType: AttendlyScanEventType;
  attendanceDate: string;
  localTimeLabel: string;
  dailyStatus: AttendlyDailyStatus | null;
  lateMinutes: number;
  earlyDeparture: boolean;
  workedMinutes: number;
  rejectionReason: string | null;
  /** Machine-readable reason code, mirrored by the firmware. */
  reasonCode: AttendlyPolicyReasonCode;
  buzzerTone: AttendlyBuzzerTone;
  displayLine1: string;
  displayLine2: string;
}

/**
 * Canonical display text. The firmware renderer uses the same 16-column
 * truncation so a board and the cloud show identical wording.
 */
export function truncateDisplayText(input: string, maxLen = 16): string {
  const clean = input.replace(/[^\x20-\x7E]/g, "").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen);
}

/** HH:MM without seconds, the form the board renders. */
function formatMinutesOfDay(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function inWorkingDays(isoWeekday: number, policy: AttendlyPolicySettings): boolean {
  return policy.workingDays.includes(isoWeekday);
}

function rejected(
  params: {
    eventType: AttendlyScanEventType;
    reasonCode: AttendlyPolicyReasonCode;
    reason: string;
    height?: "duplicate" | "error";
  },
  context: {
    wall: LocalWallTime;
    existingRecord: ExistingDailyAttendanceSnapshot | null;
    shortName: string;
    line2: string;
  }
): AttendanceScanEvaluation {
  return {
    accepted: false,
    eventType: params.eventType,
    attendanceDate: context.wall.dateKey,
    localTimeLabel: context.wall.shortTimeLabel,
    dailyStatus: context.existingRecord?.status ?? null,
    lateMinutes: context.existingRecord?.lateMinutes ?? 0,
    earlyDeparture: false,
    workedMinutes: context.existingRecord?.workedMinutes ?? 0,
    rejectionReason: params.reason,
    reasonCode: params.reasonCode,
    buzzerTone: params.height === "error" ? "error_rejected" : "warn_duplicate",
    displayLine1: context.shortName,
    displayLine2: context.line2,
  };
}

/**
 * The single attendance decision function.
 *
 * Check order (the firmware mirror MUST keep this exact order):
 *
 *   1. Debounce: same card inside `scanDebounceSeconds` → duplicate.
 *   2. Non-working day (when enforced) → rejected_non_working_day.
 *   3. No daily record yet → check-in path:
 *        3a. before `checkInOpenTime` → rejected (too early, unless
 *            `rejectedScanBehavior = record_and_flag`).
 *        3b. after `checkInCloseTime` → rejected_after_hours unless
 *            `allowAfterHoursCheckIn`.
 *        3c. after `workStartTime + lateGraceMinutes` → late_check_in, unless
 *            `allowLateCheckIn` is false → rejected_policy.
 *        3d. otherwise check_in.
 *   4. Daily record exists and a check-out already happened:
 *        4a. `allowRepeatCheckInAfterCheckout` → new check-in pass (re-enters 3a-c
 *            using the same window); the caller resets the daily record.
 *        4b. otherwise → rejected (shift_already_completed).
 *   5. Daily record exists, employee still checked in:
 *        5a. `attendanceMode = check_in_only` → repeat check-in handling.
 *        5b. before `checkOutOpenTime` → rejected (checkout_not_yet_open).
 *        5c. before `checkIn + minCheckoutIntervalMinutes` → rejected.
 *        5d. after `checkOutCloseTime` → rejected unless `allowLateCheckout`.
 *        5e. earlier than `workEndTime - earlyDepartureGraceMinutes` →
 *            rejected unless `allowEarlyCheckout` (recorded with
 *            earlyDeparture = true).
 *        5f. otherwise check_out.
 */
export function evaluateAttendanceScan(params: {
  serverNow: Date;
  timeZone: string;
  policy: AttendlyPolicySettings;
  employeeName: string;
  existingRecord: ExistingDailyAttendanceSnapshot | null;
  lastCardEventAtIso?: string | null;
}): AttendanceScanEvaluation {
  const { serverNow, timeZone, policy, employeeName, existingRecord, lastCardEventAtIso } =
    params;
  // The policy carries the workspace timezone; the explicit argument wins only
  // when it is a valid IANA zone (callers pass the project's own timezone).
  const wall = resolveLocalWallTime(
    serverNow,
    isValidIanaTimeZone(timeZone) ? timeZone : policy.timezone
  );
  const shortName = truncateDisplayText(employeeName || "Employee", 16);
  const ctx = { wall, existingRecord, shortName, line2: "" };

  // ---- 1. Debounce -------------------------------------------------------
  if (lastCardEventAtIso) {
    const prevMs = Date.parse(lastCardEventAtIso);
    if (Number.isFinite(prevMs)) {
      const deltaSec = (serverNow.getTime() - prevMs) / 1000;
      if (deltaSec >= 0 && deltaSec < policy.scanDebounceSeconds) {
        const remaining = Math.ceil(policy.scanDebounceSeconds - deltaSec);
        return rejected(
          {
            eventType: "duplicate_debounced",
            reasonCode: "duplicate_debounced",
            reason: `Duplicate scan ignored (${remaining}s debounce window).`,
            height: "duplicate",
          },
          { ...ctx, line2: "Already Scanned" }
        );
      }
    }
  }

  // ---- 2. Working days ---------------------------------------------------
  //
  // `record_and_flag` only ever turns an *arrival-time* rejection into a stored,
  // review-flagged check-in. State-machine rejections (already checked in,
  // already checked out, check-out too soon) stay rejections on both sides:
  // recording those would corrupt the daily record.
  const nonWorkingDay = policy.enforceWorkingDays && !inWorkingDays(wall.isoWeekday, policy);
  if (nonWorkingDay && policy.rejectedScanBehavior !== "record_and_flag") {
    return rejected(
      {
        eventType: "rejected_non_working_day",
        reasonCode: "non_working_day",
        reason: "Today is a non-working day for this workspace.",
        height: "error",
      },
      { ...ctx, line2: "Non-Working Day" }
    );
  }

  const checkInOpen = parseHhMmToMinutes(policy.checkInOpenTime);
  const checkInClose = parseHhMmToMinutes(policy.checkInCloseTime);
  const workStart = parseHhMmToMinutes(policy.workStartTime);
  const workEnd = parseHhMmToMinutes(policy.workEndTime);
  const checkOutOpen = parseHhMmToMinutes(policy.checkOutOpenTime);
  const checkOutClose = parseHhMmToMinutes(policy.checkOutCloseTime);

  // ---- 3. Check-in -------------------------------------------------------
  if (
    !existingRecord ||
    (existingRecord.lastCheckOutAt && policy.allowRepeatCheckInAfterCheckout)
  ) {
    const flagged = nonWorkingDay || policy.rejectedScanBehavior === "record_and_flag";

    // 3a. Too early.
    if (wall.minutesOfDay < checkInOpen) {
      if (flagged) {
        return flaggedCheckIn(wall, shortName, "before opening", workStart, "check_in_not_open_yet");
      }
      return rejected(
        {
          eventType: "rejected_policy",
          reasonCode: "check_in_not_open_yet",
          reason: `Check-in opens at ${formatMinutesOfDay(checkInOpen)}.`,
          height: "error",
        },
        { ...ctx, line2: "Opens Later" }
      );
    }

    // 3b. After the check-in window.
    if (wall.minutesOfDay > checkInClose) {
      if (!policy.allowAfterHoursCheckIn && flagged) {
        return flaggedCheckIn(wall, shortName, "after hours", workStart, "check_in_window_closed");
      }
      if (!policy.allowAfterHoursCheckIn) {
        return rejected(
          {
            eventType: "rejected_after_hours",
            reasonCode: "check_in_window_closed",
            reason: `Check-in closed at ${formatMinutesOfDay(checkInClose)}.`,
            height: "error",
          },
          { ...ctx, line2: "Check-In Closed" }
        );
      }
      const lateMinutes = wall.minutesOfDay - workStart;
      return {
        accepted: true,
        eventType: "late_check_in",
        attendanceDate: wall.dateKey,
        localTimeLabel: wall.shortTimeLabel,
        dailyStatus: "late",
        lateMinutes,
        earlyDeparture: false,
        workedMinutes: 0,
        rejectionReason: "After-hours check-in recorded (allowed by policy).",
        reasonCode: "ok",
        buzzerTone: "success_late",
        displayLine1: shortName,
        displayLine2: `Late ${wall.shortTimeLabel}`,
      };
    }

    // 3c. Late.
    const lateThreshold = workStart + policy.lateGraceMinutes;
    if (wall.minutesOfDay > lateThreshold) {
      if (!policy.allowLateCheckIn && flagged) {
        return flaggedCheckIn(
          wall,
          shortName,
          "after the grace period",
          workStart,
          "check_in_window_closed"
        );
      }
      if (!policy.allowLateCheckIn) {
        return rejected(
          {
            eventType: "rejected_policy",
            reasonCode: "check_in_window_closed",
            reason: `Late check-in is not allowed (grace ends ${formatMinutesOfDay(lateThreshold)}).`,
            height: "error",
          },
          { ...ctx, line2: "Too Late" }
        );
      }
      const lateMinutes = wall.minutesOfDay - workStart;
      return {
        accepted: true,
        eventType: "late_check_in",
        attendanceDate: wall.dateKey,
        localTimeLabel: wall.shortTimeLabel,
        dailyStatus: "late",
        lateMinutes,
        earlyDeparture: false,
        workedMinutes: 0,
        rejectionReason: null,
        reasonCode: "ok",
        buzzerTone: "success_late",
        displayLine1: shortName,
        displayLine2: `Late ${wall.shortTimeLabel}`,
      };
    }

    // 3d. On time.
    return {
      accepted: true,
      eventType: "check_in",
      attendanceDate: wall.dateKey,
      localTimeLabel: wall.shortTimeLabel,
      dailyStatus: "present",
      lateMinutes: 0,
      earlyDeparture: false,
      workedMinutes: 0,
      rejectionReason: null,
      reasonCode: "ok",
      buzzerTone: "success_in",
      displayLine1: shortName,
      displayLine2: `In ${wall.shortTimeLabel}`,
    };
  }

  // ---- 4. Already checked out today -------------------------------------
  if (existingRecord.lastCheckOutAt) {
    return rejected(
      {
        eventType: "rejected_policy",
        reasonCode: "shift_already_completed",
        reason: "Employee has already checked out for today.",
        height: "error",
      },
      { ...ctx, line2: "Shift Completed" }
    );
  }

  // ---- 5. Repeat check-in / check-out -----------------------------------
  if (policy.attendanceMode === "check_in_only") {
    return repeatCheckIn(policy, ctx);
  }

  const firstInMs = Date.parse(existingRecord.firstCheckInAt);
  const elapsedMinutes = Number.isFinite(firstInMs)
    ? Math.max(0, Math.floor((serverNow.getTime() - firstInMs) / 60000))
    : 0;

  // 5b. Check-out window not open yet.
  if (wall.minutesOfDay < checkOutOpen) {
    if (elapsedMinutes < policy.minCheckoutIntervalMinutes) {
      return rejected(
        {
          eventType: "rejected_policy",
          reasonCode: "checkout_too_soon",
          reason: `Minimum ${policy.minCheckoutIntervalMinutes} min required between check-in and check-out.`,
          height: "duplicate",
        },
        {
          ...ctx,
          line2: `Wait ${policy.minCheckoutIntervalMinutes - elapsedMinutes}m Out`,
        }
      );
    }
    return rejected(
      {
        eventType: "rejected_policy",
        reasonCode: "checkout_not_yet_open",
        reason: `Check-out opens at ${formatMinutesOfDay(checkOutOpen)}.`,
        height: "duplicate",
      },
      { ...ctx, line2: `Out Opens ${formatMinutesOfDay(checkOutOpen)}` }
    );
  }

  // 5c. Minimum interval between check-in and check-out.
  if (elapsedMinutes < policy.minCheckoutIntervalMinutes) {
    return rejected(
      {
        eventType: "rejected_policy",
        reasonCode: "checkout_too_soon",
        reason: `Minimum ${policy.minCheckoutIntervalMinutes} min required between check-in and check-out.`,
        height: "duplicate",
      },
      {
        ...ctx,
        line2: `Wait ${policy.minCheckoutIntervalMinutes - elapsedMinutes}m Out`,
      }
    );
  }

  // 5d. After the check-out window.
  if (wall.minutesOfDay > checkOutClose && !policy.allowLateCheckout) {
    return rejected(
      {
        eventType: "rejected_after_hours",
        reasonCode: "checkout_window_closed",
        reason: `Check-out closed at ${formatMinutesOfDay(checkOutClose)}.`,
        height: "error",
      },
      { ...ctx, line2: "Check-Out Closed" }
    );
  }

  // 5e. Early departure.
  const earlyThreshold = workEnd - policy.earlyDepartureGraceMinutes;
  const earlyDeparture = wall.minutesOfDay < earlyThreshold;
  if (earlyDeparture && !policy.allowEarlyCheckout) {
    return rejected(
      {
        eventType: "rejected_policy",
        reasonCode: "early_checkout_not_allowed",
        reason: `Early check-out is not allowed before ${formatMinutesOfDay(earlyThreshold)}.`,
        height: "duplicate",
      },
      { ...ctx, line2: "Too Early Out" }
    );
  }

  // 5f. Check-out.
  return {
    accepted: true,
    eventType: "check_out",
    attendanceDate: wall.dateKey,
    localTimeLabel: wall.shortTimeLabel,
    dailyStatus: "checked_out",
    lateMinutes: existingRecord.lateMinutes,
    earlyDeparture,
    workedMinutes: elapsedMinutes,
    rejectionReason: earlyDeparture
      ? "Early check-out recorded (allowed by policy)."
      : null,
    reasonCode: "ok",
    buzzerTone: "success_out",
    displayLine1: shortName,
    displayLine2: `Out ${wall.shortTimeLabel}`,
  };
}

function repeatCheckIn(
  policy: AttendlyPolicySettings,
  ctx: {
    wall: LocalWallTime;
    existingRecord: ExistingDailyAttendanceSnapshot | null;
    shortName: string;
    line2: string;
  }
): AttendanceScanEvaluation {
  switch (policy.repeatCheckInPolicy) {
    case "ignore":
      return rejected(
        {
          eventType: "duplicate_debounced",
          reasonCode: "already_checked_in",
          reason: "Already checked in today; repeat scan ignored by policy.",
          height: "duplicate",
        },
        { ...ctx, line2: "Already In Today" }
      );
    case "flag_duplicate":
      return rejected(
        {
          eventType: "rejected_policy",
          reasonCode: "already_checked_in",
          reason: "Already checked in today; repeat scan flagged.",
          height: "duplicate",
        },
        { ...ctx, line2: "Already In Today" }
      );
    case "reject":
    default:
      return rejected(
        {
          eventType: "rejected_policy",
          reasonCode: "already_checked_in",
          reason: "Check-in already recorded for today (Check-In Only mode).",
          height: "duplicate",
        },
        { ...ctx, line2: "Already In Today" }
      );
  }
}

/**
 * `rejectedScanBehavior = record_and_flag`: an arrival-time rejection (before
 * the window, after hours, after the grace period) is stored as a real
 * attendance event — never silently dropped — and carries a review flag.
 *
 * Mirrored exactly by `hc_policy_evaluate()`'s flagged branch.
 */
function flaggedCheckIn(
  wall: LocalWallTime,
  shortName: string,
  why: string,
  workStart: number,
  reasonCode: AttendlyPolicyReasonCode
): AttendanceScanEvaluation {
  const isLate = wall.minutesOfDay > workStart;
  return {
    accepted: true,
    eventType: isLate ? "late_check_in" : "check_in",
    attendanceDate: wall.dateKey,
    localTimeLabel: wall.shortTimeLabel,
    dailyStatus: isLate ? "late" : "present",
    lateMinutes: isLate ? wall.minutesOfDay - workStart : 0,
    earlyDeparture: false,
    workedMinutes: 0,
    rejectionReason: `Recorded ${why} (policy allows record-and-flag).`,
    reasonCode,
    buzzerTone: "success_in",
    displayLine1: shortName,
    displayLine2: `In ${wall.shortTimeLabel}`,
  };
}

export function formatWorkedDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "0m";
  const hrs = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  if (hrs <= 0) return `${mins}m`;
  if (mins <= 0) return `${hrs}h`;
  return `${hrs}h ${mins}m`;
}

/**
 * Stable fingerprint of the *behavioural* content of a policy.
 *
 * Stored on every attendance decision so a historical record always states the
 * rules it was judged against, and bumped (via the Worker) as
 * `projects.settings.policyVersion` whenever the policy changes.
 */
export function computeAttendancePolicyFingerprint(policy: AttendlyPolicySettings): string {
  const canonical = [
    policy.attendanceMode,
    policy.checkInOpenTime,
    policy.checkInCloseTime,
    policy.workStartTime,
    policy.workEndTime,
    policy.lateGraceMinutes,
    policy.allowLateCheckIn ? 1 : 0,
    policy.allowAfterHoursCheckIn ? 1 : 0,
    policy.checkOutOpenTime,
    policy.checkOutCloseTime,
    policy.earlyDepartureGraceMinutes,
    policy.allowEarlyCheckout ? 1 : 0,
    policy.allowLateCheckout ? 1 : 0,
    policy.minCheckoutIntervalMinutes,
    policy.scanDebounceSeconds,
    policy.repeatCheckInPolicy,
    policy.allowRepeatCheckInAfterCheckout ? 1 : 0,
    policy.workingDays.join(","),
    policy.enforceWorkingDays ? 1 : 0,
    policy.rejectedScanBehavior,
    policy.timezone,
  ].join("|");

  // FNV-1a 32-bit, rendered as 8 hex chars. Small enough for the board's
  // policy fingerprint too, and only ever compared for equality.
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
