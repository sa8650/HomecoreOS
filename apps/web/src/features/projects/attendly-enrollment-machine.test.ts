/**
 * Tests for the live-enrollment state machine.
 *
 * These pin the exact failure that was reported from the field: the modal must
 * reach Success from a *terminal server response*, not from the start request
 * succeeding, and it must never sit in "Waiting" once the server has recorded
 * the tap.
 */
import { describe, expect, it } from "vitest";
import {
  INITIAL_ENROLLMENT_STATE,
  formatUid,
  isTerminalPhase,
  phasePresentation,
  pollIntervalMs,
  reduceEnrollment,
  type EnrollmentPollPayload,
  type EnrollmentServerRow,
  type EnrollmentState,
} from "./attendly-enrollment-machine";

const EXPIRES = new Date(Date.now() + 90_000).toISOString();

function row(overrides: Partial<EnrollmentServerRow> = {}): EnrollmentServerRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    status: "awaiting_scan",
    detected_card_uid: null,
    registered_card_id: null,
    error_message: null,
    failure_reason: null,
    expires_at: EXPIRES,
    replace_card_id: null,
    ...overrides,
  };
}

function payload(
  overrides: Partial<EnrollmentServerRow> = {},
  card: EnrollmentPollPayload["card"] = null,
  terminal = false
): EnrollmentPollPayload {
  return {
    enrollment: row(overrides),
    card,
    remainingSeconds: 60,
    terminal,
  };
}

function state(overrides: Partial<EnrollmentState> = {}): EnrollmentState {
  return { ...INITIAL_ENROLLMENT_STATE, ...overrides };
}

