/**
 * Live RFID enrollment state machine.
 *
 * The original bug was entirely a state-management failure: the dashboard
 * started a session, showed "Waiting for card tap...", and then *stopped
 * looking*. Nothing polled the session, so the card was saved server-side while
 * the modal sat there forever. A retry then hit "UID already registered",
 * because the tap really had worked the first time.
 *
 * This module is the part of the fix that must be correct even when the network
 * is slow or a tab is backgrounded, and it is deliberately pure so it can be
 * unit-tested without a browser:
 *
 *   start()  ─▶ starting ─▶ waiting ─▶ detected ─▶ validating ─▶ saving ─▶ success
 *                    │          │          │            │           │
 *                    └──────────┴──────────┴────────────┴───────────┴─▶ error / timeout / cancelled / rejected / conflict
 *
 * Rules encoded here:
 *   - `success` is reached only from a terminal server response that carries the
 *     saved card, never from "the POST returned 201";
 *   - a terminal state is sticky, so two overlapping polls cannot flip the
 *     modal from Success back to Waiting;
 *   - polling slows down when the tab is hidden and stops after the session
 *     expires, instead of hammering the Worker;
 *   - the detected UID is shown as soon as the server reports it, which is the
 *     operator's proof that the physical tap was seen.
 */

export type EnrollmentPhase =
  | "idle"
  | "starting"
  | "waiting"
  | "detected"
  | "validating"
  | "saving"
  | "success"
  | "already_registered"
  | "conflict"
  | "rejected"
  | "timeout"
  | "cancelled"
  | "error";

export interface EnrollmentCardSummary {
  id: string;
  cardUid: string;
  cardLabel: string | null;
  status: string;
}

export interface EnrollmentState {
  phase: EnrollmentPhase;
  sessionId: string | null;
  /** UID the reader reported; shown once the server has seen the tap. */
  detectedCardUid: string | null;
  /** The card row the server committed, available only in a terminal success. */
  savedCard: EnrollmentCardSummary | null;
  /** Human sentence for the operator; always set for non-happy states. */
  message: string;
  /** Seconds left in the session, from the server; 0 when expired. */
  remainingSeconds: number;
  /** True when retrying the same operation makes sense. */
  canRetry: boolean;
  /** True when the operator should start a brand-new session to continue. */
  needsNewSession: boolean;
}

export const INITIAL_ENROLLMENT_STATE: EnrollmentState = {
  phase: "idle",
  sessionId: null,
  detectedCardUid: null,
  savedCard: null,
  message: "",
  remainingSeconds: 0,
  canRetry: false,
  needsNewSession: false,
};

/** The server's enrollment status vocabulary (migration 0017). */
export type ServerEnrollmentStatus =
  | "awaiting_scan"
  | "detected"
  | "completed"
  | "conflict"
  | "rejected"
  | "failed"
  | "cancelled"
  | "expired";

export interface EnrollmentServerRow {
  id: string;
  status: ServerEnrollmentStatus;
  /**
   * The user bound to this session. `null` on the association-first flow: the
   * tap has been detected but nothing may be saved until the operator picks
   * the user in the dialog.
   */
  employee_id?: string | null;
  detected_card_uid: string | null;
  registered_card_id: string | null;
  error_message: string | null;
  failure_reason: string | null;
  expires_at: string;
  replace_card_id: string | null;
}

export interface EnrollmentPollPayload {
  enrollment: EnrollmentServerRow;
  card: {
    id: string;
    card_uid: string;
    card_label: string | null;
    status: string;
  } | null;
  remainingSeconds: number;
  terminal: boolean;
}

/** States from which the modal must not move again. */
const TERMINAL_PHASES: ReadonlySet<EnrollmentPhase> = new Set([
  "success",
  "already_registered",
  "conflict",
  "rejected",
  "timeout",
  "cancelled",
  "error",
]);

