import type { WorkerBindings } from "../config/env";
import { generateSixDigitPairingCode, sha256Hex } from "./crypto";
import { makeRealtimeEvent, publishRealtimeEvents } from "./realtime";
import type { DbClient, CustomFetch } from "./db";
import type { RealtimeEvent } from "./realtime";

/**
 * Pairing-code issuance for a board that already exists.
 *
 * Three operations are distinct and this module is the only place that knows
 * how each one maps onto `pairing_codes`:
 *
 *   initial      — the board was never paired; a fresh initial-pair code lets
 *                  setup finish without a factory reset and without a new board.
 *   recovery     — an account re-pair: physical confirmation is part of the
 *                  contract, so `requires_physical_confirmation` is true.
 *   wifi_repair  — the board keeps its identity, pairing and MQTT credentials;
 *                  the local page may still carry a code so the Worker can
 *                  authenticate the repair, but nothing is rotated.
 *
 * Every operation targets the *same* `board_instance_id`. Creating a board is
 * the caller's job and belongs to the normal Smart Things controller flow
 * (`POST /api/board-instances`); nothing here ever inserts a board record.
 */

export type PairingCodeOperation = "initial" | "recovery" | "wifi_repair";

export interface IssuedPairingCode {
  pairingCode: string;
  purpose: "initial_pair" | "recovery";
  operation: PairingCodeOperation;
  requiresPhysicalConfirmation: boolean;
  expiresAt: string;
  expiresInSeconds: number;
}

/**
 * Chooses the operation a code should represent from the board record alone.
 *
 * A paired board is only ever recovered or repaired — an "initial" code for it
 * would let an unauthenticated board take over an established record. A board
 * that has never completed pairing always gets an initial-pair code, so an
 * interrupted setup can be resumed instead of factory reset.
 */
export function resolvePairingCodeOperation(
  board: {
    paired_at?: string | null;
    pairing_status?: string | null;
  },
  requested?: PairingCodeOperation
): PairingCodeOperation {
  const isPaired = Boolean(board.paired_at) || board.pairing_status === "paired";
  if (!isPaired) return "initial";
  if (requested === "wifi_repair") return "wifi_repair";
  return "recovery";
}

export async function getPairingCodeTtlSeconds(db: DbClient): Promise<number> {
  const { data } = await db
    .from("platform_settings")
    .select("pairing_code_expiration_seconds")
    .eq("id", 1)
    .maybeSingle();
  const ttl = (data as { pairing_code_expiration_seconds?: number } | null)
    ?.pairing_code_expiration_seconds;
  return typeof ttl === "number" && ttl > 0 ? ttl : 300;
}

/**
 * Retires every unused code for one board, then issues exactly one new code.
 *
 * Retiring first is what makes "one live code per board" true: a user who
 * clicked Generate twice, or a browser that retried, can never leave two codes
 * that both pair the same board.
 */
