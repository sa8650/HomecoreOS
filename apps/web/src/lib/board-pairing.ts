import { apiFetch, ApiError } from "@/lib/api";
import type { ControllerItem } from "@/features/types";

/**
 * Board pairing for the browser.
 *
 * Every flow (Setup with BLE, Setup with Wi-Fi, Repair / Recover, and the
 * Attendly project setup) funnels through this module so there is exactly one
 * answer to "which board record does this code belong to?" — and so a project
 * with a dedicated board can never quietly acquire a second, ordinary Smart
 * Things controller.
 */

export const PROJECT_PURPOSE_BLOCKED =
  "This looks like an ordinary Smart Things controller record, not the board this Attendly project owns. Reopen the project and continue setup from there.";

export interface PairingCodeResult {
  pairingCode: string;
  boardInstanceId: string;
  operation: "initial" | "recovery" | "wifi_repair";
  purpose: "initial_pair" | "recovery";
  requiresPhysicalConfirmation: boolean;
  expiresAt: string;
}

export interface PairingContext {
  projectId?: string;
  boardInstanceId?: string;
}

export interface IssuePairingCodeOptions extends PairingContext {
  operation?: "initial" | "recovery" | "wifi_repair";
}

export class PairingCodeError extends Error {
  readonly reason?: string;
  readonly status: number;

  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.name = "PairingCodeError";
    this.status = status;
    this.reason = reason;
  }
}

function toPairingCodeError(err: unknown): PairingCodeError {
  if (err instanceof ApiError) {
    const details = err.details as { reason?: unknown } | undefined;
    const reason = typeof details?.reason === "string" ? details.reason : undefined;
    return new PairingCodeError(err.message, err.status, reason);
  }
  return new PairingCodeError(
    err instanceof Error ? err.message : "Could not generate a pairing code.",
    0
  );
}

/**
 * Issues a code for an existing board — the project's permanent board whenever
 * the caller is inside a project.
 */
export async function issuePairingCodeForBoard(
  boardInstanceId: string,
  options: IssuePairingCodeOptions = {}
): Promise<PairingCodeResult> {
  const body: Record<string, unknown> = {};
  if (options.projectId) body.projectId = options.projectId;
  if (options.operation) body.operation = options.operation;
  try {
    const res = await apiFetch<{
      pairingCode: string;
      operation?: PairingCodeResult["operation"];
      purpose?: PairingCodeResult["purpose"];
      requiresPhysicalConfirmation?: boolean;
      expiresAt?: string;
      boardInstanceId?: string;
    }>(`/api/board-instances/${boardInstanceId}/regenerate-pairing-code`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return {
      pairingCode: res.pairingCode,
      boardInstanceId: res.boardInstanceId ?? boardInstanceId,
      operation: res.operation ?? "initial",
      purpose: res.purpose ?? "initial_pair",
      requiresPhysicalConfirmation: res.requiresPhysicalConfirmation ?? false,
      expiresAt: res.expiresAt ?? "",
    };
  } catch (err) {
    throw toPairingCodeError(err);
  }
}

/**
 * Issues a code for a project.
 *
 * With a board ID this is the normal case and nothing is created. Without one
 * the project endpoint resolves the project's own board — a project that has
 * already chosen a board always reuses it, and one that has not yet allocates
 * its single dedicated `board_purpose = "project"` record. No path here can
 * create an ordinary Smart Things controller.
 */
export async function issueProjectPairingCode(
  projectId: string,
  options: IssuePairingCodeOptions = {}
): Promise<PairingCodeResult> {
  if (options.boardInstanceId) {
    return issuePairingCodeForBoard(options.boardInstanceId, {
      ...options,
      projectId,
    });
  }

  try {
    const res = await apiFetch<{
      code?: string;
      pairingCode?: string;
      boardInstanceId: string;
      operation?: PairingCodeResult["operation"];
      purpose?: PairingCodeResult["purpose"];
      requiresPhysicalConfirmation?: boolean;
      expiresAt?: string;
    }>(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      body: JSON.stringify({
        ...(options.operation ? { operation: options.operation } : {}),
      }),
    });
    const pairingCode = res.code ?? res.pairingCode;
    if (!pairingCode) {
      throw new PairingCodeError("The server did not return a pairing code.", 200);
    }
    return {
      pairingCode,
      boardInstanceId: res.boardInstanceId,
      operation: res.operation ?? "initial",
      purpose: res.purpose ?? "initial_pair",
      requiresPhysicalConfirmation: res.requiresPhysicalConfirmation ?? false,
      expiresAt: res.expiresAt ?? "",
    };
  } catch (err) {
    throw toPairingCodeError(err);
  }
}

