import {
  computeAttendancePolicyFingerprint,
  evaluateAttendanceScan,
  normalizeRfidUid,
  sanitizeAttendlyPolicy,
  type AttendanceScanEvaluation,
  type AttendlyBuzzerTone,
  type AttendlyCardTech,
  type AttendlyDailyStatus,
  type AttendlyPolicySettings,
  type AttendlyScanEventType,
} from "@homecoreos/shared";
import { z } from "zod";
import type { WorkerBindings } from "../config/env";
import type { CustomFetch, DbClient } from "./db";
import { EmqxClient, buildControllerTopicPrefix, isEmqxConfigured } from "./emqx";
import { makeRealtimeEvent, publishRealtimeEvents } from "./realtime";

/**
 * ============================================================================
 * Attendly device scan pipeline
 * ============================================================================
 *
 * A single RFID tap produces exactly ONE of:
 *
 *   - a card-management action (enrolment / replacement), or
 *   - an attendance decision.
 *
 * The tap is routed by *session*, never by card state: if the board has an
 * active enrolment session for this project, the tap belongs to that session
 * and can never also create an attendance record. That is the structural fix
 * for "enrolment scans showed up as attendance".
 *
 * Offline events replay through the same entry point
 * (`processDeviceProjectScan`) with `offline: true` and their original
 * `clientRecordedAt`; idempotency is guaranteed by
 * `project_attendance_events(project_id, event_id)` and by the response cache
 * stored in `response_payload`, so a retried batch cannot create duplicates.
 */

export const ATTENDLY_ENROLLMENT_TTL_MS = 90_000;

/** Card-management event types. These NEVER mutate attendance records. */
export const ATTENDLY_MANAGEMENT_EVENT_TYPES = [
  "enrolled",
  "card_replaced",
  "card_activated",
  "card_deactivated",
] as const satisfies readonly AttendlyScanEventType[];

export function isAttendlyManagementEvent(eventType: string): boolean {
  return (ATTENDLY_MANAGEMENT_EVENT_TYPES as readonly string[]).includes(eventType);
}

export const deviceProjectScanSchema = z.object({
  eventId: z.string().trim().min(1).max(96),
  cardUid: z.string().trim().min(4).max(64),
  cardTech: z
    .enum(["iso14443a_uid", "mifare_classic_uid", "ntag_uid", "desfire_aes_future"])
    .optional(),
  /** Present only while the dashboard has an active enrolment session. */
  enrollmentSessionId: z.string().uuid().optional(),
  firmwareFamily: z.string().trim().max(48).optional(),
  firmwareVersion: z.string().trim().max(48).optional(),
  /** True when the board recorded the tap locally before it had a link. */
  offline: z.boolean().optional(),
  /** ISO-8601 instant the *board* saw the tap. Required for offline events. */
  clientRecordedAt: z.string().datetime({ offset: true }).optional(),
  /** Monotonic per-boot sequence number, for ordering a replayed batch. */
  deviceSequence: z.number().int().min(0).max(2 ** 53 - 1).optional(),
  /** Board id of the reader that captured the tap (multi-reader workspaces). */
  readerId: z.string().trim().max(64).optional(),
  /** Policy version the board applied when it decided locally. */
  policyVersion: z.number().int().min(0).max(2 ** 31 - 1).optional(),
  policyFingerprint: z.string().trim().max(40).optional(),
  /** False when the board had no trustworthy clock when the tap happened. */
  clockTrusted: z.boolean().optional(),
});

export type DeviceProjectScanInput = z.infer<typeof deviceProjectScanSchema>;

export const deviceOfflineBatchSchema = z.object({
  batchId: z.string().uuid(),
  events: z.array(deviceProjectScanSchema).min(1).max(64),
  firmwareFamily: z.string().trim().max(48).optional(),
  firmwareVersion: z.string().trim().max(48).optional(),
});

export const deviceHardwareTestAckSchema = z.object({
  requestId: z.string().trim().max(96).optional(),
  configured: z.boolean().optional(),
  rc522Ok: z.boolean(),
  rc522VersionHex: z.string().trim().max(16).optional(),
  buzzerOk: z.boolean(),
  displayOk: z.boolean(),
  firmwareFamily: z.string().trim().max(48).optional(),
  firmwareVersion: z.string().trim().max(48).optional(),
  boardSlug: z.string().trim().max(120).optional(),
});

export interface ProjectScanResponsePayload {
  ok: true;
  idempotentReplay?: boolean;
  projectId: string;
  eventId: string;
  cardUid: string;
  accepted: boolean;
  eventType: AttendlyScanEventType;
  attendanceDate?: string;
  dailyStatus?: AttendlyDailyStatus | null;
  employeeId?: string | null;
  employeeName?: string | null;
  cardId?: string | null;
  rejectionReason?: string | null;
  reasonCode?: string;
  buzzerTone: AttendlyBuzzerTone;
  displayLine1: string;
  displayLine2: string;
  serverTimestamp: string;
  /** Echoed for the board's own bookkeeping. */
  offline?: boolean;
  clientRecordedAt?: string | null;
  policyVersion?: number;
  needsReview?: boolean;
}

interface ProjectRow {
  id: string;
  name: string;
  status: string;
  timezone: string;
  settings: Record<string, unknown> | null;
  board_instance_id: string | null;
}

interface BoardRow {
  id: string;
  name: string;
  pairing_status: string;
  status: string;
  board_purpose?: string | null;
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

async function publishProjectBoardScanResult(
  env: WorkerBindings,
  deps: { emqxFetch?: CustomFetch },
  accountId: string,
  boardInstanceId: string,
  topicPrefix: string,
  payload: ProjectScanResponsePayload
): Promise<void> {
  if (!isEmqxConfigured(env)) return;
  try {
    const emqx = new EmqxClient(env, deps.emqxFetch);
    const prefix = topicPrefix || buildControllerTopicPrefix(accountId, boardInstanceId);
    await emqx.publish({
      topic: `${prefix}/cmd/project`,
      payload: {
        action: "scan_result",
        eventId: payload.eventId,
        accepted: payload.accepted,
        eventType: payload.eventType,
        tone: payload.buzzerTone,
        line1: payload.displayLine1,
        line2: payload.displayLine2,
        serverTimestamp: payload.serverTimestamp,
      },
      qos: 1,
      retain: false,
    });
  } catch {
    // Best-effort MQTT echo; device also receives the direct HTTPS JSON response
  }
}

/**
 * Idempotency: a replayed `eventId` returns the *stored* response verbatim so a
 * board's retry sees exactly what the first delivery decided.
 */
async function findExistingScanEvent(
  db: DbClient,
  projectId: string,
  eventId: string
): Promise<Record<string, unknown> | null> {
  const { data } = await db
    .from("project_attendance_events")
    .select("response_payload")
    .eq("project_id", projectId)
    .eq("event_id", eventId)
    .maybeSingle();
  const cached = (data as { response_payload?: Record<string, unknown> } | null)
    ?.response_payload;
  return cached && typeof cached === "object" ? cached : null;
}

/** Records a card-management audit event. Never touches attendance records. */
async function recordManagementEvent(params: {
  db: DbClient;
  accountId: string;
  projectId: string;
  boardInstanceId: string;
  eventId: string;
  cardUid: string;
  cardTech: AttendlyCardTech;
  /**
   * A failed card-management attempt is stored as `rejected_policy` with the
   * reason in `rejection_reason`. Storing it as `enrolled` (as an earlier
   * revision did) would make the Attendance Log claim a badge was registered
   * when nothing was written.
   */
  eventType: string;
  employeeId: string | null;
  cardId: string | null;
  response: ProjectScanResponsePayload;
  receivedAt: string;
  clientRecordedAt?: string | null;
}): Promise<void> {
  await params.db.from("project_attendance_events").insert({
    account_id: params.accountId,
    project_id: params.projectId,
    board_instance_id: params.boardInstanceId,
    employee_id: params.employeeId,
    card_id: params.cardId,
    event_id: params.eventId,
    card_uid: params.cardUid,
    card_tech: params.cardTech,
    event_type: params.eventType,
    accepted: true,
    response_payload: params.response,
    server_received_at: params.receivedAt,
    client_recorded_at: params.clientRecordedAt ?? null,
  });
}

/** Marks an enrolment session with a terminal state; safe to call twice. */
async function finishEnrollment(
  db: DbClient,
  sessionId: string,
  patch: Record<string, unknown>
): Promise<void> {
  await db.from("project_rfid_enrollments").update(patch).eq("id", sessionId);
}

async function publishEnrollmentUpdate(
  env: WorkerBindings,
  deps: { emqxFetch?: CustomFetch },
  accountId: string,
  projectId: string,
  sessionId: string,
  status: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await publishRealtimeEvents(env, deps, accountId, [
    makeRealtimeEvent(
      "project",
      "updated",
      projectId,
      { enrollmentSessionId: sessionId, enrollmentStatus: status, ...extra },
      "confirmed",
      new Date().toISOString()
    ),
  ]);
}

/* ------------------------------------------------------------------------- */
/* Main entry point                                                          */
/* ------------------------------------------------------------------------- */

export async function processDeviceProjectScan(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  boardInstanceId: string;
  input: DeviceProjectScanInput;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, env, deps, accountId, boardInstanceId, input } = params;

