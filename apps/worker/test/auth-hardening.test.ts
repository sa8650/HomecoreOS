import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkerApp } from "../src/index";
import type { WorkerBindings } from "../src/config/env";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Phase 1 security hardening:
 *  - request ids + generic API errors (no raw database messages)
 *  - atomic OTP attempt counting and single-use codes under concurrency
 *  - per-IP OTP verification throttle
 *  - per-account and per-IP login limits with self-expiring locks,
 *    separated customer vs administrator scopes, expired-window recovery
 *  - registration and bootstrap throttles that fire before Argon2
 *  - login_attempts cleanup
 */

// Count real Argon2 hashes so tests can prove throttles fire *before* the
// expensive work instead of after it. A marker password makes verifyPassword
// throw a raw internal error so the generic-error path can be exercised.
const { hashSpy } = vi.hoisted(() => ({ hashSpy: vi.fn() }));
const BOOM_PASSWORD = "boom-internal-error";
vi.mock("../src/lib/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/crypto")>();
  return {
    ...actual,
    hashPassword: (password: string) => {
      hashSpy(password);
      return actual.hashPassword(password);
    },
    verifyPassword: (hash: string, password: string) => {
      if (password === BOOM_PASSWORD) {
        return Promise.reject(
          new Error('argon2: malformed hash in "secret_internal_table"')
        );
      }
      return actual.verifyPassword(hash, password);
    },
  };
});

const PASSWORD = "HardenedPassw0rd!";

function createMockMail() {
  const sent: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({ messageId: `<${sent.length}@brevo>` }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, fetch: fetchImpl };
}

