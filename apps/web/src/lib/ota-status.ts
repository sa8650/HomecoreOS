/**
 * Shared OTA job vocabulary for the web app.
 *
 * Mirrors the Worker's `apps/worker/src/lib/ota-status.ts` and the status
 * strings the firmware reports over MQTT/HTTPS progress posts, so the
 * generic Firmware page, the Attendly Settings → Firmware & Updates panel
 * and the stage pipeline all interpret one job the same way:
 *
 *   pending    → row created, command not yet published      (Preparing)
 *   sending    → command published, awaiting device ack      (Sending)
 *   downloading→ image streaming to the board                (Downloading)
 *   verifying  → image fully served / boot-time re-check     (Verifying)
 *   flashing   → image installed, awaiting reboot            (Installing)
 *   rebooting  → board restarting                            (Rebooting)
 *   succeeded  → board reconnected running target version    (Completed)
 *
 * Terminal: succeeded | rolled_back | failed | cancelled.
 */

import type { FirmwareUpdateHistoryItem } from "@/features/types";

export type OtaStatus = FirmwareUpdateHistoryItem["status"];

/** Statuses that mean "this job is still running". */
export const ACTIVE_OTA_STATUSES: ReadonlySet<string> = new Set<OtaStatus>([
  "pending",
  "sending",
  "downloading",
  "flashing",
  "verifying",
  "rebooting",
]);

/** Statuses that end a job; nothing may overwrite them afterwards. */
export const TERMINAL_OTA_STATUSES: ReadonlySet<string> = new Set<OtaStatus>([
  "succeeded",
  "rolled_back",
  "failed",
  "cancelled",
]);

export interface OtaStage {
  key: string;
  label: string;
  statuses: readonly OtaStatus[];
}

/** The seven operator-facing stages, in the order an update happens. */
export const OTA_STAGES: readonly OtaStage[] = [
  { key: "preparing", label: "Preparing", statuses: ["pending"] },
  { key: "sending", label: "Sending", statuses: ["sending"] },
  { key: "downloading", label: "Downloading", statuses: ["downloading"] },
  { key: "verifying", label: "Verifying", statuses: ["verifying"] },
  { key: "installing", label: "Installing", statuses: ["flashing"] },
  { key: "rebooting", label: "Rebooting", statuses: ["rebooting"] },
  { key: "completed", label: "Completed", statuses: ["succeeded"] },
];

/**
 * Stages whose percentage is a fixed marker rather than a measured value:
 * the bar runs indeterminate instead of pretending precision it does not
 * have (pending/sending have no bytes moving yet, verifying/flashing are
 * short checkpoints, rebooting is out of the Worker's hands).
 */
const INDETERMINATE_STATUSES: ReadonlySet<OtaStatus> = new Set<OtaStatus>([
  "pending",
  "sending",
  "verifying",
  "flashing",
  "rebooting",
]);

export function isIndeterminateOtaStatus(status: OtaStatus): boolean {
  return INDETERMINATE_STATUSES.has(status);
}

/**
 * Index of the stage to highlight for a job.
 *
 * `verifying` appears twice in a real update: at 90 while the downloaded
 * image is being checked (the Verifying stage) and again at 95/96 when the
 * rebooted board is holding for its final version confirmation. The second
 * hold belongs to the Rebooting stage — mapping it back to Verifying would
 * yank the stepper backwards after Rebooting had already lit up.
 */
export function otaStageIndex(update: {
  status: OtaStatus;
  progress_percent: number;
}): number {
  if (update.status === "verifying" && update.progress_percent >= 95) {
    const rebooting = OTA_STAGES.findIndex((s) => s.key === "rebooting");
    if (rebooting >= 0) return rebooting;
  }
  const idx = OTA_STAGES.findIndex((s) => s.statuses.includes(update.status));
  return idx >= 0 ? idx : 0;
}

export function isOtaErrorStatus(status: OtaStatus): boolean {
  return status === "failed" || status === "rolled_back";
}

export function isActiveOta(update: {
  status: OtaStatus;
  update_type?: string;
}): boolean {
  return ACTIVE_OTA_STATUSES.has(update.status);
}

/** One line of operator-facing text per job status. */
export function friendlyOtaStatusMessage(
  status: OtaStatus,
  progressPercent = 0
): string {
  switch (status) {
    case "pending":
      return "Preparing the update…";
    case "sending":
      return "Sending the update to the reader…";
    case "downloading":
      return `Downloading firmware… ${progressPercent}%`;
    case "verifying":
      return progressPercent >= 95
        ? "Confirming the new firmware after restart…"
        : "Verifying the downloaded image…";
    case "flashing":
      return "Installing the new firmware…";
    case "rebooting":
      return "Restarting the reader…";
    case "succeeded":
      return "The reader is running the target firmware.";
    case "rolled_back":
      return "The update could not be completed. Your previous firmware is still available.";
    case "failed":
      return "The update could not be completed. Your previous firmware is still available.";
    case "cancelled":
      return "Update cancelled.";
    default:
      return String(status).replace(/_/g, " ");
  }
}