  // 1. Reject non-HomecoreOS-Access firmware immediately.
  if (
    input.firmwareFamily &&
    input.firmwareFamily.trim().toLowerCase() !== "homecoreos-access"
  ) {
    return {
      status: 403,
      body: {
        error:
          "Authorized project scans require dedicated HomecoreOS-Access firmware.",
      },
    };
  }

  // 2. Verify active MQTT credentials & authorized project assignment.
  const [boardRes, credRes, projRes] = await Promise.all([
    db
      .from("board_instances")
      .select("id,name,pairing_status,status,board_purpose")
      .eq("id", boardInstanceId)
      .eq("account_id", accountId)
      .is("deleted_at", null)
      .is("permanently_deleted_at", null)
      .maybeSingle(),
    db
      .from("mqtt_credentials_metadata")
      .select("topic_prefix,status")
      .eq("board_instance_id", boardInstanceId)
      .eq("account_id", accountId)
      .maybeSingle(),
    db
      .from("projects")
      .select("id,name,status,timezone,settings,board_instance_id")
      .eq("account_id", accountId)
      .eq("board_instance_id", boardInstanceId)
      .is("deleted_at", null)
      .maybeSingle(),
  ]);

  const board = boardRes.data as BoardRow | null;
  const cred = credRes.data as { topic_prefix: string; status: string } | null;
  const project = projRes.data as ProjectRow | null;

  if (!board || board.pairing_status !== "paired" || !cred || cred.status !== "active") {
    return {
      status: 403,
      body: { error: "Board is unpaired or its credentials have been revoked." },
    };
  }

  if (!project || project.board_instance_id !== boardInstanceId) {
    return {
      status: 403,
      body: {
        error:
          "This ESP32 board is not currently assigned to an active HomecoreOS project.",
      },
    };
  }

  // 3. Paused / archived projects reject without touching attendance state.
  if (
    project.status === "paused" ||
    project.status === "archived" ||
    project.status === "disabled"
  ) {
    const normalizedPausedUid = normalizeRfidUid(input.cardUid) ?? input.cardUid;
    return {
      status: 200,
      body: {
        ok: true,
        projectId: project.id,
        eventId: input.eventId,
        cardUid: normalizedPausedUid,
        accepted: false,
        eventType: "rejected_policy",
        rejectionReason: "Project is paused or archived.",
        buzzerTone: "error_rejected",
        displayLine1: "Project Paused",
        displayLine2: "Not Active",
        serverTimestamp: new Date().toISOString(),
      },
    };
  }

  const normalizedUid = normalizeRfidUid(input.cardUid);
  if (!normalizedUid) {
    return {
      status: 400,
      body: { error: "Malformed or invalid RFID card UID." },
    };
  }

  const cardTech: AttendlyCardTech = input.cardTech ?? "iso14443a_uid";

  // 4. Idempotency check by (project_id, event_id).
  const cachedResponse = await findExistingScanEvent(db, project.id, input.eventId);
  if (cachedResponse) {
    return { status: 200, body: { ...cachedResponse, idempotentReplay: true } };
  }

  const serverNow = new Date();
  const nowIso = serverNow.toISOString();
  const receivedAt = nowIso;

  // Refresh board live communication timestamp.
  await db
    .from("board_instances")
    .update({
      status: "online",
      last_communication_at: nowIso,
      ...(input.firmwareFamily
        ? { reported_firmware_family: input.firmwareFamily.toLowerCase() }
        : {}),
      ...(input.firmwareVersion ? { firmware_version: input.firmwareVersion } : {}),
    })
    .eq("id", boardInstanceId)
    .eq("account_id", accountId);

  /* --------------------------------------------------------------------- */
  /* 5. Enrolment routing (BEFORE any attendance decision)                   */
  /* --------------------------------------------------------------------- */
  const enrollmentRouting = await routeEnrollmentScan({
    db,
    env,
    deps,
    accountId,
    projectId: project.id,
    boardInstanceId,
    board,
    cred,
    input,
    normalizedUid,
    cardTech,
    nowIso,
    receivedAt,
  });
  if (enrollmentRouting) return enrollmentRouting;

  /* --------------------------------------------------------------------- */
  /* 6. Normal attendance decision                                          */
  /* --------------------------------------------------------------------- */
  return processAttendanceScan({
    db,
    env,
    deps,
    accountId,
    project,
    boardInstanceId,
    cred,
    input,
    normalizedUid,
    cardTech,
    serverNow,
    receivedAt,
  });
}

/* ------------------------------------------------------------------------- */
/* Enrolment / replacement                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Routes a tap to an active enrolment session.
 *
 * Returns `null` when there is no live session — the caller then evaluates the
 * tap as attendance. Returning a response means the tap was consumed as card
 * management and **must not** create an attendance record.
 */