describe("Authentication hardening", () => {
  let dbHarness: PgliteHarness;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;
  let mail: ReturnType<typeof createMockMail>;

  beforeAll(async () => {
    dbHarness = await createPglitePostgrest();
    mail = createMockMail();
    env = {
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key-secret",
      EMQX_API_BASE: "https://mock.emqx.cloud:8443/api/v5",
      EMQX_APP_ID: "app-id",
      EMQX_APP_SECRET: "app-secret",
      EMQX_BROKER_HOST: "mock.emqx.cloud",
      EMQX_TLS_PORT: "8883",
      BREVO_API_KEY: "xkeysib-test-brevo-key",
      FIRMWARE_BUCKET: createMockR2Bucket(),
    };
    app = createWorkerApp({
      dbFetch: dbHarness.fetch,
      emqxFetch: createMockEmqxFetch().fetch,
      mailFetch: mail.fetch,
    });
    await dbHarness.pg.query(
      `UPDATE public.platform_settings SET brevo_from_email = $1, brevo_from_name = $2, brevo_reply_to = $3 WHERE id = 1`,
      ["no-reply@homecoreos.test", "HomecoreOS Test", "support@homecoreos.test"]
    );
  });

  afterAll(async () => {
    await dbHarness.close();
  });

  function req(path: string, init?: RequestInit) {
    return app.fetch(new Request(`https://homecore.local${path}`, init), env);
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return req(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  async function register(email: string, ip: string, fullName = "Hardening Owner") {
    const res = post(
      "/api/auth/register",
      { email, password: PASSWORD, fullName },
      { "cf-connecting-ip": ip }
    );
    return res;
  }

  function lastMailCode(): string {
    const body = mail.sent[mail.sent.length - 1]!;
    const match = String(body.textContent ?? "").match(/\b(\d{6})\b/);
    if (!match) throw new Error("No six-digit code in the recovery email");
    return match[1]!;
  }

  it("echoes request ids and never leaks internal error details", async () => {
    // A well-formed incoming id is echoed on the response.
    const traced = await req("/api/auth/me", {
      headers: { "x-request-id": "trace-abc-1" },
    });
    expect(traced.status).toBe(401);
    expect(traced.headers.get("x-request-id")).toBe("trace-abc-1");

    // Without one, a fresh id is generated.
    const generated = await req("/api/auth/me");
    expect(generated.headers.get("x-request-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    // An internal failure that escapes a route surfaces as a generic body
    // plus the correlation id — never the raw exception text.
    await dbHarness.pg.query(
      `INSERT INTO public.users (email, user_kind, password_hash, full_name, status)
       VALUES ('boom.user@homecoreos.local', 'customer', 'not-a-real-hash', 'Boom User', 'active')`
    );
    const boomApp = createWorkerApp({
      dbFetch: dbHarness.fetch,
      emqxFetch: createMockEmqxFetch().fetch,
    });
    const boom = await boomApp.fetch(
      new Request("https://homecore.local/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-request-id": "req-boom-7" },
        body: JSON.stringify({ email: "boom.user@homecoreos.local", password: BOOM_PASSWORD }),
      }),
      env
    );
    expect(boom.status).toBe(500);
    expect(boom.headers.get("x-request-id")).toBe("req-boom-7");
    const text = await boom.text();
    expect(text).not.toContain("secret_internal_table");
    expect(text).not.toContain("relation");
    const body = JSON.parse(text) as { error: string; code: string; requestId: string };
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.error).toBe("An unexpected error occurred. Please try again.");
    expect(body.requestId).toBe("req-boom-7");
  });

  it("caps concurrent password-reset guesses at five and keeps codes single-use", async () => {
    const ip = "198.51.100.10";
    const email = "otp.concurrent@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    expect(
      (await post("/api/auth/password-reset/request", { email }, { "cf-connecting-ip": ip }))
        .status
    ).toBe(200);
    const code = lastMailCode();

    // Eight wrong guesses in parallel: the atomic counter must admit exactly
    // five of them and no reset token may ever be minted.
    const wrong = code === "000000" ? "111111" : "000000";
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        post("/api/auth/password-reset/verify", { email, otp: wrong }, { "cf-connecting-ip": ip })
      )
    );
    const bodies = await Promise.all(results.map((r) => r.json()));
    expect(bodies.every((b) => (b as { resetToken?: string }).resetToken === undefined)).toBe(true);

    const { rows } = await dbHarness.pg.query<{ attempts: number }>(
      "SELECT attempts FROM public.password_reset_otps WHERE email = $1 AND consumed_at IS NULL",
      [email]
    );
    expect(rows[0]!.attempts).toBe(5);

    // The correct code can no longer be used once the cap is spent.
    const correct = await post(
      "/api/auth/password-reset/verify",
      { email, otp: code },
      { "cf-connecting-ip": ip }
    );
    expect(correct.status).toBe(429);
    expect(((await correct.json()) as { code?: string }).code).toBe("OTP_ATTEMPTS_EXCEEDED");

    // Single-use: two concurrent verifications of a fresh correct code
    // produce exactly one reset token.
    const email2 = "otp.singleuse@homecoreos.local";
    expect((await register(email2, ip)).status).toBe(201);
    expect(
      (await post("/api/auth/password-reset/request", { email: email2 }, { "cf-connecting-ip": ip }))
        .status
    ).toBe(200);
    const code2 = lastMailCode();
    const [a, b] = await Promise.all([
      post("/api/auth/password-reset/verify", { email: email2, otp: code2 }, { "cf-connecting-ip": ip }),
      post("/api/auth/password-reset/verify", { email: email2, otp: code2 }, { "cf-connecting-ip": ip }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 400]);

    // Replaying the consumed code is refused.
    const replay = await post(
      "/api/auth/password-reset/verify",
      { email: email2, otp: code2 },
      { "cf-connecting-ip": ip }
    );
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { code?: string }).code).toBe("OTP_INVALID");
  });

  it("throttles password-reset verification per source IP", async () => {
    const ip = "198.51.100.20";
    const email = "otp.throttle@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    expect(
      (await post("/api/auth/password-reset/request", { email }, { "cf-connecting-ip": ip }))
        .status
    ).toBe(200);

    // Twenty verify attempts from this IP: the per-code cap answers with
    // OTP_ATTEMPTS_EXCEEDED along the way, and the per-IP budget trips on
    // the twentieth call with OTP_RATE_LIMITED.
    const codes: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await post(
        "/api/auth/password-reset/verify",
        { email, otp: "000000" },
        { "cf-connecting-ip": ip }
      );
      const body = (await res.json()) as { code?: string };
      codes.push(body.code ?? "");
      if (body.code === "OTP_RATE_LIMITED") break;
    }
    expect(codes[codes.length - 1]).toBe("OTP_RATE_LIMITED");
    expect(codes.length).toBe(20);

    // A different source IP with a fresh code is unaffected.
    const ip2 = "198.51.100.21";
    const email2 = "otp.otherip@homecoreos.local";
    expect((await register(email2, ip2)).status).toBe(201);
    expect(
      (await post("/api/auth/password-reset/request", { email: email2 }, { "cf-connecting-ip": ip2 }))
        .status
    ).toBe(200);
    const other = await post(
      "/api/auth/password-reset/verify",
      { email: email2, otp: "000000" },
      { "cf-connecting-ip": ip2 }
    );
    expect(other.status).toBe(400);
    expect(((await other.json()) as { code?: string }).code).toBe("OTP_MISMATCH");
  });

  it("checks bootstrap status before hashing and stops re-hashing once created", async () => {
    const before = hashSpy.mock.calls.length;
    const boot = await post("/api/admin/auth/bootstrap", {
      email: "root@homecoreos.local",
      fullName: "Platform Root",
      password: "SuperSecretPassword!99",
    });
    expect(boot.status).toBe(201);
    expect(hashSpy.mock.calls.length).toBe(before + 1);

    // Ten more bootstrap requests: all answer 409 from the status check.
    // If any of them had reached Argon2 — or had its attempt recorded —
    // the response would be a 429 or the hash counter would move.
    for (let i = 0; i < 10; i += 1) {
      const again = await post("/api/admin/auth/bootstrap", {
        email: `attacker${i}@homecoreos.local`,
        fullName: "Attacker",
        password: "SuperSecretPassword!99",
      });
      expect(again.status).toBe(409);
    }
    expect(hashSpy.mock.calls.length).toBe(before + 1);
  });

  it("locks customer login per account, keeps admin login separate, and recovers after the window expires", async () => {
    const ip = "198.51.100.30";
    const email = "lock.user@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);

    for (let i = 0; i < 5; i += 1) {
      await post("/api/auth/login", { email, password: "wrong-password" }, { "cf-connecting-ip": ip });
    }

    // Locked for this account from every IP (per-account counter)...
    const lockedSameIp = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(lockedSameIp.status).toBe(429);
    const lockedOtherIp = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": "198.51.100.32" }
    );
    expect(lockedOtherIp.status).toBe(429);

    // ...while the administrator scope on the very same IP is untouched.
    const adminLogin = await post(
      "/api/admin/auth/login",
      { email: "root@homecoreos.local", password: "SuperSecretPassword!99" },
      { "cf-connecting-ip": ip }
    );
    expect(adminLogin.status).toBe(200);

    // Age the customer counters past the window: the lock self-expires and a
    // correct password works again (no permanent lockout).
    await dbHarness.pg.query(
      `UPDATE public.login_attempts
          SET first_attempt_at = now() - interval '2 hours',
              locked_until = NULL,
              updated_at = now() - interval '2 hours'
        WHERE identifier LIKE 'user_login:%'`
    );
    const recovered = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(recovered.status).toBe(200);

    // Admin lockouts never bleed into the customer scope either.
    for (let i = 0; i < 5; i += 1) {
      await post(
        "/api/admin/auth/login",
        { email: "root@homecoreos.local", password: "wrong-password" },
        { "cf-connecting-ip": "198.51.100.31" }
      );
    }
    const adminLocked = await post(
      "/api/admin/auth/login",
      { email: "root@homecoreos.local", password: "SuperSecretPassword!99" },
      { "cf-connecting-ip": "198.51.100.31" }
    );
    expect(adminLocked.status).toBe(429);
    const customerUnaffected = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": "198.51.100.33" }
    );
    expect(customerUnaffected.status).toBe(200);
  });

  it("rate-limits registration before any password is hashed", async () => {
    const ip = "198.51.100.40";
    const before = hashSpy.mock.calls.length;
    let successes = 0;
    let limited = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await register(`flood${i}@homecoreos.local`, ip, `Flood ${i}`);
      if (res.status === 201) successes += 1;
      else {
        expect(res.status).toBe(429);
        expect(((await res.json()) as { code?: string }).code).toBe("REGISTER_RATE_LIMITED");
        limited += 1;
      }
    }
    // The per-IP budget is 10 recorded attempts; the call that fills it is
    // rejected, so at most nine sign-ups succeed and every rejected call
    // was refused before Argon2 ran.
    expect(successes).toBe(9);
    expect(limited).toBe(3);
    expect(hashSpy.mock.calls.length - before).toBe(successes);

    // A different IP still gets through while the first one is locked.
    const otherIp = await register("flood.other@homecoreos.local", "198.51.100.41");
    expect(otherIp.status).toBe(201);

    // The lock does not last forever: after the window the same IP works.
    await dbHarness.pg.query(
      `UPDATE public.login_attempts
          SET first_attempt_at = now() - interval '2 hours',
              locked_until = NULL,
              updated_at = now() - interval '2 hours'
        WHERE identifier = 'register:ip:198.51.100.40'`
    );
    const afterWindow = await register("flood.again@homecoreos.local", ip);
    expect(afterWindow.status).toBe(201);
  });

  it("prunes expired attempt rows with cleanup_auth_attempts", async () => {
    await dbHarness.pg.query(
      `INSERT INTO public.login_attempts (identifier, ip_address, attempt_count, first_attempt_at, locked_until, updated_at)
       VALUES
         ('stale:row', '1.1.1.1', 2, now() - interval '3 days', NULL, now() - interval '3 days'),
         ('fresh:row', '2.2.2.2', 1, now(), NULL, now()),
         ('locked:row', '3.3.3.3', 5, now() - interval '3 days', now() + interval '10 minutes', now() - interval '3 days')`
    );

    const { rows } = await dbHarness.pg.query<{ result: { deleted: number } }>(
      "SELECT * FROM public.cleanup_auth_attempts(86400)"
    );
    expect(rows[0]!.result.deleted).toBeGreaterThanOrEqual(1);

    const remaining = await dbHarness.pg.query<{ identifier: string }>(
      "SELECT identifier FROM public.login_attempts WHERE identifier IN ('stale:row', 'fresh:row', 'locked:row') ORDER BY identifier"
    );
    const ids = remaining.rows.map((r) => r.identifier);
    expect(ids).not.toContain("stale:row"); // expired window, unlocked -> pruned
    expect(ids).toContain("fresh:row"); // recent -> kept
    expect(ids).toContain("locked:row"); // still locked -> kept until the lock expires
  });
});
