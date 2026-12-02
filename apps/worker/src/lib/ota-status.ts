/**
 * The single source of truth for `firmware_update_history.status` on the
 * Worker side.
 *
 * Every route that decides "is this update still running?" imports from here
 * instead of re-listing the statuses inline: the start/supersede path, the
 * stale-job sweeper, the device progress handler and the admin monitoring
 * view all used to carry their own copy of the list, and a status added in
 * one place but not another silently broke the others (a job could be
 * written but never cleaned up, or cleaned up while still running).
 *
 * Stage order for the UI lives in the web app
 * (`OtaProgressPipeline`); this module only defines which statuses exist
 * and whether they are active or terminal.
 */

/** Statuses that mean "the update is still in progress". */
export const ACTIVE_OTA_STATUSES = [
  "pending",
  "sending",
  "downloading",
  "flashing",
  "verifying",
  "rebooting",
] as const;

/** Statuses that end an update job; no further progress may overwrite them. */
export const TERMINAL_OTA_STATUSES = new Set<string>([
  "succeeded",
  "rolled_back",
  "failed",
  "cancelled",
]);

export type ActiveOtaStatus = (typeof ACTIVE_OTA_STATUSES)[number];

export function isActiveOtaStatus(status: string): boolean {
  return (ACTIVE_OTA_STATUSES as readonly string[]).includes(status);
}

export function isTerminalOtaStatus(status: string): boolean {
  return TERMINAL_OTA_STATUSES.has(status);
}