async function routeEnrollmentScan(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  projectId: string;
  boardInstanceId: string;
  board: BoardRow;
  cred: { topic_prefix: string; status: string };
  input: DeviceProjectScanInput;
  normalizedUid: string;
  cardTech: AttendlyCardTech;
  nowIso: string;
  receivedAt: string;
}): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const {
    db,
    env,
    deps,
    accountId,
    projectId,
    boardInstanceId,
    cred,
    input,
    normalizedUid,
    cardTech,
    nowIso,
  } = params;

  // An explicit session id wins; otherwise the live session for this board.
  // Only sessions that are still waiting for a tap (or already matched this
  // exact event's card) are eligible.
  let sessionQuery = db
    .from("project_rfid_enrollments")
    .select("*")
    .eq("account_id", accountId)
    .eq("project_id", projectId)
    .eq("board_instance_id", boardInstanceId)
    .in("status", ["awaiting_scan", "detected"])
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(1);

  if (input.enrollmentSessionId) {
    sessionQuery = db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", input.enrollmentSessionId)
      .eq("account_id", accountId)
      .eq("project_id", projectId)
      .eq("board_instance_id", boardInstanceId)
      .in("status", ["awaiting_scan", "detected"])
      .limit(1);
  }

  const { data: enrollRows } = await sessionQuery;
  const session = ((enrollRows ?? []) as Array<Record<string, unknown>>)[0] as
    | EnrolmentSessionRow
    | undefined;

  if (!session) {
    // A stale explicit session id (expired / cancelled while the card was in
    // flight) must be reported honestly rather than silently becoming
    // attendance. The board retries the tap after the operator re-opens the
    // session; nothing is recorded as attendance from an enrolment attempt.
    if (input.enrollmentSessionId) {
      const { data: explicitRow } = await db
        .from("project_rfid_enrollments")
        .select("id,status,expires_at,failure_reason")
        .eq("id", input.enrollmentSessionId)
        .eq("project_id", projectId)
        .eq("account_id", accountId)
        .maybeSingle();
      if (explicitRow) {
        const status = String((explicitRow as { status: string }).status);
        return {
          status: 200,
          body: {
            ok: true,
            projectId,
            eventId: input.eventId,
            cardUid: normalizedUid,
            accepted: false,
            eventType: "rejected_policy",
            rejectionReason:
              status === "expired"
                ? "Enrolment session expired before the tap was processed. Start a new one."
                : `Enrolment session is ${status}; the card was not assigned.`,
            buzzerTone: "error_rejected",
            displayLine1: "Enroll Expired",
            displayLine2: "Start Again",
            serverTimestamp: nowIso,
          } as ProjectScanResponsePayload as unknown as Record<string, unknown>,
        };
      }
    }
    return null;
  }

  // --- Session is live: this tap is card management, never attendance. ---
  const sessionId = String(session.id);

  /* Association-pending session (started without a pre-selected user): the
   * tap only *detects* the card. The dashboard shows "Card Detected", the
   * operator associates the UID with a user and clicks Save Card. Nothing is
   * registered until that save, and repeat reads of the same physical card
   * must never change the detected UID or submit twice. */
  if (!session.employee_id) {
    return routeAssociationPendingTap({
      db,
      env,
      deps,
      accountId,
      projectId,
      boardInstanceId,
      cred,
      input,
      normalizedUid,
      cardTech,
      nowIso,
      receivedAt: params.receivedAt,
      session: { ...session, id: sessionId },
    });
  }

  const employeeId = String(session.employee_id);
  const replaceCardId = session.replace_card_id ? String(session.replace_card_id) : null;
  const cardLabel = (session.card_label as string | null) ?? null;

  // Mark "detected" immediately so the modal can show "Card Detected" even if
  // the later steps are slow. This is a compare-and-set on status so a retried
  // delivery cannot re-open a completed session.
  const { data: claimedRows } = await db
    .from("project_rfid_enrollments")
    .update({
      status: "detected",
      detected_card_uid: normalizedUid,
      detected_at: nowIso,
    })
    .eq("id", sessionId)
    .in("status", ["awaiting_scan", "detected"])
    .select("id");

  if (!claimedRows || (claimedRows as unknown[]).length === 0) {
    // Another delivery already finished (or cancelled) this session between our
    // read and write. Answer with the session's *current* outcome so the board
    // and the modal both converge on one truth.
    const { data: finalRow } = await db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", sessionId)
      .maybeSingle();
    const final = finalRow as EnrolmentSessionRow | null;
    return enrollmentAlreadyResolved(final, normalizedUid, input, projectId, nowIso);
  }

  await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, "detected", {
    scannedCardUid: normalizedUid,
  });

  const [{ data: empRow }, { data: uidCardRows }, { data: replaceCardRow }] =
    await Promise.all([
      db
        .from("project_employees")
        .select("id,full_name,employee_code,status,deleted_at")
        .eq("id", employeeId)
        .eq("project_id", projectId)
        .maybeSingle(),
      db
        .from("project_rfid_cards")
        .select("id,employee_id,status,card_uid")
        .eq("project_id", projectId)
        .eq("card_uid", normalizedUid)
        .is("deleted_at", null)
        .order("updated_at", { ascending: false }),
      replaceCardId
        ? db
            .from("project_rfid_cards")
            .select("id,employee_id,card_uid,status")
            .eq("id", replaceCardId)
            .eq("project_id", projectId)
            .is("deleted_at", null)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

  const emp = empRow as {
    id: string;
    full_name: string;
    employee_code: string;
    status: string;
    deleted_at: string | null;
  } | null;

  const respondWithFailure = async (
    status:
      | "conflict"
      | "rejected"
      | "failed",
    eventType: AttendlyScanEventType,
    reason: string,
    line1: string,
    line2: string,
    options: { httpStatus?: number; cardId?: string | null } = {}
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    await Promise.all([
      finishEnrollment(db, sessionId, {
        status,
        scanned_card_uid: normalizedUid,
        error_message: reason,
        failure_reason: reason,
        completed_at: nowIso,
      }),
      recordManagementEvent({
        db,
        accountId,
        projectId,
        boardInstanceId,
        eventId: input.eventId,
        cardUid: normalizedUid,
        cardTech,
        eventType:
          eventType === "rejected_policy" && status === "conflict"
            ? "rejected_conflict"
            : eventType,
        employeeId: emp?.id ?? employeeId,
        cardId: options.cardId ?? null,
        receivedAt: params.receivedAt,
        clientRecordedAt: input.clientRecordedAt ?? null,
        response: {
          ok: true,
          projectId,
          eventId: input.eventId,
          cardUid: normalizedUid,
          accepted: false,
          eventType,
          employeeId: emp?.id ?? employeeId,
          employeeName: emp?.full_name ?? null,
          rejectionReason: reason,
          buzzerTone: "error_rejected",
          displayLine1: line1,
          displayLine2: line2,
          serverTimestamp: nowIso,
        },
      }),
    ]);

    const resp: ProjectScanResponsePayload = {
      ok: true,
      projectId,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: false,
      eventType,
      employeeId: emp?.id ?? employeeId,
      employeeName: emp?.full_name ?? null,
      cardId: options.cardId ?? null,
      rejectionReason: reason,
      buzzerTone: "error_rejected",
      displayLine1: line1,
      displayLine2: line2,
      serverTimestamp: nowIso,
    };

    await publishProjectBoardScanResult(
      env,
      deps,
      accountId,
      boardInstanceId,
      cred.topic_prefix,
      resp
    );
    await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, status, {
      scannedCardUid: normalizedUid,
      errorMessage: reason,
    });

    return { status: options.httpStatus ?? 200, body: resp as unknown as Record<string, unknown> };
  };

  if (!emp || emp.deleted_at !== null) {
    return respondWithFailure(
      "rejected",
      "rejected_inactive_employee",
      "Target employee record is no longer active.",
      "Employee Gone",
      "Enroll Failed"
    );
  }

  const uidCards = ((uidCardRows ?? []) as Array<{
    id: string;
    employee_id: string | null;
    status: string;
    card_uid: string;
  }>);

  // Replacement: the card being replaced must belong to this employee and must
  // not itself be the card just tapped (replacing a card with itself is a no-op
  // and would otherwise deactivate the only card the employee has).
  const replaceCard = replaceCardRow as {
    id: string;
    employee_id: string | null;
    card_uid: string;
    status: string;
  } | null;
  if (replaceCardId) {
    if (!replaceCard || replaceCard.employee_id !== emp.id) {
      return respondWithFailure(
        "rejected",
        "rejected_policy",
        "The card being replaced does not belong to this user.",
        "Invalid Replace",
        "Enroll Failed"
      );
    }
    if (replaceCard.card_uid === normalizedUid) {
      return respondWithFailure(
        "rejected",
        "rejected_policy",
        "The new card UID matches the card being replaced.",
        "Same Card",
        "Use New Card"
      );
    }
  }

  // Duplicate protection: the UID may belong to a *different* employee.
  const conflictCard = uidCards.find(
    (c) => c.status === "active" && c.employee_id !== null && c.employee_id !== emp.id
  );
  if (conflictCard) {
    let conflictOwner = "another employee";
    if (conflictCard.employee_id) {
      const { data: otherEmp } = await db
        .from("project_employees")
        .select("full_name")
        .eq("id", conflictCard.employee_id)
        .maybeSingle();
      if (otherEmp) conflictOwner = (otherEmp as { full_name: string }).full_name;
    }
    const msg = `Card ${normalizedUid} is already assigned to ${conflictOwner}.`;
    return respondWithFailure(
      "conflict",
      "rejected_conflict",
      msg,
      "Duplicate Card",
      "Already In Use",
      { cardId: conflictCard.id }
    );
  }

  // The same UID already active for THIS employee: re-tapping the badge that is
  // already assigned is not a conflict, it is a confirmation. Return the
  // existing card rather than creating a duplicate or deactivating it.
  const sameOwnerActive = uidCards.find(
    (c) => c.status === "active" && c.employee_id === emp.id
  );

  // --- Persist the card ------------------------------------------------
  //
  // Replacement keeps the OLD card active until this point: every failure path
  // above returns before any card row is modified. Only now, with the new card
  // validated, is anything written.
  const label = cardLabel ?? `${emp.full_name} Badge`;
  let registeredCardId: string;
  let managementEventType: "enrolled" | "card_replaced" = replaceCardId
    ? "card_replaced"
    : "enrolled";

  if (replaceCardId && replaceCard && !sameOwnerActive) {
    // --- Replacement ---
    //
    // The database enforces one active card per employee, so the new row cannot
    // simply be inserted next to the old one: the insert would violate the
    // index, and deactivating the old card first would leave the employee with
    // no working badge if the insert then failed. `replace_project_rfid_card`
    // does both writes in one transaction - park the old card, insert the new
    // one, link them - so a partial replacement is impossible.
    const { data: replacedRow, error: replaceError } = await db.rpc(
      "replace_project_rfid_card",
      {
        p_account_id: accountId,
        p_project_id: projectId,
        p_employee_id: emp.id,
        p_old_card_id: replaceCard.id,
        p_new_card_uid: normalizedUid,
        p_card_label: label,
        p_card_tech: cardTech,
        p_board_instance_id: boardInstanceId,
        p_created_by: session.requested_by ?? null,
      }
    );

    // PostgREST returns a table-returning function as an array; the PGlite
    // harness does the same.
    const replacedCard = Array.isArray(replacedRow)
      ? (replacedRow[0] as { id: string } | undefined)
      : ((replacedRow as { id: string } | null) ?? undefined);

    if (replaceError || !replacedCard) {
      return respondWithFailure(
        "failed",
        "rejected_policy",
        replaceError?.message ?? "Failed to replace the RFID card. The old card is unchanged.",
        "Save Failed",
        "Try Again"
      );
    }
    registeredCardId = replacedCard.id;
    managementEventType = "card_replaced";
  } else if (sameOwnerActive) {
    // The tapped badge is already this employee's active card: a confirmation,
    // not a new assignment.
    registeredCardId = sameOwnerActive.id;
    const { error: touchError } = await db
      .from("project_rfid_cards")
      .update({
        card_label: label,
        last_scanned_at: nowIso,
        registered_via_board_id: boardInstanceId,
      })
      .eq("id", sameOwnerActive.id);
    if (touchError) {
      return respondWithFailure(
        "failed",
        "rejected_policy",
        "Could not update the card record. The existing card is unchanged.",
        "Save Failed",
        "Try Again"
      );
    }
  } else {
    const { data: newCard, error: cardErr } = await db
      .from("project_rfid_cards")
      .insert({
        account_id: accountId,
        project_id: projectId,
        employee_id: emp.id,
        card_uid: normalizedUid,
        card_label: label,
        card_tech: cardTech,
        status: "active",
        registered_via_board_id: boardInstanceId,
        last_scanned_at: nowIso,
        created_by: session.requested_by ?? null,
      })
      .select("id")
      .single();

    if (cardErr || !newCard) {
      // Nothing was deactivated: the previous card (if any) is still active.
      return respondWithFailure(
        "failed",
        "rejected_policy",
        cardErr?.message ?? "Failed to save the RFID card assignment.",
        "Save Failed",
        "Try Again"
      );
    }
    registeredCardId = (newCard as { id: string }).id;

    // A fresh enrolment also enforces the 1-active-card invariant for any stray
    // active card the employee still had. This runs only after the insert
    // succeeded, so a failure above never leaves the employee cardless.
    const priorActiveIds = uidCards
      .filter(
        (c) =>
          c.status === "active" && c.employee_id === emp.id && c.id !== registeredCardId
      )
      .map((c) => c.id);
    if (priorActiveIds.length > 0) {
      await db
        .from("project_rfid_cards")
        .update({ status: "deactivated", deactivated_at: nowIso })
        .in("id", priorActiveIds);
    }
  }

  await Promise.all([
    finishEnrollment(db, sessionId, {
      status: "completed",
      scanned_card_uid: normalizedUid,
      registered_card_id: registeredCardId,
      completed_at: nowIso,
    }),
    db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
    db.from("project_events").insert({
      account_id: accountId,
      project_id: projectId,
      board_instance_id: boardInstanceId,
      actor_user_id: session.requested_by ?? null,
      category: "rfid",
      action: replaceCardId ? "rfid.card_replaced" : "rfid.card_enrolled",
      severity: "info",
      summary: replaceCardId
        ? `Replaced card ${replaceCard?.card_uid ?? ""} with ${normalizedUid} for ${emp.full_name} (${emp.employee_code}).`
        : `Registered RFID card ${normalizedUid} to ${emp.full_name} (${emp.employee_code}).`,
      metadata: {
        employeeId: emp.id,
        cardId: registeredCardId,
        cardUid: normalizedUid,
        replacedCardId: replaceCardId,
        enrollmentSessionId: sessionId,
      },
    }),
  ]);

  const successResp: ProjectScanResponsePayload = {
    ok: true,
    projectId,
    eventId: input.eventId,
    cardUid: normalizedUid,
    accepted: true,
    eventType: managementEventType,
    employeeId: emp.id,
    employeeName: emp.full_name,
    cardId: registeredCardId,
    rejectionReason: null,
    buzzerTone: "enrolled",
    displayLine1: replaceCardId ? "Card Replaced" : "Card Registered",
    displayLine2: emp.full_name.slice(0, 16),
    serverTimestamp: nowIso,
  };

  await recordManagementEvent({
    db,
    accountId,
    projectId,
    boardInstanceId,
    eventId: input.eventId,
    cardUid: normalizedUid,
    cardTech,
    eventType: managementEventType,
    employeeId: emp.id,
    cardId: registeredCardId,
    response: successResp,
    receivedAt: params.receivedAt,
    clientRecordedAt: input.clientRecordedAt ?? null,
  });

  await publishProjectBoardScanResult(
    env,
    deps,
    accountId,
    boardInstanceId,
    cred.topic_prefix,
    successResp
  );
  await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, "completed", {
    scannedCardUid: normalizedUid,
    registeredCardId,
    employeeId: emp.id,
  });

  return { status: 200, body: successResp as unknown as Record<string, unknown> };
}

