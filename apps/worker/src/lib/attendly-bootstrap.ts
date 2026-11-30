import {
  computeAttendancePolicyFingerprint,
  sanitizeAttendlyPolicy,
} from "@homecoreos/shared";
import { z } from "zod";
import type { WorkerBindings } from "../config/env";
import type { CustomFetch, DbClient } from "./db";

/**
 * The offline authorisation snapshot a board keeps in its persistent store.
 *
 * Deliberately minimal, and deliberately *free of employee names* beyond what
 * the display needs: the board shows the name on its OLED/LCD for a few
 * seconds, so a short display label is cached; the full employee record, email,
 * phone and notes never leave Postgres. A stolen reader therefore exposes card
 * UIDs, a short display label, and the attendance policy - not a personnel file.
 */
export const ATTENDLY_BOOTSTRAP_SCHEMA = 1;

export const deviceAttendlyBootstrapAckSchema = z.object({
  policyVersion: z.number().int().min(0).max(2 ** 31 - 1),
  policyFingerprint: z.string().trim().max(40).optional(),
  authorizedCardCount: z.number().int().min(0).max(100_000),
  storedEventCount: z.number().int().min(0).max(1_000_000),
  pendingEventCount: z.number().int().min(0).max(1_000_000),
  queueCapacity: z.number().int().min(0).max(1_000_000).optional(),
  clockTrusted: z.boolean().optional(),
  firmwareVersion: z.string().trim().max(48).optional(),
  lastSuccessfulSyncAt: z.string().datetime({ offset: true }).optional(),
});

/**
 * Builds and returns the full offline cache for a board.
 *
 * `policyVersion` and `fingerprint` are the cache keys: the board compares them
 * with what it already stored and only rewrites flash when they differ, so a
 * heartbeat-driven resync does not wear the partition out.
 */
export async function buildAttendlyOfflineBootstrap(params: {
  db: DbClient;
  env: WorkerBindings;
  accountId: string;
  boardInstanceId: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { db, accountId, boardInstanceId } = params;

  const { data: projRow } = await db
    .from("projects")
    .select("id,name,status,timezone,settings,board_instance_id")
    .eq("account_id", accountId)
    .eq("board_instance_id", boardInstanceId)
    .is("deleted_at", null)
    .maybeSingle();

  if (!projRow) {
    return { status: 403, body: { error: "No project assigned to this board." } };
  }

  const project = projRow as {
    id: string;
    name: string;
    status: string;
    timezone: string;
    settings: Record<string, unknown> | null;
    board_instance_id: string | null;
  };

  const projectId = project.id;
  const policy = sanitizeAttendlyPolicy(project.settings);
  const rawVersion = project.settings?.policyVersion;
  const policyVersion =
    typeof rawVersion === "number" && rawVersion >= 1 ? Math.round(rawVersion) : 1;
  const policyFingerprint = computeAttendancePolicyFingerprint(policy);

  // Authorisation cache: only cards that are active *right now*, plus their
  // employee's active status. An inactive card is never sent, so a board that
  // goes offline afterwards cannot accept it from a stale cache either.
  const [cardsRes, empsRes] = await Promise.all([
    db
      .from("project_rfid_cards")
      .select("id,card_uid,employee_id,status,card_label,last_scanned_at")
      .eq("project_id", projectId)
      .eq("status", "active")
      .is("deleted_at", null),
    db
      .from("project_employees")
      .select("id,full_name,employee_code,status")
      .eq("project_id", projectId)
      .is("deleted_at", null),
  ]);

  const employees = (empsRes.data ?? []) as Array<{
    id: string;
    full_name: string;
    employee_code: string;
    status: string;
  }>;
  const activeEmployeeIds = new Set(
    employees.filter((e) => e.status === "active").map((e) => e.id)
  );
  const employeeById = new Map(employees.map((e) => [e.id, e]));

  const authorizedCards = ((cardsRes.data ?? []) as Array<{
    id: string;
    card_uid: string;
    employee_id: string | null;
    status: string;
    card_label: string | null;
  }>)
    .filter((c) => c.employee_id && activeEmployeeIds.has(c.employee_id))
    .map((c) => {
      const emp = employeeById.get(c.employee_id as string)!;
      return {
        cardUid: c.card_uid,
        cardId: c.id,
        employeeId: emp.id,
        // The display label is the only personnel text the board caches. It is
        // shortened to what the 2x16/2x20 display can actually show.
        displayName: emp.full_name.slice(0, 16),
        employeeCode: emp.employee_code,
      };
    });

  // Today's local-date attendance state, so the board can prevent a duplicate
  // check-in and an invalid check-out transition before it has any uplink.
  const { resolveLocalWallTime } = await import("@homecoreos/shared");
  const today = resolveLocalWallTime(new Date(), project.timezone || policy.timezone);
  const { data: todayRecs } = await db
    .from("project_attendance_records")
    .select("employee_id,status,first_check_in_at,last_check_out_at,late_minutes")
    .eq("project_id", projectId)
    .eq("attendance_date", today.dateKey);

  const { data: syncState } = await db
    .from("project_device_sync_state")
    .select("*")
    .eq("project_id", projectId)
    .eq("board_instance_id", boardInstanceId)
    .maybeSingle();

  const nowIso = new Date().toISOString();

  return {
    status: 200,
    body: {
      ok: true,
      schema: ATTENDLY_BOOTSTRAP_SCHEMA,
      projectId,
      projectName: project.name,
      projectStatus: project.status,
      timezone: project.timezone || policy.timezone,
      localDate: today.dateKey,
      policyVersion,
      policyFingerprint,
      policy,
      authorizedCards,
      dailyState: (todayRecs ?? []) as Array<{
        employee_id: string;
        status: string;
        first_check_in_at: string;
        last_check_out_at: string | null;
        late_minutes: number;
      }>,
      syncState: syncState ?? null,
      serverTimestamp: nowIso,
    },
  };
}

/**
 * Persists what a board reports about its own queue so the dashboard can show
 * "N pending · last synced …". Never used as the source of truth for an
 * attendance decision.
 */
export async function recordDeviceSyncState(params: {
  db: DbClient;
  accountId: string;
  projectId: string;
  boardInstanceId: string;
  input: z.infer<typeof deviceAttendlyBootstrapAckSchema>;
}): Promise<void> {
  const { db, accountId, projectId, boardInstanceId, input } = params;
  const nowIso = new Date().toISOString();

  await db.from("project_device_sync_state").upsert(
    {
      account_id: accountId,
      project_id: projectId,
      board_instance_id: boardInstanceId,
      last_authorization_sync_at: nowIso,
      last_policy_sync_at: nowIso,
      last_policy_version: input.policyVersion,
      last_policy_fingerprint: input.policyFingerprint ?? null,
      last_event_sync_ok_at: input.pendingEventCount === 0 ? nowIso : undefined,
      authorized_card_count: input.authorizedCardCount,
      pending_event_count: input.pendingEventCount,
      stored_event_count: input.storedEventCount,
      queue_capacity: input.queueCapacity ?? null,
      clock_trusted: input.clockTrusted ?? false,
      firmware_version: input.firmwareVersion ?? null,
      updated_at: nowIso,
    },
    { onConflict: "project_id,board_instance_id" }
  );
}

export type { CustomFetch };
