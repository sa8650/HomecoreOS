import { DEFAULT_ATTENDLY_POLICY } from "./templates";
import type {
  AttendlyDailyStatus,
  AttendlyPolicySettings,
  AttendlyScanEventType,
} from "./types";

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

export function sanitizeAttendlyPolicy(
  partial?: Partial<AttendlyPolicySettings> | Record<string, unknown> | null
): AttendlyPolicySettings {
  const src = (partial ?? {}) as Record<string, unknown>;
  const clampInt = (val: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };

  return {
    attendanceMode:
      src.attendanceMode === "check_in_only" ? "check_in_only" : "check_in_out",
    workStartTime: isValidHhMm(src.workStartTime)
      ? src.workStartTime.trim()
      : DEFAULT_ATTENDLY_POLICY.workStartTime,
    workEndTime: isValidHhMm(src.workEndTime)
      ? src.workEndTime.trim()
      : DEFAULT_ATTENDLY_POLICY.workEndTime,
    lateGraceMinutes: clampInt(
      src.lateGraceMinutes,
      DEFAULT_ATTENDLY_POLICY.lateGraceMinutes,
      0,
      240
    ),
    earlyDepartureGraceMinutes: clampInt(
      src.earlyDepartureGraceMinutes,
      DEFAULT_ATTENDLY_POLICY.earlyDepartureGraceMinutes,
      0,
      240
    ),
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
    allowRepeatCheckInAfterCheckout:
      typeof src.allowRepeatCheckInAfterCheckout === "boolean"
        ? src.allowRepeatCheckInAfterCheckout
        : DEFAULT_ATTENDLY_POLICY.allowRepeatCheckInAfterCheckout,
  };
}

export interface LocalWallTime {
  dateKey: string; // YYYY-MM-DD
  minutesOfDay: number; // 0..1439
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

  return {
    dateKey: `${year}-${month}-${day}`,
    minutesOfDay: rawHour * 60 + rawMin,
    timeLabel: `${hh}:${mm}:${ss}`,
    shortTimeLabel: `${hh}:${mm}`,
    timeZone: tz,
  };
}

export interface ExistingDailyAttendanceSnapshot {
  id: string;
  status: AttendlyDailyStatus;
  firstCheckInAt: string;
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
  | "warn_duplicate"
  | "error_rejected";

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
  buzzerTone: AttendlyBuzzerTone;
  displayLine1: string;
  displayLine2: string;
}