/**
 * Detect-only tap handling for a live enrollment session that was started
 * *without* a pre-selected user (the final live-enrollment workflow).
 *
 * Contract:
 *   - first tap on a new UID  → session moves to `detected`, the board is
 *     answered "Card Detected", and the dashboard offers the user picker with
 *     Save Card / Cancel — nothing is registered yet;
 *   - first tap on a UID that already exists in this project → session ends
 *     `conflict` with "Card Already Registered" (no duplicate registration or
 *     reassignment through this workflow);
 *   - repeat reads while `detected` → the same answer as the first tap, for
 *     the same UID, and a gentle "save or cancel" refusal for a different one.
 *     No second submission is ever created;
 *   - an enrollment tap is *never* written to the attendance queue.
 */
async function routeAssociationPendingTap(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  projectId: string;
  boardInstanceId: string;
  cred: { topic_prefix: string; status: string };
  input: DeviceProjectScanInput;
  normalizedUid: string;
  cardTech: AttendlyCardTech;
  nowIso: string;
  receivedAt: string;
  session: EnrolmentSessionRow;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    db,
    env,
    deps,
    accountId,
    projectId,
    boardInstanceId,
    cred,
    input,
    normalizedUid,
    cardTech,
    nowIso,
    receivedAt,
  } = params;
  const session = params.session;
  const sessionId = session.id;

  const answer = async (resp: ProjectScanResponsePayload): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> => {
    await publishProjectBoardScanResult(
      env,
      deps,
      accountId,
      boardInstanceId,
      cred.topic_prefix,
      resp
    );
    return { status: 200, body: resp as unknown as Record<string, unknown> };
  };

  // --- Repeat read while the session already holds a detected UID ----------
  if (session.status === "detected" && session.detected_card_uid) {
    const sameUid = session.detected_card_uid === normalizedUid;
    return answer({
      ok: true,
      projectId,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: sameUid,
      eventType: sameUid ? "card_detected" : "duplicate_debounced",
      rejectionReason: sameUid
        ? null
        : "Another card is already detected for this enrollment; save or cancel it first.",
      buzzerTone: sameUid ? "detected" : "warn_duplicate",
      displayLine1: sameUid ? "Card Detected" : "Card Held",
      displayLine2: sameUid ? "Confirm in App" : "Save or Cancel",
      serverTimestamp: nowIso,
    });
  }

  // --- First tap: claim detection (compare-and-set on awaiting_scan) ------
  const { data: claimedRows } = await db
    .from("project_rfid_enrollments")
    .update({
      status: "detected",
      detected_card_uid: normalizedUid,
      detected_at: nowIso,
    })
    .eq("id", sessionId)
    .eq("status", "awaiting_scan")
    .select("id");

  if (!claimedRows || (claimedRows as unknown[]).length === 0) {
    // Another delivery claimed detection (or ended the session) between our
    // read and the write. Re-read once and answer from the stored truth.
    const { data: rerunRow } = await db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", sessionId)
      .maybeSingle();
    const rerun = (rerunRow as EnrolmentSessionRow | null) ?? null;
    if (rerun && rerun.status === "detected" && rerun.detected_card_uid) {
      return routeAssociationPendingTap({ ...params, session: rerun });
    }
    return enrollmentAlreadyResolved(rerun, normalizedUid, input, projectId, nowIso);
  }

  // --- Is the UID already registered in this project? ---------------------
  // Only an ACTIVE card blocks reuse. A deactivated row (deleted/archived
  // user, replaced badge) is history: it must keep existing for the audit
  // trail without holding the UID hostage — the database's partial unique
  // index agrees, uniqueness covers active rows only.
  const { data: uidRows } = await db
    .from("project_rfid_cards")
    .select("id,employee_id,status,card_uid")
    .eq("project_id", projectId)
    .eq("card_uid", normalizedUid)
    .eq("status", "active")
    .is("deleted_at", null)
    .order("updated_at", { ascending: false });

  const registered = ((uidRows ?? []) as Array<{
    id: string;
    employee_id: string | null;
    status: string;
    card_uid: string;
  }>)[0];

  if (registered) {
    let ownerText = "";
    if (registered.employee_id) {
      const { data: owner } = await db
        .from("project_employees")
        .select("full_name")
        .eq("id", registered.employee_id)
        .maybeSingle();
      if (owner) ownerText = ` to ${(owner as { full_name: string }).full_name}`;
    }
    const reason = `Card ${normalizedUid} is already registered${ownerText}. Live enrollment cannot register or reassign it.`;

    const conflictResp: ProjectScanResponsePayload = {
      ok: true,
      projectId,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: false,
      eventType: "rejected_conflict",
      cardId: registered.id,
      rejectionReason: reason,
      buzzerTone: "error_rejected",
      displayLine1: "Card Already Registered",
      displayLine2: "Use Another Card",
      serverTimestamp: nowIso,
    };

    // Compare-and-set: only a session that is still `detected` may end in
    // conflict, so a save that raced us cannot be overwritten after the fact.
    const { data: conflictRows } = await db
      .from("project_rfid_enrollments")
      .update({
        status: "conflict",
        detected_card_uid: normalizedUid,
        scanned_card_uid: normalizedUid,
        error_message: reason,
        failure_reason: reason,
        completed_at: nowIso,
      })
      .eq("id", sessionId)
      .eq("status", "detected")
      .select("id");
    if (!conflictRows || (conflictRows as unknown[]).length === 0) {
      const { data: finalRow } = await db
        .from("project_rfid_enrollments")
        .select("*")
        .eq("id", sessionId)
        .maybeSingle();
      return enrollmentAlreadyResolved(
        (finalRow as EnrolmentSessionRow | null) ?? null,
        normalizedUid,
        input,
        projectId,
        nowIso
      );
    }

    await recordManagementEvent({
      db,
      accountId,
      projectId,
      boardInstanceId,
      eventId: input.eventId,
      cardUid: normalizedUid,
      cardTech,
      eventType: "rejected_conflict",
      employeeId: registered.employee_id,
      cardId: registered.id,
      response: conflictResp,
      receivedAt,
      clientRecordedAt: input.clientRecordedAt ?? null,
    });
    await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, "conflict", {
      scannedCardUid: normalizedUid,
      errorMessage: reason,
    });
    return answer(conflictResp);
  }

  // --- New card: hold it in `detected` and wait for the operator ----------
  await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, "detected", {
    scannedCardUid: normalizedUid,
  });
  return answer({
    ok: true,
    projectId,
    eventId: input.eventId,
    cardUid: normalizedUid,
    accepted: true,
    eventType: "card_detected",
    rejectionReason: null,
    buzzerTone: "detected",
    displayLine1: "Card Detected",
    displayLine2: "Confirm in App",
    serverTimestamp: nowIso,
  });
}

