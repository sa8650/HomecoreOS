import {
  evaluateAttendanceScan,
  normalizeRfidUid,
  sanitizeAttendlyPolicy,
  type AttendlyBuzzerTone,
  type AttendlyCardTech,
  type AttendlyDailyStatus,
  type AttendlyScanEventType,
} from "@homecoreos/shared";
import { z } from "zod";
import type { WorkerBindings } from "../config/env";
import { captureBoardLog, createBoardLogCollector } from "./board-log";
import type { CustomFetch, DbClient } from "./db";
import { EmqxClient, buildControllerTopicPrefix, isEmqxConfigured } from "./emqx";
import { makeRealtimeEvent, publishRealtimeEvents } from "./realtime";

export const deviceProjectScanSchema = z.object({
  eventId: z.string().trim().min(1).max(96),
  cardUid: z.string().trim().min(4).max(64),
  cardTech: z
    .enum(["iso14443a_uid", "mifare_classic_uid", "ntag_uid", "desfire_aes_future"])
    .optional(),
  enrollmentSessionId: z.string().uuid().optional(),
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
  buzzerTone: AttendlyBuzzerTone;
  displayLine1: string;
  displayLine2: string;
  serverTimestamp: string;
}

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
    // Best-effort MQTT echo; device also receives direct HTTPS JSON response
  }
}

