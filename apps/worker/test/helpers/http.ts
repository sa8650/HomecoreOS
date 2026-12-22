/**
 * Shared HTTP assertions for Worker route tests.
 *
 * Twenty-odd suites need the same two things from a `Response`: pull a session
 * cookie out of `set-cookie`, and parse a JSON body. Keeping one copy here means
 * a failure message ("Missing cookie X in <header>") and JSON typing stay
 * identical everywhere instead of drifting across 24 local copies.
 */

import { createHash, randomBytes } from "node:crypto";

type PgLike = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

/**
 * Marks a customer identity's email verified straight in the database.
 * Fixture for suites that are not exercising the OTP flow — registration
 * now withholds the session until the emailed code is confirmed, so every
 * unrelated suite starts its users on the far side of that gate.
 */
export async function markEmailVerified(pg: PgLike, email: string): Promise<void> {
  await pg.query(
    `UPDATE public.users
        SET email_verified_at = now(), updated_at = now()
      WHERE lower(email) = lower($1) AND user_kind = 'customer'`,
    [email]
  );
}

/**
 * Session cookie for a just-registered customer, derived from the register
 * response: verifies the address (the register route no longer sets a
 * cookie) and inserts a `user_console` session exactly the way the login
 * route would, so protected-route middleware sees a normal session.
 */
export async function sessionAfterRegister(
  regRes: Response,
  pg: PgLike
): Promise<string> {
  const body = (await regRes.clone().json()) as { email?: string };
  if (!body.email) {
    throw new Error(`register response has no email: ${JSON.stringify(body)}`);
  }
  await markEmailVerified(pg, body.email);

  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const inserted = (await pg.query(
    `INSERT INTO public.sessions (user_id, active_account_id, session_scope, token_hash, ip_address, expires_at)
     SELECT u.id, a.id, 'user_console', $1, 'test-fixture', now() + interval '7 days'
       FROM public.users u
       JOIN public.staff s ON s.user_id = u.id AND s.status = 'active'
       JOIN public.accounts a ON a.id = s.account_id AND a.deleted_at IS NULL
      WHERE lower(u.email) = lower($2)
        AND u.user_kind = 'customer' AND u.deleted_at IS NULL
      ORDER BY s.created_at ASC
      LIMIT 1
      RETURNING id`,
    [tokenHash, body.email]
  )) as { rows: unknown[] };
  if (!inserted.rows || inserted.rows.length !== 1) {
    throw new Error(`no session could be minted for ${body.email}`);
  }
  return `hc_user_session=${token}`;
}

/**
 * Account + owner identity for a just-registered customer, read back from
 * the database: the register response no longer carries session payloads
 * (verification comes first), so suites that need the new account's ids
 * resolve them here instead of from the response body.
 */
export async function registeredAccount(
  pg: PgLike,
  email: string
): Promise<{ accountId: string; userId: string }> {
  const rows = (await pg.query(
    `SELECT a.id AS account_id, u.id AS user_id
       FROM public.users u
       JOIN public.staff s ON s.user_id = u.id AND s.role = 'owner'
       JOIN public.accounts a ON a.id = s.account_id
      WHERE lower(u.email) = lower($1)
        AND u.user_kind = 'customer' AND u.deleted_at IS NULL
      ORDER BY s.created_at ASC
      LIMIT 1`,
    [email]
  )) as { rows: Array<{ account_id: string; user_id: string }> };
  const row = rows.rows?.[0];
  if (!row) throw new Error(`no account found for ${email}`);
  return { accountId: row.account_id, userId: row.user_id };
}

/** Returns `${name}=${value}` for the named cookie, or throws with the header. */
export function extractCookie(res: Response, cookieName: string): string {
  const header = res.headers.get("set-cookie") ?? "";
  const match = header.match(new RegExp(`${cookieName}=([^;]+)`));
  if (!match) throw new Error(`Missing cookie ${cookieName} in ${header}`);
  return `${cookieName}=${match[1]}`;
}

/** Parses a JSON response body, failing with the status when it is not JSON. */
export async function readJson<T = unknown>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON (HTTP ${res.status}) but received: ${text.slice(0, 200)}`);
  }
}