/**
 * Saves the association between the UID a live-enrollment session *detected*
 * and an Attendly user — the "Save Card" step of the final live workflow.
 *
 * Everything is validated again at save time (session still live, user still
 * active, UID still unregistered), the card write happens *before* the session
 * is completed so a failed write leaves the session retryable, and the session
 * completion is a compare-and-set so two concurrent saves cannot both win.
 * Returns the committed session + card row so the dashboard reaches Success
 * only from the real server response.
 */
export async function completeEnrollmentAssociation(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  projectId: string;
  session: EnrolmentSessionRow;
  employeeId: string;
  cardLabel?: string | null;
  nowIso: string;
  requestedBy: string | null;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, env, deps, accountId, projectId, session, employeeId, nowIso } = params;
  const sessionId = session.id;
  const boardInstanceId = String(session.board_instance_id ?? "");
  const normalizedUid = String(session.detected_card_uid ?? "").trim();

  if (session.status === "completed") {
    // A save that already committed must replay, not conflict: the UID
    // re-check below would otherwise see the very card this session created
    // and answer 409 to a double-click that changed nothing.
    const { data: doneCard } = await db
      .from("project_rfid_cards")
      .select("*")
      .eq("id", session.registered_card_id ?? "")
      .eq("project_id", projectId)
      .is("deleted_at", null)
      .maybeSingle();
    if (doneCard) {
      return {
        status: 200,
        body: { ok: true, idempotentReplay: true, enrollment: session, card: doneCard },
      };
    }
    return {
      status: 409,
      body: { error: "This enrollment already saved a card." },
    };
  }

  if (session.status !== "detected" || !normalizedUid) {
    return {
      status: 409,
      body: { error: "This enrollment session is not waiting for a card association." },
    };
  }

  const { data: empRow } = await db
    .from("project_employees")
    .select("id,full_name,employee_code,status,deleted_at")
    .eq("id", employeeId)
    .eq("project_id", projectId)
    .maybeSingle();
  const emp = empRow as {
    id: string;
    full_name: string;
    employee_code: string;
    status: string;
    deleted_at: string | null;
  } | null;
  if (!emp || emp.deleted_at !== null || emp.status !== "active") {
    return {
      status: 409,
      body: { error: "That user is no longer active. Nothing was saved." },
    };
  }

  // Re-check UID uniqueness at save time: registration may have happened via
  // another session between detection and this click. Same rule as live
  // detection — only an ACTIVE card blocks the save; deactivated history
  // (deleted user, replaced badge) releases the UID for reuse.
  const { data: uidRows } = await db
    .from("project_rfid_cards")
    .select("id,employee_id,status,card_uid")
    .eq("project_id", projectId)
    .eq("card_uid", normalizedUid)
    .eq("status", "active")
    .is("deleted_at", null)
    .order("updated_at", { ascending: false });
  const alreadyRegistered = ((uidRows ?? []) as Array<{
    id: string;
    employee_id: string | null;
    status: string;
    card_uid: string;
  }>)[0];
  if (alreadyRegistered) {
    return {
      status: 409,
      body: {
        error: `Card ${normalizedUid} is already registered. Live enrollment cannot register or reassign it.`,
        reason: "already_registered",
        cardId: alreadyRegistered.id,
      },
    };
  }

  const { data: activeRows } = await db
    .from("project_rfid_cards")
    .select("id,card_uid,status")
    .eq("project_id", projectId)
    .eq("employee_id", employeeId)
    .eq("status", "active")
    .is("deleted_at", null);
  const activeCard = ((activeRows ?? []) as Array<{
    id: string;
    card_uid: string;
    status: string;
  }>)[0] ?? null;

  const label = params.cardLabel?.trim() || `${emp.full_name} Badge`;
  let registeredCardId: string;
  let managementEventType: "enrolled" | "card_replaced";
  let savedCard: Record<string, unknown> | null = null;

  if (activeCard && activeCard.card_uid === normalizedUid) {
    // The user's current badge is the one just tapped: a confirmation, not a
    // second row (the DB allows only one active card per employee anyway).
    registeredCardId = String(activeCard.id);
    managementEventType = "enrolled";
    const { data: touched, error: touchError } = await db
      .from("project_rfid_cards")
      .update({
        card_label: label,
        last_scanned_at: nowIso,
        registered_via_board_id: boardInstanceId || null,
      })
      .eq("id", registeredCardId)
      .select("*")
      .single();
    if (touchError || !touched) {
      return {
        status: 500,
        body: { error: "Could not update the card record. The existing card is unchanged." },
      };
    }
    savedCard = touched as Record<string, unknown>;
  } else if (activeCard) {
    // Atomic replacement: park the old card and insert the new one in one
    // transaction so the user is never left cardless by a partial failure.
    const { data: replacedRow, error: replaceError } = await db.rpc(
      "replace_project_rfid_card",
      {
        p_account_id: accountId,
        p_project_id: projectId,
        p_employee_id: emp.id,
        p_old_card_id: activeCard.id,
        p_new_card_uid: normalizedUid,
        p_card_label: label,
        p_card_tech: "iso14443a_uid",
        p_board_instance_id: boardInstanceId || null,
        p_created_by: params.requestedBy,
      }
    );
    const replacedCard = Array.isArray(replacedRow)
      ? (replacedRow[0] as Record<string, unknown> | undefined)
      : ((replacedRow as Record<string, unknown> | null) ?? undefined);
    if (replaceError || !replacedCard) {
      return {
        status: 500,
        body: {
          error:
            replaceError?.message ??
            "Failed to replace the RFID card. The old card is unchanged.",
        },
      };
    }
    registeredCardId = String((replacedCard as { id: string }).id);
    managementEventType = "card_replaced";
    savedCard = replacedCard;
  } else {
    const { data: newCard, error: cardErr } = await db
      .from("project_rfid_cards")
      .insert({
        account_id: accountId,
        project_id: projectId,
        employee_id: emp.id,
        card_uid: normalizedUid,
        card_label: label,
        card_tech: "iso14443a_uid",
        status: "active",
        registered_via_board_id: boardInstanceId || null,
        last_scanned_at: nowIso,
        created_by: params.requestedBy,
      })
      .select("*")
      .single();
    if (cardErr || !newCard) {
      return {
        status: 500,
        body: {
          error: cardErr?.message ?? "Failed to save the RFID card assignment.",
        },
      };
    }
    registeredCardId = String((newCard as { id: string }).id);
    managementEventType = "enrolled";
    savedCard = newCard as Record<string, unknown>;
  }

  // Complete the session (compare-and-set). A session the expiry poll just
  // marked `failed` may still complete here — the card *was* saved — but a
  // session that already ended some other way must not be rewritten.
  const { data: completedRows } = await db
    .from("project_rfid_enrollments")
    .update({
      status: "completed",
      registered_card_id: registeredCardId,
      completed_at: nowIso,
    })
    .eq("id", sessionId)
    .in("status", ["detected", "failed"])
    .select("*")
    .maybeSingle();

  if (!completedRows) {
    const { data: finalRow } = await db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", sessionId)
      .maybeSingle();
    const final = (finalRow as EnrolmentSessionRow | null) ?? null;
    if (final?.status === "completed" && final.registered_card_id) {
      // A concurrent save already committed: answer idempotently with its card
      // so a double-click converges instead of erroring.
      const { data: cardRow } = await db
        .from("project_rfid_cards")
        .select("*")
        .eq("id", String(final.registered_card_id))
        .maybeSingle();
      return {
        status: 200,
        body: {
          ok: true,
          enrollment: final,
          card: cardRow ?? savedCard,
          idempotentReplay: true,
        },
      };
    }
    return {
      status: 409,
      body: { error: "The enrollment session ended before the card was saved." },
    };
  }
  const enrollment = completedRows as Record<string, unknown>;

  const successResp: ProjectScanResponsePayload = {
    ok: true,
    projectId,
    eventId: `enroll-save-${sessionId}`,
    cardUid: normalizedUid,
    accepted: true,
    eventType: managementEventType,
    employeeId: emp.id,
    employeeName: emp.full_name,
    cardId: registeredCardId,
    rejectionReason: null,
    buzzerTone: "enrolled",
    displayLine1: managementEventType === "card_replaced" ? "Card Replaced" : "Card Registered",
    displayLine2: emp.full_name.slice(0, 16),
    serverTimestamp: nowIso,
  };

  await Promise.all([
    recordManagementEvent({
      db,
      accountId,
      projectId,
      boardInstanceId,
      eventId: successResp.eventId,
      cardUid: normalizedUid,
      cardTech: "iso14443a_uid",
      eventType: managementEventType,
      employeeId: emp.id,
      cardId: registeredCardId,
      response: successResp,
      receivedAt: nowIso,
      clientRecordedAt: null,
    }),
    db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
    db.from("project_events").insert({
      account_id: accountId,
      project_id: projectId,
      board_instance_id: boardInstanceId || null,
      actor_user_id: params.requestedBy,
      category: "rfid",
      action:
        managementEventType === "card_replaced" ? "rfid.card_replaced" : "rfid.card_enrolled",
      severity: "info",
      summary:
        managementEventType === "card_replaced"
          ? `Replaced card with ${normalizedUid} for ${emp.full_name} (${emp.employee_code}).`
          : `Registered RFID card ${normalizedUid} to ${emp.full_name} (${emp.employee_code}).`,
      metadata: {
        employeeId: emp.id,
        cardId: registeredCardId,
        cardUid: normalizedUid,
        enrollmentSessionId: sessionId,
      },
    }),
  ]);

  await publishEnrollmentUpdate(env, deps, accountId, projectId, sessionId, "completed", {
    scannedCardUid: normalizedUid,
    registeredCardId,
    employeeId: emp.id,
  });

  return {
    status: 200,
    body: { ok: true, enrollment, card: savedCard },
  };
}