describe("enrollment state machine", () => {
  it("starts in Starting and moves to Waiting on the first server snapshot", () => {
    const starting = reduceEnrollment(state({ phase: "starting" }), null, {
      requestInFlight: true,
    });
    expect(starting.phase).toBe("starting");

    const waiting = reduceEnrollment(starting, payload(), { requestInFlight: false });
    expect(waiting.phase).toBe("waiting");
    expect(waiting.sessionId).toBe(row().id);
    expect(waiting.message).toMatch(/tap/i);
  });

  it("shows the detected UID as soon as the server has seen the tap", () => {
    const waiting = state({ phase: "waiting", sessionId: row().id });
    const detected = reduceEnrollment(
      waiting,
      payload({ status: "detected", detected_card_uid: "04:A1:B2:C3" })
    );
    expect(detected.phase).toBe("validating");
    expect(detected.detectedCardUid).toBe("04:A1:B2:C3");
    expect(detected.message).toContain("04:A1:B2:C3");
  });

  it("holds an association-pending tap on detected until a user is bound", () => {
    const waiting = state({ phase: "waiting", sessionId: row().id });
    const detected = reduceEnrollment(
      waiting,
      payload({
        status: "detected",
        employee_id: null,
        detected_card_uid: "04:A1:B2:C3",
      })
    );
    // Explicit null = association pending: show Card Detected with the
    // Save/Cancel step instead of claiming a validation is running.
    expect(detected.phase).toBe("detected");
    expect(detected.detectedCardUid).toBe("04:A1:B2:C3");

    // Once the session carries a user, it proceeds like the legacy flow.
    const bound = reduceEnrollment(
      state({ phase: "detected", sessionId: row().id, detectedCardUid: "04:A1:B2:C3" }),
      payload({
        status: "detected",
        employee_id: "emp-1",
        detected_card_uid: "04:A1:B2:C3",
      })
    );
    expect(bound.phase).toBe("validating");
  });

  it("reaches Success only when the server returns the saved card", () => {
    const detected = state({
      phase: "validating",
      sessionId: row().id,
      detectedCardUid: "04:A1:B2:C3",
    });
    const done = reduceEnrollment(
      detected,
      payload(
        {
          status: "completed",
          detected_card_uid: "04:A1:B2:C3",
          registered_card_id: "card-1",
        },
        { id: "card-1", card_uid: "04:A1:B2:C3", card_label: "Alice Badge", status: "active" },
        true
      )
    );
    expect(done.phase).toBe("success");
    expect(done.savedCard).toMatchObject({ id: "card-1", cardUid: "04:A1:B2:C3" });
    expect(done.message).toMatch(/now assigned/i);
    expect(isTerminalPhase(done.phase)).toBe(true);
  });

  it("does not claim Success when the server says completed but sends no card row", () => {
    const done = reduceEnrollment(
      state({ phase: "saving" }),
      payload({ status: "completed", registered_card_id: "card-1" }, null, true)
    );
    // Never show a success the operator cannot verify.
    expect(done.phase).toBe("error");
    expect(done.canRetry).toBe(true);
  });

  it("reports a conflict with the real reason and offers a fresh session", () => {
    const conflict = reduceEnrollment(
      state({ phase: "validating", detectedCardUid: "04:A1:B2:C3" }),
      payload(
        {
          status: "conflict",
          detected_card_uid: "04:A1:B2:C3",
          failure_reason: "Card 04:A1:B2:C3 is already assigned to Alice Rahman.",
        },
        null,
        true
      )
    );
    expect(conflict.phase).toBe("conflict");
    expect(conflict.message).toContain("Alice Rahman");
    expect(conflict.needsNewSession).toBe(true);
    // A conflict is not a retry of the same thing.
    expect(conflict.canRetry).toBe(false);
  });

  it("keeps a replacement's old card wording when the server replaced one", () => {
    const done = reduceEnrollment(
      state({ phase: "saving" }),
      payload(
        {
          status: "completed",
          replace_card_id: "old-card",
          registered_card_id: "new-card",
        },
        { id: "new-card", card_uid: "55:66:77:88", card_label: null, status: "active" },
        true
      )
    );
    expect(done.phase).toBe("success");
    expect(done.message).toMatch(/replaced/i);
  });

  it("treats an expired session as a timeout that needs a new session", () => {
    const timedOut = reduceEnrollment(
      state({ phase: "waiting" }),
      payload({ status: "expired" }, null, true)
    );
    expect(timedOut.phase).toBe("timeout");
    expect(timedOut.needsNewSession).toBe(true);
    expect(timedOut.message).toMatch(/start again/i);
  });

  it("keeps a cancelled session cancelled", () => {
    const cancelled = reduceEnrollment(
      state({ phase: "waiting" }),
      payload({ status: "cancelled" }, null, true)
    );
    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.needsNewSession).toBe(true);
  });

  it("is sticky: a terminal state never moves again", () => {
    const success = state({
      phase: "success",
      savedCard: { id: "c1", cardUid: "04:A1:B2:C3", cardLabel: null, status: "active" },
    });
    // A late poll that still reports "awaiting_scan" (a stale replica, a race
    // after the modal already succeeded) must not drag the modal backwards.
    const after = reduceEnrollment(success, payload({ status: "awaiting_scan" }));
    expect(after).toBe(success);

    const failed = state({ phase: "error", message: "boom" });
    expect(reduceEnrollment(failed, payload({ status: "detected" }))).toBe(failed);
  });

  it("a dropped poll keeps polling and explains the connection problem", () => {
    const stillWaiting = reduceEnrollment(state({ phase: "waiting" }), null, {
      pollError: "Network request failed",
    });
    expect(stillWaiting.phase).toBe("waiting");
    expect(stillWaiting.message).toBe("Network request failed");
    expect(stillWaiting.canRetry).toBe(true);
    expect(isTerminalPhase(stillWaiting.phase)).toBe(false);
  });

  it("a poll error before the first snapshot still leaves a usable Waiting state", () => {
    const fromStart = reduceEnrollment(state({ phase: "starting" }), null, {
      pollError: "offline",
    });
    expect(fromStart.phase).toBe("waiting");
  });

  it("slows polling when the tab is hidden and stops when terminal", () => {
    expect(pollIntervalMs("waiting", false)).toBe(1200);
    expect(pollIntervalMs("waiting", true)).toBe(4000);
    expect(pollIntervalMs("validating", false)).toBe(800);
    expect(pollIntervalMs("success", false)).toBe(0);
    expect(pollIntervalMs("error", true)).toBe(0);
  });

  it("every phase has a presentation, and error phases are not success-toned", () => {
    for (const phase of [
      "idle",
      "starting",
      "waiting",
      "detected",
      "validating",
      "saving",
      "success",
      "already_registered",
      "conflict",
      "rejected",
      "timeout",
      "cancelled",
      "error",
    ] as const) {
      const presentation = phasePresentation(phase);
      expect(presentation.label.length).toBeGreaterThan(0);
      if (phase === "conflict" || phase === "already_registered") {
        expect(presentation.tone).toBe("warning");
      }
      if (phase === "rejected" || phase === "error") {
        expect(presentation.tone).toBe("error");
      }
    }
  });

  it("formats bare and colonized UIDs the same way", () => {
    expect(formatUid("04:A1:B2:C3")).toBe("04:A1:B2:C3");
    expect(formatUid("04A1B2C3")).toBe("04:A1:B2:C3");
  });
});