export async function issueBoardPairingCode(params: {
  db: DbClient;
  accountId: string;
  userId?: string | null;
  boardInstanceId: string;
  board: { paired_at?: string | null; pairing_status?: string | null };
  requestedOperation?: PairingCodeOperation;
  /** Overrides the platform TTL (project boards use a longer 10-minute code). */
  ttlSecondsOverride?: number;
}): Promise<IssuedPairingCode> {
  const { db, accountId, boardInstanceId } = params;
  const operation = resolvePairingCodeOperation(params.board, params.requestedOperation);
  const ttlSeconds =
    params.ttlSecondsOverride ?? (await getPairingCodeTtlSeconds(db));
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  await db
    .from("pairing_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("board_instance_id", boardInstanceId)
    .eq("account_id", accountId)
    .is("used_at", null);

  const pairingCode = generateSixDigitPairingCode();
  await db.from("pairing_codes").insert({
    account_id: accountId,
    board_instance_id: boardInstanceId,
    code_hash: await sha256Hex(pairingCode),
    purpose: operation === "initial" ? "initial_pair" : "recovery",
    requires_physical_confirmation: operation === "recovery",
    expires_at: expiresAt,
    created_by: params.userId ?? null,
  });

  return {
    pairingCode,
    purpose: operation === "initial" ? "initial_pair" : "recovery",
    operation,
    requiresPhysicalConfirmation: operation === "recovery",
    expiresAt,
    expiresInSeconds: ttlSeconds,
  };
}

/**
 * The board a project must pair with.
 *
 * A project has exactly one *primary* board slot (`projects.board_instance_id`)
 * and, while a hardware swap is staged, one pending replacement. Both are
 * created with `board_purpose = 'project'`. Anything else — including an
 * ordinary Smart Things controller the browser may have created by mistake — is
 * rejected here, because pairing an Attendly project onto a smart-home record is
 * the root cause of the duplicate-board defect this module exists to prevent.
 */
export interface ProjectBoardLookup {
  ok: boolean;
  error?: string;
  status?: 400 | 404 | 409;
  board?: {
    id: string;
    account_id: string;
    board_purpose: string;
    pairing_status: string;
    paired_at: string | null;
    name: string;
    board_profile_id: string | null;
    custom_board_profile_id: string | null;
    status: string;
  };
  projectId?: string;
  role?: "primary" | "replacement";
}

export async function findProjectBoardForAccount(
  db: DbClient,
  params: {
    accountId: string;
    projectId?: string | null;
    boardInstanceId: string;
    /** When given, the board must be this project's primary or replacement slot. */
    requireProjectLink?: boolean;
  }
): Promise<ProjectBoardLookup> {
  const { accountId, boardInstanceId } = params;

  const { data } = await db
    .from("board_instances")
    .select(
      "id,account_id,name,board_purpose,pairing_status,paired_at,board_profile_id,custom_board_profile_id,status"
    )
    .eq("id", boardInstanceId)
    .eq("account_id", accountId)
    .is("deleted_at", null)
    .is("permanently_deleted_at", null)
    .maybeSingle();

  if (!data) {
    return { ok: false, status: 404, error: "That board is not in your account." };
  }

  const board = data as NonNullable<ProjectBoardLookup["board"]>;
  if (board.board_purpose !== "project") {
    return {
      ok: false,
      status: 409,
      error:
        "That board is an ordinary Smart Things controller. Attendly boards keep their own dedicated project record; reopen the project to use its board.",
    };
  }

  let projectId = params.projectId ?? null;
  let role: "primary" | "replacement" = "primary";

  if (!projectId || params.requireProjectLink !== false) {
    const { data: linked } = await db
      .from("projects")
      .select("id,board_instance_id,pending_replacement_board_id")
      .eq("account_id", accountId)
      .is("deleted_at", null)
      .or(
        `board_instance_id.eq.${boardInstanceId},pending_replacement_board_id.eq.${boardInstanceId}`
      )
      .limit(1)
      .maybeSingle();

    const linkedProj = linked as
      | {
          id: string;
          board_instance_id: string | null;
          pending_replacement_board_id: string | null;
        }
      | null;

    if (!linkedProj) {
      return {
        ok: false,
        status: 409,
        error:
          "That project board is not linked to any project. Reopen the project and continue setup from there.",
      };
    }
    if (projectId && linkedProj.id !== projectId) {
      return {
        ok: false,
        status: 409,
        error: "That board belongs to a different project.",
      };
    }
    if (!projectId) projectId = linkedProj.id;
    role =
      linkedProj.pending_replacement_board_id === boardInstanceId
        ? "replacement"
        : "primary";
  }

  return { ok: true, board, projectId: projectId ?? undefined, role };
}

/**
 * Publishes "the pairing state of this board changed" to the account and, for a
 * project board, its project — so the setup modal and the project page see the
 * same verified truth without either having to poll their own copy.
 */
export async function publishPairingStateChange(
  env: WorkerBindings | undefined,
  deps: { emqxFetch?: CustomFetch } | undefined,
  accountId: string,
  boardInstanceId: string,
  patch: {
    pairingStatus: string;
    mqttConnected?: boolean;
    verified?: boolean;
    projectId?: string | null;
    error?: string | null;
  }
): Promise<void> {
  const events: RealtimeEvent[] = [
    makeRealtimeEvent(
      "board",
      "updated",
      boardInstanceId,
      {
        pairingStatus: patch.pairingStatus,
        mqttConnected: patch.mqttConnected,
        verified: patch.verified,
        error: patch.error ?? null,
      },
      "confirmed"
    ),
  ];
  if (patch.projectId) {
    events.push(
      makeRealtimeEvent(
        "project",
        "updated",
        patch.projectId,
        {
          boardInstanceId,
          pairingStatus: patch.pairingStatus,
          verified: patch.verified,
        },
        "confirmed"
      )
    );
  }
  if (!env) return;
  await publishRealtimeEvents(env, deps, accountId, events);
}