interface EnrolmentSessionRow extends Record<string, unknown> {
  id: string;
  /** NULL = association-pending live enrollment (detect first, save later). */
  employee_id: string | null;
  replace_card_id: string | null;
  card_label: string | null;
  requested_by: string | null;
  status: string;
  scanned_card_uid: string | null;
  /** UID held by a `detected` session while the operator picks the user. */
  detected_card_uid: string | null;
  registered_card_id: string | null;
  error_message: string | null;
}

/**
 * The session moved on between the board's read and our write. Answer with its
 * recorded outcome so duplicate MQTT/HTTPS deliveries converge instead of
 * flipping a completed enrolment back to "waiting".
 */
async function enrollmentAlreadyResolved(
  session: EnrolmentSessionRow | null,
  normalizedUid: string,
  input: DeviceProjectScanInput,
  projectId: string,
  nowIso: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!session) {
    return { status: 404, body: { error: "Enrolment session not found." } };
  }
  const completed = session.status === "completed";
  const reason =
    session.error_message ??
    (completed ? null : `Enrolment session is ${session.status}.`);
  // Report the honest outcome so a replay after a conflict does not tell the
  // operator the card was registered.
  const replayEventType: AttendlyScanEventType = completed
    ? session.replace_card_id
      ? "card_replaced"
      : "enrolled"
    : session.status === "conflict"
      ? "rejected_conflict"
      : "rejected_policy";
  return {
    status: 200,
    body: {
      ok: true,
      projectId,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: completed,
      eventType: replayEventType,
      employeeId: session.employee_id,
      cardId: session.registered_card_id,
      rejectionReason: reason,
      buzzerTone: completed ? "enrolled" : "error_rejected",
      displayLine1: completed ? "Card Registered" : "Enroll Closed",
      displayLine2: completed ? "Already Saved" : "Start Again",
      serverTimestamp: nowIso,
      idempotentReplay: true,
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Attendance                                                               */
/* ------------------------------------------------------------------------- */

async function processAttendanceScan(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  project: ProjectRow;
  boardInstanceId: string;
  cred: { topic_prefix: string; status: string };
  input: DeviceProjectScanInput;
  normalizedUid: string;
  cardTech: AttendlyCardTech;
  serverNow: Date;
  receivedAt: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    db,
    env,
    deps,
    accountId,
    project,
    boardInstanceId,
    cred,
    input,
    normalizedUid,
    cardTech,
    serverNow,
    receivedAt,
  } = params;

  const policy = sanitizeAttendlyPolicy(project.settings);
  const policyVersion = readPolicyVersionFromSettings(project.settings);
  const policyFingerprint = computeAttendancePolicyFingerprint(policy);
  const timeZone = project.timezone || policy.timezone || "UTC";

  // Offline events carry their original capture time. The policy is evaluated
  // at that instant — not at upload time — so a queue flushed hours later still
  // lands on the correct local date and produces the correct decision.
  const offline = input.offline === true;
  const clientRecordedAt = input.clientRecordedAt ?? null;
  const clientDate = clientRecordedAt ? new Date(clientRecordedAt) : null;
  const evaluationInstant =
    offline && clientDate && Number.isFinite(clientDate.getTime()) ? clientDate : serverNow;
  const clockTrusted = input.clockTrusted !== false;

  const { data: matchingCards } = await db
    .from("project_rfid_cards")
    .select("id,employee_id,card_uid,status")
    .eq("project_id", project.id)
    .eq("card_uid", normalizedUid)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false });

  const cardRows = (matchingCards ?? []) as Array<{
    id: string;
    employee_id: string | null;
    card_uid: string;
    status: string;
  }>;
  const activeCard = cardRows.find((c) => c.status === "active") ?? cardRows[0] ?? null;

  const recordRejection = async (
    eventType: AttendlyScanEventType,
    reason: string,
    line1: string,
    line2: string,
    cardId?: string | null,
    employeeId?: string | null,
    employeeName?: string | null,
    reasonCode?: string
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const rejResp: ProjectScanResponsePayload = {
      ok: true,
      projectId: project.id,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: false,
      eventType,
      employeeId: employeeId ?? null,
      employeeName: employeeName ?? null,
      cardId: cardId ?? null,
      rejectionReason: reason,
      reasonCode,
      buzzerTone: "error_rejected",
      displayLine1: line1,
      displayLine2: line2,
      serverTimestamp: serverNow.toISOString(),
      offline,
      clientRecordedAt,
      policyVersion,
    };

    // The event row *is* the durable record of this decision. If it cannot be
    // written the board must keep the tap queued, so a failure here is a 503 and
    // not a rejection the board would retire.
    const { error: rejectionInsertError } = await db
      .from("project_attendance_events")
      .insert({
        account_id: accountId,
        project_id: project.id,
        board_instance_id: boardInstanceId,
        employee_id: employeeId ?? null,
        card_id: cardId ?? null,
        event_id: input.eventId,
        card_uid: normalizedUid,
        card_tech: cardTech,
        event_type: eventType,
        accepted: false,
        rejection_reason: reason,
        response_payload: rejResp,
        server_received_at: receivedAt,
        client_recorded_at: clientRecordedAt,
        policy_version: policyVersion,
        policy_fingerprint: policyFingerprint,
        offline,
        clock_trusted: clockTrusted,
        device_sequence: input.deviceSequence ?? null,
        needs_review: offline && !clockTrusted,
      });
    if (rejectionInsertError) {
      return attendanceSaveFailure(db, project.id, input.eventId, normalizedUid);
    }

    await db
      .from("projects")
      .update({ last_activity_at: serverNow.toISOString() })
      .eq("id", project.id);

    await publishProjectBoardScanResult(
      env,
      deps,
      accountId,
      boardInstanceId,
      cred.topic_prefix,
      rejResp
    );
    await publishRealtimeEvents(env, deps, accountId, [
      makeRealtimeEvent(
        "project",
        "state",
        project.id,
        {
          lastScanEventId: input.eventId,
          lastScanAccepted: false,
          lastScanCardUid: normalizedUid,
          lastScanType: eventType,
        },
        "confirmed",
        serverNow.toISOString()
      ),
    ]);

    return { status: 200, body: rejResp as unknown as Record<string, unknown> };
  };

  if (!activeCard) {
    return recordRejection(
      "rejected_unregistered",
      `Unregistered RFID card ${normalizedUid}.`,
      "Unregistered",
      normalizedUid.slice(0, 16),
      null,
      null,
      null,
      "not_checked_in"
    );
  }

  if (activeCard.status !== "active") {
    return recordRejection(
      "rejected_inactive_card",
      `RFID card ${normalizedUid} is marked ${activeCard.status}.`,
      "Card Inactive",
      activeCard.status.toUpperCase().slice(0, 16),
      activeCard.id,
      activeCard.employee_id,
      null,
      "not_checked_in"
    );
  }

  if (!activeCard.employee_id) {
    return recordRejection(
      "rejected_inactive_employee",
      `RFID card ${normalizedUid} is not assigned to an employee.`,
      "Unassigned Card",
      normalizedUid.slice(0, 16),
      activeCard.id
    );
  }

  const { data: empRow } = await db
    .from("project_employees")
    .select("id,full_name,employee_code,status,deleted_at")
    .eq("id", activeCard.employee_id)
    .eq("project_id", project.id)
    .maybeSingle();

  const employee = empRow as {
    id: string;
    full_name: string;
    employee_code: string;
    status: string;
    deleted_at: string | null;
  } | null;

  if (!employee || employee.deleted_at !== null || employee.status !== "active") {
    return recordRejection(
      "rejected_inactive_employee",
      `Employee ${employee?.full_name ?? ""} is inactive.`,
      "Staff Inactive",
      "Access Denied",
      activeCard.id,
      employee?.id ?? activeCard.employee_id,
      employee?.full_name ?? null
    );
  }

  // Last accepted *attendance* event of this card, used for the debounce
  // window. Card-management rows share this table (so the Attendance Log can
  // show them), but a card activation must never start, extend, or block the
  // debounce window of an attendance tap: a badge deactivated and reactivated a
  // second before a tap would otherwise be swallowed as a duplicate.
  const { data: recentAcceptedRows } = await db
    .from("project_attendance_events")
    .select("server_received_at,client_recorded_at,event_type")
    .eq("project_id", project.id)
    .eq("card_uid", normalizedUid)
    .eq("accepted", true)
    .in("event_type", ["check_in", "late_check_in", "check_out"])
    .order("server_received_at", { ascending: false })
    .limit(1);

  const lastAcceptedRow =
    ((recentAcceptedRows ?? []) as Array<{
      server_received_at: string;
      client_recorded_at: string | null;
    }>)[0] ?? null;
  const lastCardEventAtIso =
    offline && lastAcceptedRow?.client_recorded_at
      ? lastAcceptedRow.client_recorded_at
      : (lastAcceptedRow?.server_received_at ?? null);

  // Local date of the decision instant (client time when replaying offline).
  const prelim = evaluateAttendanceScan({
    serverNow: evaluationInstant,
    timeZone,
    policy,
    employeeName: employee.full_name,
    existingRecord: null,
    lastCardEventAtIso: null,
  });

  const { data: dailyRow } = await db
    .from("project_attendance_records")
    .select("*")
    .eq("project_id", project.id)
    .eq("employee_id", employee.id)
    .eq("attendance_date", prelim.attendanceDate)
    .maybeSingle();

  const existingDaily = dailyRow
    ? (() => {
        const d = dailyRow as {
          id: string;
          status: AttendlyDailyStatus;
          first_check_in_at: string;
          last_check_out_at: string | null;
          late_minutes: number;
          worked_minutes: number;
          scan_count: number;
        };
        return {
          id: d.id,
          status: d.status,
          firstCheckInAt: d.first_check_in_at,
          lastCheckOutAt: d.last_check_out_at,
          lateMinutes: d.late_minutes,
          workedMinutes: d.worked_minutes,
          scanCount: d.scan_count,
        };
      })()
    : null;

  const evalResult: AttendanceScanEvaluation = evaluateAttendanceScan({
    serverNow: evaluationInstant,
    timeZone,
    policy,
    employeeName: employee.full_name,
    existingRecord: existingDaily,
    lastCardEventAtIso,
  });

  let attendanceRecordId: string | null = existingDaily?.id ?? null;
  const eventIso = evaluationInstant.toISOString();

  if (evalResult.accepted) {
    const isCheckIn =
      evalResult.eventType === "check_in" || evalResult.eventType === "late_check_in";

    if (isCheckIn) {
      if (!existingDaily || existingDaily.lastCheckOutAt) {
        // A repeat check-in after checkout starts a fresh daily record; the
        // unique (project, employee, date) row is reused, not duplicated.
        if (existingDaily) {
          const { error: updateError } = await db
            .from("project_attendance_records")
            .update({
              status: evalResult.dailyStatus ?? "present",
              first_check_in_at: eventIso,
              last_check_out_at: null,
              check_in_card_uid: normalizedUid,
              check_in_board_id: boardInstanceId,
              check_out_card_uid: null,
              check_out_board_id: null,
              late_minutes: evalResult.lateMinutes,
              early_departure: false,
              worked_minutes: 0,
              scan_count: existingDaily.scanCount + 1,
              policy_version: policyVersion,
              first_check_in_offline: offline,
              last_check_out_offline: false,
            })
            .eq("id", existingDaily.id);
          if (updateError) {
            return attendanceSaveFailure(db, project.id, input.eventId, normalizedUid);
          }
        } else {
          const { data: createdRec, error: createError } = await db
            .from("project_attendance_records")
            .insert({
              account_id: accountId,
              project_id: project.id,
              employee_id: employee.id,
              attendance_date: evalResult.attendanceDate,
              status: evalResult.dailyStatus ?? "present",
              first_check_in_at: eventIso,
              check_in_card_uid: normalizedUid,
              check_in_board_id: boardInstanceId,
              late_minutes: evalResult.lateMinutes,
              early_departure: false,
              worked_minutes: 0,
              scan_count: 1,
              policy_version: policyVersion,
              first_check_in_offline: offline,
            })
            .select("id")
            .single();
          attendanceRecordId = (createdRec as { id?: string } | null)?.id ?? null;
          if (createError || !attendanceRecordId) {
            return attendanceSaveFailure(db, project.id, input.eventId, normalizedUid);
          }
        }
      }
    } else if (evalResult.eventType === "check_out" && existingDaily) {
      const { error: updateError } = await db
        .from("project_attendance_records")
        .update({
          status: "checked_out",
          last_check_out_at: eventIso,
          check_out_card_uid: normalizedUid,
          check_out_board_id: boardInstanceId,
          early_departure: evalResult.earlyDeparture,
          worked_minutes: evalResult.workedMinutes,
          scan_count: existingDaily.scanCount + 1,
          policy_version: policyVersion,
          last_check_out_offline: offline,
        })
        .eq("id", existingDaily.id);
      if (updateError) {
        return attendanceSaveFailure(db, project.id, input.eventId, normalizedUid);
      }
    }
  }

  const scanResp: ProjectScanResponsePayload = {
    ok: true,
    projectId: project.id,
    eventId: input.eventId,
    cardUid: normalizedUid,
    accepted: evalResult.accepted,
    eventType: evalResult.eventType,
    attendanceDate: evalResult.attendanceDate,
    dailyStatus: evalResult.dailyStatus,
    employeeId: employee.id,
    employeeName: employee.full_name,
    cardId: activeCard.id,
    rejectionReason: evalResult.rejectionReason,
    reasonCode: evalResult.reasonCode,
    buzzerTone: evalResult.buzzerTone,
    displayLine1: evalResult.displayLine1,
    displayLine2: evalResult.displayLine2,
    serverTimestamp: serverNow.toISOString(),
    offline,
    clientRecordedAt,
    policyVersion,
    needsReview: offline && !clockTrusted,
  };

  const { error: eventInsertError } = await db
    .from("project_attendance_events")
    .insert({
      account_id: accountId,
      project_id: project.id,
      board_instance_id: boardInstanceId,
      employee_id: employee.id,
      card_id: activeCard.id,
      attendance_record_id: attendanceRecordId,
      event_id: input.eventId,
      card_uid: normalizedUid,
      card_tech: cardTech,
      event_type: evalResult.eventType,
      accepted: evalResult.accepted,
      rejection_reason: evalResult.rejectionReason,
      response_payload: scanResp,
      server_received_at: receivedAt,
      client_recorded_at: clientRecordedAt,
      policy_version: policyVersion,
      policy_fingerprint: policyFingerprint,
      offline,
      clock_trusted: clockTrusted,
      device_sequence: input.deviceSequence ?? null,
      needs_review: (offline && !clockTrusted) || evalResult.reasonCode !== "ok",
      review_note: offline && !clockTrusted ? "Device clock was not trusted at capture." : null,
    });

  if (eventInsertError) {
    // The decision was already applied to the daily record above, so this is the
    // narrow case where the record moved but its audit row did not. Answering
    // 200 would let the board delete a tap that has no event row; answering 503
    // makes it retry, and the retry is recognised by the (project, event_id)
    // lookup at the top of this function.
    return attendanceSaveFailure(db, project.id, input.eventId, normalizedUid);
  }

  await Promise.all([
    db
      .from("project_rfid_cards")
      .update({ last_scanned_at: serverNow.toISOString() })
      .eq("id", activeCard.id),
    db
      .from("projects")
      .update({ last_activity_at: serverNow.toISOString() })
      .eq("id", project.id),
  ]);

  await publishProjectBoardScanResult(
    env,
    deps,
    accountId,
    boardInstanceId,
    cred.topic_prefix,
    scanResp
  );

  await publishRealtimeEvents(env, deps, accountId, [
    makeRealtimeEvent(
      "project",
      "state",
      project.id,
      {
        lastScanEventId: input.eventId,
        lastScanAccepted: evalResult.accepted,
        lastScanType: evalResult.eventType,
        employeeId: employee.id,
        employeeName: employee.full_name,
        attendanceDate: evalResult.attendanceDate,
        offline,
      },
      "confirmed",
      serverNow.toISOString()
    ),
  ]);

  return { status: 200, body: scanResp as unknown as Record<string, unknown> };
}