export async function processDeviceProjectScan(params: {
  db: DbClient;
  env: WorkerBindings;
  deps: { emqxFetch?: CustomFetch };
  accountId: string;
  boardInstanceId: string;
  input: z.infer<typeof deviceProjectScanSchema>;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, env, deps, accountId, boardInstanceId, input } = params;

  // 1. Reject non-HomecoreOS-Access firmware immediately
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

  // 2. Verify active MQTT credentials & authorized project assignment for this board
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

  const board = boardRes.data as {
    id: string;
    name: string;
    pairing_status: string;
    status: string;
    board_purpose?: string | null;
  } | null;
  const cred = credRes.data as { topic_prefix: string; status: string } | null;
  const project = projRes.data as {
    id: string;
    name: string;
    status: string;
    timezone: string;
    settings: Record<string, unknown> | null;
    board_instance_id: string | null;
  } | null;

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

  // The projects table only allows setup_in_progress / active / paused.
  // Paused projects must reject scans (with a valid ledger event type);
  // setup_in_progress still allows live enrollment capture during install.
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

  // 3. Database-backed idempotency check by (project_id, event_id)
  const { data: existingEvent } = await db
    .from("project_attendance_events")
    .select("response_payload")
    .eq("project_id", project.id)
    .eq("event_id", input.eventId)
    .maybeSingle();

  if (existingEvent) {
    const cached = (existingEvent as { response_payload?: Record<string, unknown> })
      .response_payload;
    if (cached && typeof cached === "object") {
      return {
        status: 200,
        body: { ...cached, idempotentReplay: true },
      };
    }
  }

  const serverNow = new Date();
  const nowIso = serverNow.toISOString();
  const collector = createBoardLogCollector();

  // Refresh board live communication timestamp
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

  // 4. Check for active live RFID enrollment session on this project & board
  let activeEnrollmentQuery = db
    .from("project_rfid_enrollments")
    .select("*")
    .eq("account_id", accountId)
    .eq("project_id", project.id)
    .eq("board_instance_id", boardInstanceId)
    .eq("status", "awaiting_scan")
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(1);

  if (input.enrollmentSessionId) {
    activeEnrollmentQuery = db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", input.enrollmentSessionId)
      .eq("account_id", accountId)
      .eq("project_id", project.id)
      .eq("board_instance_id", boardInstanceId)
      .eq("status", "awaiting_scan")
      .gt("expires_at", nowIso)
      .limit(1);
  }

  const { data: enrollRows } = await activeEnrollmentQuery;
  const activeEnroll = ((enrollRows ?? []) as Array<{
    id: string;
    employee_id: string;
    replace_card_id: string | null;
    card_label: string | null;
    requested_by: string | null;
  }>)[0];

  if (activeEnroll) {
    const [{ data: empRow }, { data: existingUidCard }] = await Promise.all([
      db
        .from("project_employees")
        .select("id,full_name,employee_code,status,deleted_at")
        .eq("id", activeEnroll.employee_id)
        .eq("project_id", project.id)
        .maybeSingle(),
      db
        .from("project_rfid_cards")
        .select("id,employee_id,status")
        .eq("project_id", project.id)
        .eq("card_uid", normalizedUid)
        .eq("status", "active")
        .is("deleted_at", null)
        .maybeSingle(),
    ]);

    const emp = empRow as {
      id: string;
      full_name: string;
      employee_code: string;
      status: string;
      deleted_at: string | null;
    } | null;

    if (!emp || emp.deleted_at !== null) {
      await db
        .from("project_rfid_enrollments")
        .update({
          status: "cancelled",
          error_message: "Target employee record is no longer active.",
          completed_at: nowIso,
        })
        .eq("id", activeEnroll.id);
      return { status: 409, body: { error: "Target employee is no longer available." } };
    }

    const dupCard = existingUidCard as { id: string; employee_id: string | null } | null;
    if (dupCard && dupCard.employee_id !== emp.id) {
      let conflictOwner = "another employee";
      if (dupCard.employee_id) {
        const { data: otherEmp } = await db
          .from("project_employees")
          .select("full_name")
          .eq("id", dupCard.employee_id)
          .maybeSingle();
        if (otherEmp) {
          conflictOwner = (otherEmp as { full_name: string }).full_name;
        }
      }

      const conflictMsg = `Card ${normalizedUid} is already assigned to ${conflictOwner}.`;
      await db
        .from("project_rfid_enrollments")
        .update({
          status: "conflict",
          scanned_card_uid: normalizedUid,
          error_message: conflictMsg,
          completed_at: nowIso,
        })
        .eq("id", activeEnroll.id);

      const conflictResp: ProjectScanResponsePayload = {
        ok: true,
        projectId: project.id,
        eventId: input.eventId,
        cardUid: normalizedUid,
        accepted: false,
        eventType: "rejected_policy",
        employeeId: emp.id,
        employeeName: emp.full_name,
        rejectionReason: conflictMsg,
        buzzerTone: "error_rejected",
        displayLine1: "Duplicate Card",
        displayLine2: "Already In Use",
        serverTimestamp: nowIso,
      };

      await db.from("project_attendance_events").insert({
        account_id: accountId,
        project_id: project.id,
        board_instance_id: boardInstanceId,
        employee_id: emp.id,
        event_id: input.eventId,
        card_uid: normalizedUid,
        card_tech: cardTech,
        event_type: "rejected_policy",
        accepted: false,
        rejection_reason: conflictMsg,
        response_payload: conflictResp,
        server_received_at: nowIso,
      });

      await captureBoardLog(
        { db, env, deps, collector },
        {
          accountId,
          boardInstanceId,
          category: "device",
          severity: "warning",
          status: "rejected",
          method: "mqtt",
          source: boardInstanceId,
          message: `RFID registration rejected: ${conflictMsg}`,
          dedupeKey: `proj:enroll-conflict:${project.id}:${input.eventId}`,
        }
      );

      await publishProjectBoardScanResult(
        env,
        deps,
        accountId,
        boardInstanceId,
        cred.topic_prefix,
        conflictResp
      );
      await publishRealtimeEvents(env, deps, accountId, [
        ...collector.events,
        makeRealtimeEvent(
          "project",
          "updated",
          project.id,
          {
            enrollmentSessionId: activeEnroll.id,
            enrollmentStatus: "conflict",
            scannedCardUid: normalizedUid,
            errorMessage: conflictMsg,
          },
          "confirmed",
          nowIso
        ),
      ]);

      return { status: 200, body: conflictResp as unknown as Record<string, unknown> };
    }

    // Deactivate/replace any prior active card on this employee so 1-active-card invariant holds cleanly
    const { data: priorActiveCards } = await db
      .from("project_rfid_cards")
      .select("id")
      .eq("project_id", project.id)
      .eq("employee_id", emp.id)
      .eq("status", "active")
      .is("deleted_at", null);

    const priorIds = ((priorActiveCards ?? []) as Array<{ id: string }>)
      .map((c) => c.id)
      .filter((id) => id !== dupCard?.id);

    if (priorIds.length > 0) {
      await db
        .from("project_rfid_cards")
        .update({
          status: activeEnroll.replace_card_id ? "replaced" : "deactivated",
          deactivated_at: nowIso,
        })
        .in("id", priorIds);
    }

    let registeredCardId: string;
    if (dupCard && dupCard.employee_id === emp.id) {
      registeredCardId = dupCard.id;
      await db
        .from("project_rfid_cards")
        .update({
          card_label: activeEnroll.card_label ?? `${emp.full_name} Badge`,
          last_scanned_at: nowIso,
          registered_via_board_id: boardInstanceId,
        })
        .eq("id", dupCard.id);
    } else {
      const { data: newCard, error: cardErr } = await db
        .from("project_rfid_cards")
        .insert({
          account_id: accountId,
          project_id: project.id,
          employee_id: emp.id,
          card_uid: normalizedUid,
          card_label: activeEnroll.card_label ?? `${emp.full_name} Badge`,
          card_tech: cardTech,
          status: "active",
          registered_via_board_id: boardInstanceId,
          last_scanned_at: nowIso,
          created_by: activeEnroll.requested_by,
        })
        .select("id")
        .single();

      if (cardErr || !newCard) {
        return {
          status: 409,
          body: { error: cardErr?.message ?? "Failed to save RFID card assignment." },
        };
      }
      registeredCardId = (newCard as { id: string }).id;
    }

    if (activeEnroll.replace_card_id && activeEnroll.replace_card_id !== registeredCardId) {
      await db
        .from("project_rfid_cards")
        .update({
          status: "replaced",
          replaced_by_card_id: registeredCardId,
          deactivated_at: nowIso,
        })
        .eq("id", activeEnroll.replace_card_id)
        .eq("project_id", project.id);
    }

    await Promise.all([
      db
        .from("project_rfid_enrollments")
        .update({
          status: "completed",
          scanned_card_uid: normalizedUid,
          registered_card_id: registeredCardId,
          completed_at: nowIso,
        })
        .eq("id", activeEnroll.id),
      db
        .from("projects")
        .update({ last_activity_at: nowIso })
        .eq("id", project.id),
      db.from("project_events").insert({
        account_id: accountId,
        project_id: project.id,
        board_instance_id: boardInstanceId,
        actor_user_id: activeEnroll.requested_by,
        category: "rfid",
        action: "rfid.card_enrolled",
        severity: "info",
        summary: `Registered RFID card ${normalizedUid} to ${emp.full_name} (${emp.employee_code}).`,
        metadata: {
          employeeId: emp.id,
          cardId: registeredCardId,
          cardUid: normalizedUid,
          replacedCardId: activeEnroll.replace_card_id,
        },
      }),
    ]);

    const enrollResp: ProjectScanResponsePayload = {
      ok: true,
      projectId: project.id,
      eventId: input.eventId,
      cardUid: normalizedUid,
      accepted: true,
      eventType: "enrolled",
      employeeId: emp.id,
      employeeName: emp.full_name,
      cardId: registeredCardId,
      rejectionReason: null,
      buzzerTone: "enrolled",
      displayLine1: "Card Registered",
      displayLine2: emp.full_name.slice(0, 16),
      serverTimestamp: nowIso,
    };

    await db.from("project_attendance_events").insert({
      account_id: accountId,
      project_id: project.id,
      board_instance_id: boardInstanceId,
      employee_id: emp.id,
      card_id: registeredCardId,
      event_id: input.eventId,
      card_uid: normalizedUid,
      card_tech: cardTech,
      event_type: "enrolled",
      accepted: true,
      response_payload: enrollResp,
      server_received_at: nowIso,
    });

    await captureBoardLog(
      { db, env, deps, collector },
      {
        accountId,
        boardInstanceId,
        category: "device",
        severity: "success",
        status: "executed",
        method: "mqtt",
        source: boardInstanceId,
        message: `RFID card ${normalizedUid} enrolled for ${emp.full_name}.`,
        dedupeKey: `proj:enroll-ok:${project.id}:${input.eventId}`,
      }
    );

    await publishProjectBoardScanResult(
      env,
      deps,
      accountId,
      boardInstanceId,
      cred.topic_prefix,
      enrollResp
    );
    await publishRealtimeEvents(env, deps, accountId, [
      ...collector.events,
      makeRealtimeEvent(
        "project",
        "updated",
        project.id,
        {
          enrollmentSessionId: activeEnroll.id,
          enrollmentStatus: "completed",
          scannedCardUid: normalizedUid,
          registeredCardId,
          employeeId: emp.id,
        },
        "confirmed",
        nowIso
      ),
    ]);

    return { status: 200, body: enrollResp as unknown as Record<string, unknown> };
  }

  // 5. Normal Attendance Scan Flow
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
    employeeName?: string | null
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
      buzzerTone: "error_rejected",
      displayLine1: line1,
      displayLine2: line2,
      serverTimestamp: nowIso,
    };

    await Promise.all([
      db.from("project_attendance_events").insert({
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
        server_received_at: nowIso,
      }),
      db
        .from("projects")
        .update({ last_activity_at: nowIso })
        .eq("id", project.id),
    ]);

    await captureBoardLog(
      { db, env, deps, collector },
      {
        accountId,
        boardInstanceId,
        category: "device",
        severity: "warning",
        status: "rejected",
        method: "mqtt",
        source: boardInstanceId,
        message: `Scan rejected (${normalizedUid}): ${reason}`,
        dedupeKey: `proj:scan-rej:${project.id}:${input.eventId}`,
      }
    );

    await publishProjectBoardScanResult(
      env,
      deps,
      accountId,
      boardInstanceId,
      cred.topic_prefix,
      rejResp
    );
    await publishRealtimeEvents(env, deps, accountId, [
      ...collector.events,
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
        nowIso
      ),
    ]);

    return { status: 200, body: rejResp as unknown as Record<string, unknown> };
  };

  if (!activeCard) {
    return recordRejection(
      "rejected_unregistered",
      `Unregistered RFID card ${normalizedUid}.`,
      "Unregistered",
      normalizedUid.slice(0, 16)
    );
  }

  if (activeCard.status !== "active") {
    return recordRejection(
      "rejected_inactive_card",
      `RFID card ${normalizedUid} is marked ${activeCard.status}.`,
      "Card Disabled",
      activeCard.status.toUpperCase(),
      activeCard.id,
      activeCard.employee_id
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

  const policy = sanitizeAttendlyPolicy(project.settings);

  // Fetch last accepted scan for debounce + any existing daily record
  const { data: recentAcceptedRows } = await db
    .from("project_attendance_events")
    .select("server_received_at")
    .eq("project_id", project.id)
    .eq("card_uid", normalizedUid)
    .eq("accepted", true)
    .order("server_received_at", { ascending: false })
    .limit(1);

  const lastCardEventAtIso =
    ((recentAcceptedRows ?? []) as Array<{ server_received_at: string }>)[0]
      ?.server_received_at ?? null;

  // Determine local date key first via preliminary evaluation
  const prelim = evaluateAttendanceScan({
    serverNow,
    timeZone: project.timezone || "UTC",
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

  const evalResult = evaluateAttendanceScan({
    serverNow,
    timeZone: project.timezone || "UTC",
    policy,
    employeeName: employee.full_name,
    existingRecord: existingDaily,
    lastCardEventAtIso,
  });

  let attendanceRecordId: string | null = existingDaily?.id ?? null;

  if (evalResult.accepted) {
    if (
      (evalResult.eventType === "check_in" || evalResult.eventType === "late_check_in") &&
      !existingDaily
    ) {
      const { data: createdRec, error: createError } = await db
        .from("project_attendance_records")
        .insert({
          account_id: accountId,
          project_id: project.id,
          employee_id: employee.id,
          attendance_date: evalResult.attendanceDate,
          status: evalResult.dailyStatus ?? "present",
          first_check_in_at: nowIso,
          check_in_card_uid: normalizedUid,
          check_in_board_id: boardInstanceId,
          late_minutes: evalResult.lateMinutes,
          early_departure: false,
          worked_minutes: 0,
          scan_count: 1,
        })
        .select("id")
        .single();
      attendanceRecordId = (createdRec as { id?: string } | null)?.id ?? null;
      if (createError || !attendanceRecordId) {
        return { status: 503, body: { error: "Attendance could not be saved. Please try again." } };
      }
    } else if (evalResult.eventType === "check_out" && existingDaily) {
      const { error: updateError } = await db
        .from("project_attendance_records")
        .update({
          status: "checked_out",
          last_check_out_at: nowIso,
          check_out_card_uid: normalizedUid,
          check_out_board_id: boardInstanceId,
          early_departure: evalResult.earlyDeparture,
          worked_minutes: evalResult.workedMinutes,
          scan_count: existingDaily.scanCount + 1,
        })
        .eq("id", existingDaily.id);
      if (updateError) {
        return { status: 503, body: { error: "Attendance could not be saved. Please try again." } };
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
    buzzerTone: evalResult.buzzerTone,
    displayLine1: evalResult.displayLine1,
    displayLine2: evalResult.displayLine2,
    serverTimestamp: nowIso,
  };

  await Promise.all([
    db.from("project_attendance_events").insert({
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
      server_received_at: nowIso,
    }),
    db
      .from("project_rfid_cards")
      .update({ last_scanned_at: nowIso })
      .eq("id", activeCard.id),
    db
      .from("projects")
      .update({ last_activity_at: nowIso })
      .eq("id", project.id),
  ]);

  await captureBoardLog(
    { db, env, deps, collector },
    {
      accountId,
      boardInstanceId,
      category: "device",
      severity: evalResult.accepted ? "success" : "info",
      status: evalResult.accepted ? "executed" : "rejected",
      method: "mqtt",
      source: boardInstanceId,
      message: evalResult.accepted
        ? `${employee.full_name} (${employee.employee_code}): ${evalResult.eventType.replace(/_/g, " ")} at ${evalResult.localTimeLabel}.`
        : `${employee.full_name}: ${evalResult.rejectionReason ?? evalResult.eventType}`,
      dedupeKey: `proj:scan:${project.id}:${input.eventId}`,
    }
  );

  await publishProjectBoardScanResult(
    env,
    deps,
    accountId,
    boardInstanceId,
    cred.topic_prefix,
    scanResp
  );

  await publishRealtimeEvents(env, deps, accountId, [
    ...collector.events,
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
      },
      "confirmed",
      nowIso
    ),
  ]);

  return { status: 200, body: scanResp as unknown as Record<string, unknown> };
}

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

  const collector = createBoardLogCollector();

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
    captureBoardLog(
      { db, env, deps, collector },
      {
        accountId,
        boardInstanceId,
        category: "device",
        severity: passed ? "success" : "warning",
        status: passed ? "executed" : "failed",
        method: "http",
        source: boardInstanceId,
        message: passed
          ? `Hardware self-test passed (RC522 ${input.rc522VersionHex ?? "ready"}).`
          : `Hardware self-test failed (RC522=${input.rc522Ok}, Buzzer=${input.buzzerOk}, Display=${input.displayOk}).`,
        dedupeKey: `proj:hwtest:${project.id}:${input.requestId ?? nowIso}`,
      }
    ),
  ]);

  await publishRealtimeEvents(env, deps, accountId, [
    ...collector.events,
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
