import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkerApp } from "../src/index";
import type { WorkerBindings } from "../src/config/env";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Email verification for customer accounts (registration + login):
 *  - registration creates the account but no session before the code confirms
 *    the address
 *  - the one-time code path: correct, wrong, expired, reused and
 *    rate-limited attempts
 *  - unverified identities can never obtain a session (routes AND the
 *    session-resolution gate)
 *  - verified users keep plain email/password login
 *  - database insert failures are diagnosed server-side while the client
 *    only ever sees a generic message
 */

const PASSWORD = "VerifyPassw0rd!";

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

describe("Email verification", () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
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

  async function register(email: string, ip: string, fullName = "Verify Owner") {
    return post(
      "/api/auth/register",
      { email, password: PASSWORD, fullName, homeName: `${fullName} Home` },
      { "cf-connecting-ip": ip }
    );
  }

  function lastMail(): { body: Record<string, unknown>; text: string } {
    const body = mail.sent[mail.sent.length - 1]!;
    return { body, text: String(body.textContent ?? "") };
  }

  function lastCode(): string {
    const match = lastMail().text.match(/\b(\d{6})\b/);
    if (!match) throw new Error("No six-digit code in the last email");
    return match[1]!;
  }

  async function userRow(email: string) {
    const { rows } = await dbHarness.pg.query<{
      id: string;
      email_verified_at: string | null;
    }>(
      "SELECT id, email_verified_at FROM public.users WHERE email = $1 AND user_kind = 'customer'",
      [email]
    );
    return rows[0]!;
  }

  it("registration creates the account but no session before verification", async () => {
    const ip = "198.51.100.10";
    const email = "fresh.verify@homecoreos.local";
    const res = await register(email, ip, "Fresh Verify");
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      verificationRequired: boolean;
      email: string;
      expiresInSeconds: number;
      resendCooldownSeconds: number;
    };
    expect(body).toMatchObject({ verificationRequired: true, email });
    expect(body.expiresInSeconds).toBe(600);
    // No session cookie of any kind.
    expect(res.headers.get("set-cookie")).toBeNull();

    const user = await userRow(email);
    expect(user.email_verified_at).toBeNull();
    const { rows: sessions } = await dbHarness.pg.query(
      "SELECT id FROM public.sessions WHERE user_id = $1",
      [user.id]
    );
    expect(sessions).toHaveLength(0);
    const { rows: challenges } = await dbHarness.pg.query<{
      purpose: string;
      otp_hash: string;
    }>(
      "SELECT purpose, otp_hash FROM public.email_verification_otps WHERE user_id = $1",
      [user.id]
    );
    expect(challenges).toHaveLength(1);
    expect(challenges[0]!.purpose).toBe("registration");
    // Only a hash is stored — never the plain code.
    expect(challenges[0]!.otp_hash).not.toContain(lastCode());

    // Protected APIs reject the anonymous caller.
    expect((await req("/api/auth/me")).status).toBe(401);
    expect((await req("/api/homes")).status).toBe(401);
  });

  it("verifies the registration code and completes the login", async () => {
    const ip = "198.51.100.11";
    const email = "code.verify@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    const code = lastCode();

    const verify = await post(
      "/api/auth/email-verification/verify",
      { email, otp: code, purpose: "registration" },
      { "cf-connecting-ip": ip }
    );
    expect(verify.status).toBe(200);
    const payload = (await verify.json()) as {
      user: { email: string };
      account: { name: string };
      onboarding: { required: boolean };
    };
    expect(payload.user.email).toBe(email);
    expect(payload.account.name).toBe("Verify Owner's Homecore");
    expect(payload.onboarding.required).toBe(true);
    expect(verify.headers.get("set-cookie")).toContain("hc_user_session=");

    const user = await userRow(email);
    expect(user.email_verified_at).not.toBeNull();
    const cookie = verify.headers.get("set-cookie")!.split(";")[0]!;
    expect((await req("/api/auth/me", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("blocks unverified logins behind the challenge and never leaks a session", async () => {
    const ip = "198.51.100.12";
    const email = "unverified.login@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);

    const login = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(login.status).toBe(200);
    const body = (await login.json()) as {
      verificationRequired?: boolean;
      email?: string;
    };
    expect(body.verificationRequired).toBe(true);
    expect(body.email).toBe(email);
    expect(login.headers.get("set-cookie")).toBeNull();

    // The login trigger issued a purpose-bound challenge of its own.
    const user = await userRow(email);
    const { rows: challenges } = await dbHarness.pg.query<{ purpose: string }>(
      "SELECT purpose FROM public.email_verification_otps WHERE user_id = $1 AND consumed_at IS NULL",
      [user.id]
    );
    expect(challenges.map((c) => c.purpose)).toContain("login");

    // Even a hand-minted session row cannot resolve for an unverified
    // identity — the session-resolution gate refuses it.
    const strayToken = "a".repeat(64);
    const { createHash } = await import("node:crypto");
    const strayHash = createHash("sha256").update(strayToken).digest("hex");
    await dbHarness.pg.query(
      `INSERT INTO public.sessions (user_id, active_account_id, session_scope, token_hash, expires_at)
       SELECT u.id, a.id, 'user_console', $1, now() + interval '1 day'
         FROM public.users u
         JOIN public.staff s ON s.user_id = u.id
         JOIN public.accounts a ON a.id = s.account_id
        WHERE u.id = $2 LIMIT 1`,
      [strayHash, user.id]
    );
    const blocked = await req("/api/auth/me", {
      headers: { Cookie: `hc_user_session=${strayToken}` },
    });
    expect(blocked.status).toBe(401);
  });

  it("completes login through the login-triggered challenge", async () => {
    const ip = "198.51.100.13";
    const email = "login.challenge@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    const login = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(login.status).toBe(200);
    const code = lastCode();

    const verify = await post(
      "/api/auth/email-verification/verify",
      { email, otp: code, purpose: "login" },
      { "cf-connecting-ip": ip }
    );
    expect(verify.status).toBe(200);
    expect(verify.headers.get("set-cookie")).toContain("hc_user_session=");
    const payload = (await verify.json()) as { user: { email: string } };
    expect(payload.user.email).toBe(email);
    expect((await userRow(email)).email_verified_at).not.toBeNull();

    // Future sign-ins are plain password logins — no challenge, no prompt.
    const again = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { verificationRequired?: boolean };
    expect(againBody.verificationRequired).toBeUndefined();
    expect(again.headers.get("set-cookie")).toContain("hc_user_session=");
  });

  it("rejects wrong, exhausted, expired and reused codes", async () => {
    const ip = "198.51.100.14";
    const email = "bad.codes@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";

    // Wrong code: counted, not accepted.
    const bad = await post(
      "/api/auth/email-verification/verify",
      { email, otp: wrong, purpose: "registration" },
      { "cf-connecting-ip": ip }
    );
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { code: string; attemptsRemaining: number };
    expect(badBody.code).toBe("EMAIL_OTP_MISMATCH");
    expect(badBody.attemptsRemaining).toBe(4);

    // Four more wrong guesses exhaust the five-attempt cap.
    for (let i = 0; i < 4; i += 1) {
      await post(
        "/api/auth/email-verification/verify",
        { email, otp: wrong, purpose: "registration" },
        { "cf-connecting-ip": ip }
      );
    }
    const exhausted = await post(
      "/api/auth/email-verification/verify",
      { email, otp: code, purpose: "registration" },
      { "cf-connecting-ip": ip }
    );
    expect(exhausted.status).toBe(429);
    expect(((await exhausted.json()) as { code: string }).code).toBe("EMAIL_OTP_ATTEMPTS_EXCEEDED");
    expect((await userRow(email)).email_verified_at).toBeNull();

    // A fresh challenge (after the per-purpose hourly budget allows it) can
    // expire: age it out and confirm the 410.
    const email2 = "expired.code@homecoreos.local";
    const ip2 = "198.51.100.15";
    expect((await register(email2, ip2)).status).toBe(201);
    const code2 = lastCode();
    await dbHarness.pg.query(
      `UPDATE public.email_verification_otps
          SET expires_at = now() - interval '1 minute'
        WHERE email = $1 AND consumed_at IS NULL`,
      [email2]
    );
    const expired = await post(
      "/api/auth/email-verification/verify",
      { email: email2, otp: code2, purpose: "registration" },
      { "cf-connecting-ip": ip2 }
    );
    expect(expired.status).toBe(410);
    expect(((await expired.json()) as { code: string }).code).toBe("EMAIL_OTP_EXPIRED");

    // Single-use: the correct code from the first scenario can never be
    // replayed even if the attempt cap had not been reached. Use a third
    // identity for a clean consume-then-replay.
    const email3 = "replay.code@homecoreos.local";
    const ip3 = "198.51.100.16";
    expect((await register(email3, ip3)).status).toBe(201);
    const code3 = lastCode();
    const first = await post(
      "/api/auth/email-verification/verify",
      { email: email3, otp: code3, purpose: "registration" },
      { "cf-connecting-ip": ip3 }
    );
    expect(first.status).toBe(200);
    const replay = await post(
      "/api/auth/email-verification/verify",
      { email: email3, otp: code3, purpose: "registration" },
      { "cf-connecting-ip": ip3 }
    );
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { code: string }).code).toBe("EMAIL_OTP_INVALID");
  });

  it("enforces resend cooldowns, hourly caps and per-IP verify limits", async () => {
    const ip = "198.51.100.17";
    const email = "limits.verify@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);

    // Immediate resend: accepted but throttled to the cooldown, no new mail.
    const mailsBefore = mail.sent.length;
    const resend = await post(
      "/api/auth/email-verification/request",
      { email, purpose: "registration" },
      { "cf-connecting-ip": ip }
    );
    expect(resend.status).toBe(200);
    const resendBody = (await resend.json()) as { ok: boolean; cooldownSeconds: number };
    expect(resendBody.ok).toBe(true);
    expect(resendBody.cooldownSeconds).toBeGreaterThan(0);
    expect(mail.sent).toHaveLength(mailsBefore);

    // Five codes within the hour (all past the cooldown) -> hourly cap.
    await dbHarness.pg.query(
      `UPDATE public.email_verification_otps
          SET created_at = now() - ($2 || ' seconds')::interval
        WHERE email = $1`,
      [email, "65"]
    );
    for (let i = 0; i < 4; i += 1) {
      await dbHarness.pg.query(
        `INSERT INTO public.email_verification_otps (user_id, email, purpose, otp_hash, expires_at, request_ip, created_at)
         SELECT id, email, 'registration', $2, now() + interval '10 minutes', $3, now() - ($4 || ' seconds')::interval
           FROM public.users WHERE email = $1`,
        [email, `hash-${i}`, ip, String(61 + i)]
      );
    }
    const capped = await post(
      "/api/auth/email-verification/request",
      { email, purpose: "registration" },
      { "cf-connecting-ip": ip }
    );
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { code: string }).code).toBe("EMAIL_VERIFY_RATE_LIMITED");

    // Unknown or already-verified addresses answer generically (no oracle).
    const unknown = await post(
      "/api/auth/email-verification/request",
      { email: "nobody.here@homecoreos.local", purpose: "login" },
      { "cf-connecting-ip": ip }
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ ok: true, cooldownSeconds: 0 });

    // Per-IP verify budget: twenty recorded attempts, then the IP is locked.
    const ip2 = "198.51.100.18";
    const email2 = "ip.verify@homecoreos.local";
    expect((await register(email2, ip2)).status).toBe(201);
    let rateLimited = false;
    for (let i = 0; i < 21; i += 1) {
      const res = await post(
        "/api/auth/email-verification/verify",
        { email: email2, otp: "000000", purpose: "registration" },
        { "cf-connecting-ip": ip2 }
      );
      const attemptBody = (await res.json()) as { code?: string };
      if (res.status === 429 && attemptBody.code === "EMAIL_VERIFY_RATE_LIMITED") {
        rateLimited = true;
        break;
      }
    }
    expect(rateLimited).toBe(true);
    expect((await userRow(email2)).email_verified_at).toBeNull();

    // The lock is IP-scoped: a different IP can still complete a fresh
    // verification for its own identity.
    const ip3 = "198.51.100.19";
    const email3 = "fresh.ip@homecoreos.local";
    expect((await register(email3, ip3)).status).toBe(201);
    const otherIp = await post(
      "/api/auth/email-verification/verify",
      { email: email3, otp: lastCode(), purpose: "registration" },
      { "cf-connecting-ip": ip3 }
    );
    expect(otherIp.status).toBe(200);
    expect((await userRow(email3)).email_verified_at).not.toBeNull();
  });

  it("keeps plain password login for already-verified users", async () => {
    const ip = "198.51.100.20";
    const email = "already.verified@homecoreos.local";
    expect((await register(email, ip)).status).toBe(201);
    await dbHarness.pg.query(
      `UPDATE public.users SET email_verified_at = now() WHERE email = $1`,
      [email]
    );

    const mailsBefore = mail.sent.length;
    const login = await post(
      "/api/auth/login",
      { email, password: PASSWORD },
      { "cf-connecting-ip": ip }
    );
    expect(login.status).toBe(200);
    const body = (await login.json()) as { verificationRequired?: boolean };
    expect(body.verificationRequired).toBeUndefined();
    expect(login.headers.get("set-cookie")).toContain("hc_user_session=");
    expect(mail.sent).toHaveLength(mailsBefore);
  });

  it("diagnoses database insert failures server-side with a generic client error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    // Simulate the deployed outage: PostgREST answers42501 for the table.
    const failingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        method === "POST" &&
        url.includes("/rest/v1/email_verification_otps")
      ) {
        return new Response(
          JSON.stringify({
            code: "42501",
            message: 'permission denied for table email_verification_otps',
            details: null,
            hint: null,
          }),
          { status: 403, headers: { "content-type": "application/json" } }
        );
      }
      if (method === "POST" && url.includes("/rest/v1/password_reset_otps")) {
        return new Response(
          JSON.stringify({
            code: "42501",
            message: 'permission denied for table password_reset_otps',
            details: null,
            hint: null,
          }),
          { status: 403, headers: { "content-type": "application/json" } }
        );
      }
      return dbHarness.fetch(input as RequestInfo, init as RequestInit);
    };
    const brokenApp = createWorkerApp({
      dbFetch: failingFetch,
      emqxFetch: createMockEmqxFetch().fetch,
      mailFetch: mail.fetch,
    });

    // Registration still succeeds (the account is created atomically) but the
    // client only ever sees the verification challenge — the driver error is
    // logged, not echoed.
    const reg = await brokenApp.fetch(
      new Request("https://homecore.local/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.21" },
        body: JSON.stringify({
          email: "broken.storage@homecoreos.local",
          password: PASSWORD,
          fullName: "Broken Storage",
        }),
      }),
      env
    );
    expect(reg.status).toBe(201);
    const regText = await reg.text();
    expect(regText).not.toContain("permission denied");
    expect(regText).toContain("verificationRequired");
    expect(
      consoleError.mock.calls.some((args) =>
        String(args[0]).includes("challenge insert failed")
      )
    ).toBe(true);

    // Password-reset request: generic500 to the client, full detail in the log.
    const reset = await brokenApp.fetch(
      new Request("https://homecore.local/api/auth/password-reset/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.21" },
        body: JSON.stringify({ email: "broken.storage@homecoreos.local" }),
      }),
      env
    );
    expect(reset.status).toBe(500);
    const resetText = await reset.text();
    expect(resetText).toContain("The recovery code could not be created.");
    expect(resetText).not.toContain("permission denied");
    expect(resetText).not.toContain("42501");
    expect(
      consoleError.mock.calls.some((args) =>
        String(args[0]).includes("OTP insert failed") &&
        String(args[0]).includes("permission denied")
      )
    ).toBe(true);
  });
});