/** The single entry point every setup, repair and recovery flow should call. */
export async function issuePairingCode(
  options: IssuePairingCodeOptions = {}
): Promise<PairingCodeResult> {
  if (options.projectId) {
    return issueProjectPairingCode(options.projectId, options);
  }
  if (options.boardInstanceId) {
    return issuePairingCodeForBoard(options.boardInstanceId, options);
  }
  throw new PairingCodeError(
    "Choose the board you are setting up before generating a pairing code.",
    400
  );
}

/**
 * Polls the exact board record until it is genuinely connected.
 *
 * "Connected" means all three facts hold: `pairing_status = "paired"`, MQTT
 * authenticated, and the Worker has received a heartbeat from it. Wi-Fi being up
 * or a BLE command being accepted is never treated as success.
 */
export async function waitForBoardVerified(params: {
  boardInstanceId: string;
  timeoutMs?: number;
  intervalMs?: number;
  signal?: { cancelled: boolean };
  onProgress?: (state: {
    pairingStatus: string | null;
    mqttConnected: boolean;
    verified: boolean;
    lastHeartbeatAt: string | null;
  }) => void;
}): Promise<{
  verified: boolean;
  controller: ControllerItem | null;
  lastError: string | null;
}> {
  const deadline = Date.now() + (params.timeoutMs ?? 90_000);
  const interval = params.intervalMs ?? 2000;
  let lastController: ControllerItem | null = null;
  let lastError: string | null = null;

  while (Date.now() < deadline) {
    if (params.signal?.cancelled) {
      return { verified: false, controller: lastController, lastError: "Verification canceled." };
    }
    try {
      const res = await apiFetch<{ controller: ControllerItem | null; verified?: boolean }>(
        "/api/board-instances/pairing-status",
        { method: "POST", body: JSON.stringify({ boardInstanceId: params.boardInstanceId }) }
      );
      lastController = res.controller ?? null;
      const pairingStatus = lastController?.pairing_status ?? null;
      const mqttConnected = Boolean(lastController?.mqtt_connected);
      const lastHeartbeatAt = lastController?.last_heartbeat_at ?? null;
      const verified =
        res.verified === true ||
        (pairingStatus === "paired" && mqttConnected && Boolean(lastHeartbeatAt));
      params.onProgress?.({
        pairingStatus,
        mqttConnected,
        verified,
        lastHeartbeatAt,
      });
      if (verified) {
        return { verified: true, controller: lastController, lastError: null };
      }
      lastError = lastController?.last_error ?? null;
    } catch {
      // Transient Worker/network failure: keep polling until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  return {
    verified: false,
    controller: lastController,
    lastError:
      lastError ??
      (lastController?.pairing_status === "paired"
        ? "The board paired, but MQTT or backend communication was not confirmed."
        : "The board did not finish pairing in time."),
  };
}

/** Human sentence for a failed pairing attempt, keyed off the Worker's reason. */
export function describePairingFailure(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case "code_expired":
      return "That pairing code expired. Generate a new one and retry.";
    case "code_already_used":
      return "That pairing code was already used. Generate a new one and retry.";
    case "code_attempts_exhausted":
      return "That pairing code was tried too many times. Generate a new one and retry.";
    case "incompatible_firmware":
      return "The board is running the wrong firmware for this record. Flash the matching image, then retry — the code was not used.";
    case "identity_conflict":
      return "This board is already paired to another controller record. Remove the duplicate in HomecoreOS, then retry — the code was not used.";
    case "broker_not_configured":
      return "The MQTT broker is not configured on this server yet, so the board cannot connect. The code was not used.";
    case "broker_provision_failed":
      return "The broker rejected the board's new credentials. Generate a fresh code once the broker is reachable.";
    case "physical_confirmation_required":
      return "Recovery needs physical confirmation on the board (BOOT button or the local page). The code was not used.";
    case "rate_limited":
      return "Too many pairing attempts from this network. Wait a few minutes, then retry.";
    case "target_unavailable":
      return "The board record this code belonged to is no longer available. Reopen the project and generate a new code.";
    default:
      return fallback;
  }
}