function truncateDisplayText(input: string, maxLen = 16): string {
  const clean = input.replace(/[^\x20-\x7E]/g, "").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen);
}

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
  const wall = resolveLocalWallTime(serverNow, timeZone);
  const shortName = truncateDisplayText(employeeName || "Employee", 16);

  // 1. Server-side debounce protection
  if (lastCardEventAtIso) {
    const prevMs = Date.parse(lastCardEventAtIso);
    if (Number.isFinite(prevMs)) {
      const deltaSec = (serverNow.getTime() - prevMs) / 1000;
      if (deltaSec >= 0 && deltaSec < policy.scanDebounceSeconds) {
        return {
          accepted: false,
          eventType: "duplicate_debounced",
          attendanceDate: wall.dateKey,
          localTimeLabel: wall.shortTimeLabel,
          dailyStatus: existingRecord?.status ?? null,
          lateMinutes: existingRecord?.lateMinutes ?? 0,
          earlyDeparture: false,
          workedMinutes: existingRecord?.workedMinutes ?? 0,
          rejectionReason: `Duplicate scan ignored (${Math.ceil(
            policy.scanDebounceSeconds - deltaSec
          )}s debounce window).`,
          buzzerTone: "warn_duplicate",
          displayLine1: shortName,
          displayLine2: "Already Scanned",
        };
      }
    }
  }

  const startMinutes = parseHhMmToMinutes(policy.workStartTime);
  const endMinutes = parseHhMmToMinutes(policy.workEndTime);

  // 2. First scan of the day => Check-In (Present or Late)
  if (!existingRecord) {
    const lateThreshold = startMinutes + policy.lateGraceMinutes;
    const isLate = wall.minutesOfDay > lateThreshold;
    const lateMinutes = isLate ? Math.max(1, wall.minutesOfDay - startMinutes) : 0;

    return {
      accepted: true,
      eventType: isLate ? "late_check_in" : "check_in",
      attendanceDate: wall.dateKey,
      localTimeLabel: wall.shortTimeLabel,
      dailyStatus: isLate ? "late" : "present",
      lateMinutes,
      earlyDeparture: false,
      workedMinutes: 0,
      rejectionReason: null,
      buzzerTone: isLate ? "success_late" : "success_in",
      displayLine1: shortName,
      displayLine2: isLate ? `Late ${wall.shortTimeLabel}` : `In ${wall.shortTimeLabel}`,
    };
  }

  // 3. Subsequent scan of the day
  if (policy.attendanceMode === "check_in_only") {
    return {
      accepted: false,
      eventType: "rejected_policy",
      attendanceDate: wall.dateKey,
      localTimeLabel: wall.shortTimeLabel,
      dailyStatus: existingRecord.status,
      lateMinutes: existingRecord.lateMinutes,
      earlyDeparture: false,
      workedMinutes: existingRecord.workedMinutes,
      rejectionReason: "Check-in already recorded for today (Check-In Only mode).",
      buzzerTone: "warn_duplicate",
      displayLine1: shortName,
      displayLine2: "Already In Today",
    };
  }

  if (existingRecord.lastCheckOutAt && !policy.allowRepeatCheckInAfterCheckout) {
    return {
      accepted: false,
      eventType: "rejected_policy",
      attendanceDate: wall.dateKey,
      localTimeLabel: wall.shortTimeLabel,
      dailyStatus: existingRecord.status,
      lateMinutes: existingRecord.lateMinutes,
      earlyDeparture: false,
      workedMinutes: existingRecord.workedMinutes,
      rejectionReason: "Employee has already checked out for today.",
      buzzerTone: "error_rejected",
      displayLine1: shortName,
      displayLine2: "Shift Completed",
    };
  }

  const firstInMs = Date.parse(existingRecord.firstCheckInAt);
  const elapsedMinutes = Number.isFinite(firstInMs)
    ? Math.max(0, Math.floor((serverNow.getTime() - firstInMs) / 60000))
    : 0;

  if (elapsedMinutes < policy.minCheckoutIntervalMinutes) {
    return {
      accepted: false,
      eventType: "rejected_policy",
      attendanceDate: wall.dateKey,
      localTimeLabel: wall.shortTimeLabel,
      dailyStatus: existingRecord.status,
      lateMinutes: existingRecord.lateMinutes,
      earlyDeparture: false,
      workedMinutes: existingRecord.workedMinutes,
      rejectionReason: `Minimum ${policy.minCheckoutIntervalMinutes} min required between check-in and check-out.`,
      buzzerTone: "warn_duplicate",
      displayLine1: shortName,
      displayLine2: `Wait ${policy.minCheckoutIntervalMinutes - elapsedMinutes}m Out`,
    };
  }

  const earlyThreshold = endMinutes - policy.earlyDepartureGraceMinutes;
  const earlyDeparture = wall.minutesOfDay < earlyThreshold;

  return {
    accepted: true,
    eventType: "check_out",
    attendanceDate: wall.dateKey,
    localTimeLabel: wall.shortTimeLabel,
    dailyStatus: "checked_out",
    lateMinutes: existingRecord.lateMinutes,
    earlyDeparture,
    workedMinutes: elapsedMinutes,
    rejectionReason: null,
    buzzerTone: "success_out",
    displayLine1: shortName,
    displayLine2: `Out ${wall.shortTimeLabel}`,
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