/** A failed save must never look like a success to the reader. */
async function attendanceSaveFailure(
  _db: DbClient,
  _projectId: string,
  _eventId: string,
  _uid: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  return {
    status: 503,
    body: {
      error: "Attendance could not be saved. The event was not recorded; retry it.",
      retryable: true,
    },
  };
}

export function readPolicyVersionFromSettings(
  settings: Record<string, unknown> | null | undefined
): number {
  const raw = settings?.policyVersion;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}

/* ------------------------------------------------------------------------- */
/* Offline queue batch upload                                               */
/* ------------------------------------------------------------------------- */

export interface OfflineBatchResultEntry {
  eventId: string;
  accepted: boolean;
  eventType: AttendlyScanEventType;
  idempotentReplay: boolean;
  rejectionReason?: string | null;
  /** Machine-readable reason, so the board can show the same wording as online. */
  reasonCode?: string;
  /** The accepted tap was captured with an untrusted clock and needs review. */
  needsReview?: boolean;
  serverTimestamp: string;
}

/**
 * Processes a batch of queued offline events.
 *
 * Each event is handled by the same authoritative pipeline, so a batch that
 * overlaps events already uploaded (partial retry) returns `idempotentReplay`
 * for those and only stores the genuinely new ones. The board deletes an event
 * from its queue only when its entry says `accepted` or `idempotentReplay`.
 */