export function isTerminalPhase(phase: EnrollmentPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

export function isPollingPhase(phase: EnrollmentPhase): boolean {
  return phase === "waiting" || phase === "detected" || phase === "validating" || phase === "saving";
}

/**
 * Maps one server snapshot onto the next modal state.
 *
 * `requestInFlight` tells the machine that the operator is currently asking the
 * server for something (a start or a cancel), which is what distinguishes
 * "Saving" from "Validating": the card has been detected and the write is in
 * progress. Everything else is derived strictly from the server row, so the
 * modal can never invent a success.
 */
export function reduceEnrollment(
  state: EnrollmentState,
  payload: EnrollmentPollPayload | null,
  options: {
    /** Set when the last poll itself failed (network, 5xx). */
    pollError?: string | null;
    /** True while a start/cancel request is in flight. */
    requestInFlight?: boolean;
    /** True when the browser reports the tab as hidden. */
    documentHidden?: boolean;
  } = {}
): EnrollmentState {
  if (isTerminalPhase(state.phase)) return state;

  if (options.pollError) {
    // A single failed poll is not fatal: the session may still be alive. Keep
    // polling and tell the operator the connection is unsteady.
    return {
      ...state,
      phase: state.phase === "starting" ? "waiting" : state.phase,
      message: options.pollError,
      canRetry: true,
    };
  }

  if (!payload) return state;

  const row = payload.enrollment;
  const detectedUid = row.detected_card_uid ?? state.detectedCardUid;
  const base: EnrollmentState = {
    ...state,
    sessionId: row.id,
    detectedCardUid: detectedUid,
    remainingSeconds:
      payload.remainingSeconds ??
      Math.max(0, Math.round((Date.parse(row.expires_at) - Date.now()) / 1000)),
  };

  switch (row.status) {
    case "awaiting_scan":
      return {
        ...base,
        phase: "waiting",
        message: "Tap the new RFID card on the reader.",
        canRetry: false,
        needsNewSession: false,
      };

    case "detected": {
      // The tap has been seen. If the operator just asked for something, the
      // write is in flight: "Saving". Otherwise "Validating" - the server is
      // holding the card it read while it checks ownership.
      const uidLine = detectedUid ? `Card ${formatUid(detectedUid)} detected. ` : "Card detected. ";
      // Association-first sessions carry an explicit `employee_id: null`: hold
      // on "detected" (Card Detected + the Save/Cancel step) until the operator
      // assigns the card. A session that already carries a user — or a payload
      // from before this field existed — proceeds on its own.
      if (row.employee_id === null && !options.requestInFlight) {
        return {
          ...base,
          phase: "detected",
          message: `${uidLine}Confirm the card and assign it to a user.`,
          canRetry: false,
          needsNewSession: false,
        };
      }
      return {
        ...base,
        phase: options.requestInFlight ? "saving" : "validating",
        message: `${uidLine}${options.requestInFlight ? "Saving the assignment…" : "Checking the card and saving…"}`,
        canRetry: false,
        needsNewSession: false,
      };
    }

    case "completed": {
      const card = payload.card;
      if (!card) {
        // The server says completed but did not return the card row. That is a
        // contract violation, not a success we can show: fall back to a
        // refreshable error rather than claim the badge is ready.
        return {
          ...base,
          phase: "error",
          message:
            "The card was saved but the reader could not read it back. Refresh the list to confirm.",
          canRetry: true,
          needsNewSession: false,
        };
      }
      const replacing = Boolean(row.replace_card_id);
      return {
        ...base,
        phase: "success",
        detectedCardUid: card.card_uid,
        savedCard: {
          id: card.id,
          cardUid: card.card_uid,
          cardLabel: card.card_label,
          status: card.status,
        },
        message: replacing
          ? `Card replaced with ${formatUid(card.card_uid)}.`
          : `Card ${formatUid(card.card_uid)} is now assigned.`,
        canRetry: false,
        needsNewSession: false,
      };
    }

    case "conflict":
      return {
        ...base,
        phase: "conflict",
        message:
          row.failure_reason ??
          row.error_message ??
          "That card is already assigned to another user. Nothing was changed.",
        canRetry: false,
        needsNewSession: true,
      };

    case "rejected":
      return {
        ...base,
        phase: "rejected",
        message:
          row.failure_reason ??
          row.error_message ??
          "The reader rejected that card. Nothing was saved.",
        canRetry: true,
        needsNewSession: false,
      };

    case "failed":
      return {
        ...base,
        phase: "error",
        message:
          row.failure_reason ??
          row.error_message ??
          "The card could not be saved. Any previous card is unchanged; try again.",
        canRetry: true,
        needsNewSession: true,
      };

    case "cancelled":
      return {
        ...base,
        phase: "cancelled",
        message: "Enrollment cancelled. Nothing was saved.",
        canRetry: false,
        needsNewSession: true,
      };

    case "expired":
      return {
        ...base,
        phase: "timeout",
        message: "The enrollment window closed before a card was confirmed. Start again.",
        canRetry: false,
        needsNewSession: true,
      };

    default:
      return base;
  }
}

/** Poll interval for the current state; slower while the tab is hidden. */
export function pollIntervalMs(phase: EnrollmentPhase, documentHidden: boolean): number {
  if (!isPollingPhase(phase)) return 0;
  if (documentHidden) return 4000;
  return phase === "waiting" ? 1200 : 800;
}

/** Human display of a normalized UID; passthrough when already formatted. */
export function formatUid(uid: string): string {
  return uid.includes(":") ? uid : uid.replace(/(..)/g, "$1:").replace(/:$/, "");
}

/**
 * The label and tone for each phase. Kept next to the reducer so a new phase
 * cannot be added without deciding how it looks.
 */
export function phasePresentation(phase: EnrollmentPhase): {
  label: string;
  tone: "neutral" | "progress" | "success" | "warning" | "error";
} {
  switch (phase) {
    case "idle":
      return { label: "Ready", tone: "neutral" };
    case "starting":
      return { label: "Starting enrollment…", tone: "progress" };
    case "waiting":
      return { label: "Waiting for Card", tone: "progress" };
    case "detected":
      return { label: "Card Detected", tone: "progress" };
    case "validating":
      return { label: "Validating", tone: "progress" };
    case "saving":
      return { label: "Saving", tone: "progress" };
    case "success":
      return { label: "Success", tone: "success" };
    case "already_registered":
      return { label: "Already Registered", tone: "warning" };
    case "conflict":
      return { label: "Already Registered", tone: "warning" };
    case "rejected":
      return { label: "Rejected", tone: "error" };
    case "timeout":
      return { label: "Timed Out", tone: "warning" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "error":
      return { label: "Error", tone: "error" };
    default:
      return { label: "Ready", tone: "neutral" };
  }
}
