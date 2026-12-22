import type { DbClient } from "./db";

/**
 * Authentication attempt throttling.
 *
 * Every counter lives in `login_attempts` and is updated by the row-locked
 * plpgsql functions added in migration 0021, so concurrent requests
 * serialize instead of reading the same `attempt_count` and under-counting.
 * Two independent rows are maintained per call:
 *
 *   * a per-identifier row (the account email) — brute force against one
 *     account, and
 *   * a per-IP row — spraying many accounts from one source.
 *
 * Locks always expire (`lockSeconds`) and an expired lock starts a fresh
 * window, so an attacker can never hold a permanent lock over an account.
 * Customer login (`user_login`) and administrator login (`admin_login`) are
 * separate scopes and never share a budget.
 */
export type AuthAttemptScope =
  | "user_login"
  | "admin_login"
  | "register"
  | "bootstrap"
  | "otp_verify"
  | "email_verify_request"
  | "email_verify"
  | "device_pairing";

interface AttemptLimits {
  /** Attempts allowed per identifier (0 = no per-identifier counter). */
  identifier: number;
  /** Attempts allowed per source IP. */
  ip: number;
  windowSeconds: number;
  lockSeconds: number;
}

const LIMITS: Record<AuthAttemptScope, AttemptLimits> = {
  user_login: { identifier: 5, ip: 20, windowSeconds: 900, lockSeconds: 900 },
  admin_login: { identifier: 5, ip: 20, windowSeconds: 900, lockSeconds: 900 },
  // Sign-up and bootstrap hash a password on every call, so their budgets are
  // deliberately small and IP-scoped only.
  register: { identifier: 0, ip: 10, windowSeconds: 900, lockSeconds: 900 },
  bootstrap: { identifier: 0, ip: 5, windowSeconds: 900, lockSeconds: 900 },
  otp_verify: { identifier: 0, ip: 20, windowSeconds: 900, lockSeconds: 900 },
  // Email-verification challenges: issuing one is a Brevo API call, so the
  // request budget is half of verify's; per-account cooldowns and hourly caps
  // live on the challenge rows themselves.
  email_verify_request: { identifier: 0, ip: 10, windowSeconds: 900, lockSeconds: 900 },
  email_verify: { identifier: 0, ip: 20, windowSeconds: 900, lockSeconds: 900 },
  // Boards claiming pairing codes: ten invalid claims per IP, matching the
  // previous per-IP counter in handlePairOrRecover.
  device_pairing: { identifier: 0, ip: 10, windowSeconds: 900, lockSeconds: 900 },
};

export function extractClientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "0.0.0.0"
  );
}

/** Unwraps `{ result: … }` rows returned by `RETURNS TABLE(result jsonb)` RPCs. */
function unwrapResult(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) {
    const row = data[0];
    if (row && typeof row === "object") {
      const record = row as Record<string, unknown>;
      const inner = ("result" in record ? record.result : record) as unknown;
      return inner && typeof inner === "object"
        ? (inner as Record<string, unknown>)
        : null;
    }
    return null;
  }
  if (data && typeof data === "object") {
    return data as Record<string, unknown>;
  }
  return null;
}

/**
 * Reads both counters without touching them. Fails open on a database error:
 * a rate limiter that locks everyone out during a blip is worse than one
 * that briefly lets traffic through.
 */
export async function checkAuthAttemptAllowed(
  db: DbClient,
  scope: AuthAttemptScope,
  identifier: string,
  ipAddress: string
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  try {
    const { data, error } = await db.rpc("check_auth_attempt_allowed", {
      p_scope: scope,
      p_identifier: identifier,
      p_ip: ipAddress,
    });
    if (error) return { allowed: true };
    const result = unwrapResult(data);
    if (!result) return { allowed: true };
    const allowed = result.allowed !== false;
    const retry =
      typeof result.retry_after_seconds === "number"
        ? (result.retry_after_seconds as number)
        : undefined;
    return allowed
      ? { allowed: true }
      : { allowed: false, retryAfterSeconds: retry };
  } catch {
    return { allowed: true };
  }
}

/** Atomically records one failed/attempted authentication and returns the new state. */
export async function recordAuthAttempt(
  db: DbClient,
  scope: AuthAttemptScope,
  identifier: string,
  ipAddress: string
): Promise<{ locked: boolean; retryAfterSeconds?: number }> {
  const limits = LIMITS[scope];
  try {
    const { data, error } = await db.rpc("record_auth_attempt", {
      p_scope: scope,
      p_identifier: identifier,
      p_ip: ipAddress,
      p_max_identifier: limits.identifier,
      p_max_ip: limits.ip,
      p_window_seconds: limits.windowSeconds,
      p_lock_seconds: limits.lockSeconds,
    });
    if (error) return { locked: false };
    const result = unwrapResult(data);
    if (!result) return { locked: false };
    const retry =
      typeof result.retry_after_seconds === "number"
        ? (result.retry_after_seconds as number)
        : undefined;
    return result.locked === true
      ? { locked: true, retryAfterSeconds: retry }
      : { locked: false };
  } catch {
    return { locked: false };
  }
}

/** Clears both counters after a successful authentication. */
export async function resetAuthAttempts(
  db: DbClient,
  scope: AuthAttemptScope,
  identifier: string,
  ipAddress: string
): Promise<void> {
  try {
    await db.rpc("reset_auth_attempts", {
      p_scope: scope,
      p_identifier: identifier,
      p_ip: ipAddress,
    });
  } catch {
    // A stale counter only makes the next login slightly stricter.
  }
}

/** Deletes expired windows/locks so `login_attempts` cannot grow without bound. */
export async function cleanupAuthAttempts(
  db: DbClient,
  maxAgeSeconds = 86_400
): Promise<number> {
  try {
    const { data, error } = await db.rpc("cleanup_auth_attempts", {
      p_max_age_seconds: maxAgeSeconds,
    });
    if (error) return 0;
    const result = unwrapResult(data);
    return typeof result?.deleted === "number" ? (result.deleted as number) : 0;
  } catch {
    return 0;
  }
}