export async function processDeviceOfflineBatch(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  boardInstanceId: string;
  input: z.infer<typeof deviceOfflineBatchSchema>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, env, deps, accountId, boardInstanceId, input } = params;
  const results: OfflineBatchResultEntry[] = [];
  let stored = 0;
  let rejected = 0;

  for (const raw of input.events) {
    const event = { ...raw, offline: raw.offline ?? true };
    const result = await processDeviceProjectScan({
      db,
      env,
      deps,
      accountId,
      boardInstanceId,
      input: event,
    });

    const body = result.body as Partial<ProjectScanResponsePayload> & {
      error?: string;
      retryable?: boolean;
    };

    if (result.status >= 500) {
      // Abort the batch: the caller must keep the remaining events queued.
      return {
        status: result.status,
        body: {
          ...body,
          batchId: input.batchId,
          results,
          stored,
          rejected,
          batchAborted: true,
        },
      };
    }

    if (typeof body.accepted === "boolean") {
      if (body.accepted) stored++;
      else rejected++;
      results.push({
        eventId: event.eventId,
        accepted: body.accepted,
        eventType: (body.eventType ?? "rejected_policy") as AttendlyScanEventType,
        idempotentReplay: body.idempotentReplay === true,
        rejectionReason: body.rejectionReason ?? null,
        reasonCode: body.reasonCode,
        needsReview: body.needsReview === true,
        serverTimestamp: body.serverTimestamp ?? new Date().toISOString(),
      });
    } else {
      rejected++;
      results.push({
        eventId: event.eventId,
        accepted: false,
        eventType: "rejected_policy",
        idempotentReplay: false,
        rejectionReason: body.error ?? "Event was not accepted.",
        serverTimestamp: new Date().toISOString(),
      });
    }
  }

  const nowIso = new Date().toISOString();
  await Promise.all([
    db
      .from("project_attendance_events")
      .update({ sync_batch_id: input.batchId })
      .eq("account_id", accountId)
      .eq("board_instance_id", boardInstanceId)
      .in(
        "event_id",
        input.events.map((e) => e.eventId)
      )
      .is("sync_batch_id", null),
    db
      .from("board_instances")
      .update({
        status: "online",
        last_communication_at: nowIso,
        ...(input.firmwareVersion ? { firmware_version: input.firmwareVersion } : {}),
      })
      .eq("id", boardInstanceId)
      .eq("account_id", accountId),
  ]);

  return {
    status: 200,
    body: {
      ok: true,
      batchId: input.batchId,
      serverTimestamp: nowIso,
      stored,
      rejected,
      results,
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Hardware self-test ack                                                   */
/* ------------------------------------------------------------------------- */

export async function processDeviceHardwareTestAck(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  boardInstanceId: string;
  input: z.infer<typeof deviceHardwareTestAckSchema>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, env, deps, accountId, boardInstanceId, input } = params;
  const nowIso = new Date().toISOString();

  const { data: projRow } = await db
    .from("projects")
    .select("id,name")
    .eq("account_id", accountId)
    .or(`board_instance_id.eq.${boardInstanceId},pending_replacement_board_id.eq.${boardInstanceId}`)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!projRow) {
    return { status: 404, body: { error: "No project associated with this board." } };
  }

  const project = projRow as { id: string; name: string };
  const familyOk =
    !input.firmwareFamily ||
    input.firmwareFamily.trim().toLowerCase() === "homecoreos-access";
  const passed = Boolean(input.rc522Ok && input.buzzerOk && input.displayOk && familyOk);
  const nextStatus = passed ? "passed" : "failed";

  await Promise.all([
    db
      .from("projects")
      .update({
        hardware_test_status: nextStatus,
        hardware_tested_at: nowIso,
        last_activity_at: nowIso,
      })
      .eq("id", project.id),
    db.from("project_events").insert({
      account_id: accountId,
      project_id: project.id,
      board_instance_id: boardInstanceId,
      category: "hardware",
      action: passed ? "hardware.test_passed" : "hardware.test_failed",
      severity: passed ? "info" : "warn",
      summary: passed
        ? `Hardware connectivity test passed (RC522 ${input.rc522VersionHex ?? "OK"}, Buzzer OK).`
        : `Hardware connectivity check reported issue (RC522=${input.rc522Ok}, Buzzer=${input.buzzerOk}, Display=${input.displayOk}).`,
      metadata: input as unknown as Record<string, unknown>,
    }),
  ]);

  await publishRealtimeEvents(env, deps, accountId, [
    makeRealtimeEvent(
      "project",
      "updated",
      project.id,
      {
        hardwareTestStatus: nextStatus,
        hardwareTestedAt: nowIso,
        hardwareTestReport: input,
      },
      "confirmed",
      nowIso
    ),
  ]);

  return {
    status: 200,
    body: {
      ok: true,
      projectId: project.id,
      hardwareTestStatus: nextStatus,
      testedAt: nowIso,
    },
  };
}

export type { AttendlyPolicySettings };
