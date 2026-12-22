import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkerApp } from "../src/index";
import type { WorkerBindings } from "../src/config/env";
import type { CustomFetch } from "../src/lib/db";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { registeredAccount, sessionAfterRegister } from "./helpers/http";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Phase 1 deletion work:
 *  - one complete purge for both the customer self-service route and the
 *    Platform Admin route: data, orphans, sessions, identities
 *  - MQTT/realtime broker credentials revoked before anything is reported ok
 *  - abort (502) when revocation fails, with nothing partially deleted
 *  - email reuse after deletion, including preservation rules for users who
 *    belong to other accounts
 */

const PASSWORD = "PurgePassw0rd!";

function cookieOf(res: Response): string {
  const sc = res.headers.get("set-cookie");
  if (!sc) throw new Error("missing set-cookie");
  return sc.split(";")[0]!;
}

describe("Complete account purge and email reuse", () => {
  let dbHarness: PgliteHarness;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;
  let emqx: ReturnType<typeof createMockEmqxFetch>;
  let adminCookie: string;

  const REGISTER_IP = "198.51.100.60";

  beforeAll(async () => {
    dbHarness = await createPglitePostgrest();
    emqx = createMockEmqxFetch();
    env = {
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key-secret",
      EMQX_API_BASE: "https://mock.emqx.cloud:8443/api/v5",
      EMQX_APP_ID: "app-id",
      EMQX_APP_SECRET: "app-secret",
      EMQX_BROKER_HOST: "mock.emqx.cloud",
      EMQX_TLS_PORT: "8883",
      FIRMWARE_BUCKET: createMockR2Bucket(),
    };
    app = createWorkerApp({ dbFetch: dbHarness.fetch, emqxFetch: emqx.fetch });

    // Platform administrator for the admin-side deletion test.
    const boot = await app.fetch(
      new Request("https://homecore.local/api/admin/auth/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "purge.admin@homecoreos.local",
          fullName: "Purge Admin",
          password: "SuperSecretPassword!99",
        }),
      }),
      env
    );
    expect(boot.status).toBe(201);
    const login = await app.fetch(
      new Request("https://homecore.local/api/admin/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "purge.admin@homecoreos.local",
          password: "SuperSecretPassword!99",
        }),
      }),
      env
    );
    expect(login.status).toBe(200);
    adminCookie = cookieOf(login);
  });

  afterAll(async () => {
    await dbHarness.close();
  });

  function req(path: string, init?: RequestInit) {
    return app.fetch(new Request(`https://homecore.local${path}`, init), env);
  }

  async function register(email: string, fullName: string) {
    const res = await req("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": REGISTER_IP },
      body: JSON.stringify({ email, password: PASSWORD, fullName, homeName: `${fullName} Home` }),
    });
    expect(res.status).toBe(201);
    // No session until the address is verified; these suites are about
    // deletion, so verify + sign in directly.
    const cookie = await sessionAfterRegister(res, dbHarness.pg);
    const { accountId } = await registeredAccount(dbHarness.pg, email);
    const { rows } = await dbHarness.pg.query<{ id: string; name: string; slug: string }>(
      "SELECT id, name, slug FROM public.accounts WHERE id = $1",
      [accountId]
    );
    return { cookie, account: rows[0]! };
  }

  /** Representative account-owned data, including the no-FK orphan table. */
  async function seedAccountData(accountId: string) {
    await dbHarness.pg.query(
      `INSERT INTO public.rooms (account_id, home_id, name)
       SELECT $1, id, 'Purge Room' FROM public.homes WHERE account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.board_instances (account_id, home_id, board_profile_id, name, board_model, chip_variant, flash_size_mb)
       SELECT $1, id, (SELECT id FROM public.board_profiles WHERE deleted_at IS NULL LIMIT 1),
              'Purge Board', 'ESP32-S3 DevKit', 'esp32s3', 16
       FROM public.homes WHERE account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.devices (account_id, home_id, board_instance_id, name, device_type, gpio_pin)
       SELECT $1, h.id, b.id, 'Purge Device', 'relay', 5
       FROM public.homes h JOIN public.board_instances b ON b.account_id = h.account_id
       WHERE h.account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.switches (account_id, home_id, board_instance_id, name, gpio_pin)
       SELECT $1, h.id, b.id, 'Purge Switch', 6
       FROM public.homes h JOIN public.board_instances b ON b.account_id = h.account_id
       WHERE h.account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.sensors (account_id, home_id, board_instance_id, name, sensor_type, unit, gpio_pin)
       SELECT $1, h.id, b.id, 'Purge Sensor', 'temperature', 'C', 7
       FROM public.homes h JOIN public.board_instances b ON b.account_id = h.account_id
       WHERE h.account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.physical_sensor_instances (account_id, board_instance_id, driver_id)
       SELECT $1, id, 'bh1750' FROM public.board_instances WHERE account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.automation_rules (account_id, home_id, name, trigger_config, actions_config)
       SELECT $1, id, 'Purge Automation', '{"type":"manual"}'::jsonb, '[]'::jsonb
       FROM public.homes WHERE account_id = $1`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.staff_invitations (account_id, code_hash, code_prefix, role, expires_at)
       VALUES ($1, 'purge-code-hash', 'HC', 'viewer', now() + interval '48 hours')`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.activity_logs (account_id, category, action, summary)
       VALUES ($1, 'device', 'device.added', 'Seeded activity')`,
      [accountId]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.planner_plans (account_id, name)
       VALUES ($1, 'Purge Plan')`,
      [accountId]
    );
  }

  /** Active broker credentials: one MQTT controller identity and one realtime
   *  session username, plus live rows in their metadata tables. */
  async function seedBrokerCredentials(accountId: string, prefix: string) {
    const ctrl = `hc-ctrl-${prefix}`;
    const rt = `hc-rt-${prefix}`;
    await dbHarness.pg.query(
      `INSERT INTO public.mqtt_credentials_metadata (account_id, board_instance_id, mqtt_username, mqtt_client_id, topic_prefix, status)
       SELECT $1, id, $2, $2 || '-client', 'homecore/' || $2, 'active'
       FROM public.board_instances WHERE account_id = $1 LIMIT 1`,
      [accountId, ctrl]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.realtime_web_sessions (session_id, account_id, user_id, mqtt_username)
       SELECT s.id, $1, s.user_id, $2
       FROM public.sessions s WHERE s.active_account_id = $1 LIMIT 1`,
      [accountId, rt]
    );
    emqx.state.users.set(ctrl, { user_id: ctrl, password: "broker-secret", is_superuser: false });
    emqx.state.users.set(rt, { user_id: rt, password: "broker-secret", is_superuser: false });
    emqx.state.acls.set(ctrl, [{ permission: "all" }]);
    emqx.state.acls.set(rt, [{ permission: "all" }]);
    return { ctrl, rt };
  }

  async function count(sql: string, params: unknown[] = []): Promise<number> {
    const { rows } = await dbHarness.pg.query<{ n: string }>(sql, params);
    return Number(rows[0]!.n);
  }

  it("purges a customer account completely and revokes broker credentials first", async () => {
    const alice = await register("alice@purge.local", "Alice Purge");
    await seedAccountData(alice.account.id);
    const { ctrl, rt } = await seedBrokerCredentials(alice.account.id, "alice");

    // A second account and a member with memberships in both accounts.
    const bob = await register("bob@purge.local", "Bob Other");
    const carol = await register("carol@purge.local", "Carol Member");
    await dbHarness.pg.query(
      `INSERT INTO public.staff (account_id, user_id, role, status)
       SELECT $1, u.id, 'operator', 'active'
       FROM public.users u WHERE u.email = 'carol@purge.local' AND u.user_kind = 'customer'`,
      [alice.account.id]
    );
    const carolUserId = (
      await dbHarness.pg.query<{ id: string }>(
        `SELECT id FROM public.users WHERE email = 'carol@purge.local'`
      )
    ).rows[0]!.id;

    const globalBoardsBefore = await count(
      "SELECT count(*)::text AS n FROM public.board_profiles"
    );
    const firmwareBefore = await count(
      "SELECT count(*)::text AS n FROM public.firmware_releases"
    );

    const del = await req("/api/account/request-deletion", {
      method: "POST",
      headers: { Cookie: alice.cookie },
    });
    expect(del.status).toBe(200);
    const body = (await del.json()) as {
      ok: boolean;
      purged: boolean;
      deletedUsers: string[];
      preservedUsers: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.purged).toBe(true);
    // Alice had no other membership: her identity goes. Carol keeps hers.
    expect(body.deletedUsers).toHaveLength(1);
    expect(body.preservedUsers).toEqual([carolUserId]);
    // The session cookie is actively cleared.
    expect(del.headers.get("set-cookie")).toMatch(/Max-Age=0/);

    // Account-owned data is gone — including the orphan-prone table.
    const accountId = alice.account.id;
    expect(
      await count(`SELECT count(*)::text AS n FROM public.accounts WHERE id = $1`, [accountId])
    ).toBe(0);
    for (const table of [
      "homes",
      "rooms",
      "board_instances",
      "devices",
      "switches",
      "sensors",
      "physical_sensor_instances",
      "automation_rules",
      "staff_invitations",
      "activity_logs",
      "planner_plans",
      "staff",
      "mqtt_credentials_metadata",
      "realtime_web_sessions",
      "notifications",
      "notification_preferences",
    ]) {
      const n = await count(`SELECT count(*)::text AS n FROM public.${table} WHERE account_id = $1`, [
        accountId,
      ]);
      expect(n, `${table} still holds rows for the purged account`).toBe(0);
    }
    const sessionsLeft = await count(
      "SELECT count(*)::text AS n FROM public.sessions WHERE active_account_id = $1",
      [accountId]
    );
    expect(sessionsLeft).toBe(0);

    // Broker identities were revoked in the mock broker before success.
    expect(emqx.state.users.has(ctrl)).toBe(false);
    expect(emqx.state.users.has(rt)).toBe(false);
    expect(emqx.state.acls.has(ctrl)).toBe(false);
    expect(emqx.state.acls.has(rt)).toBe(false);

    // The purged session no longer resolves.
    const me = await req("/api/auth/me", { headers: { Cookie: alice.cookie } });
    expect(me.status).toBe(401);

    // Identities: alice deleted, bob and carol untouched.
    const aliceUser = await count(
      `SELECT count(*)::text AS n FROM public.users WHERE email = 'alice@purge.local'`
    );
    expect(aliceUser).toBe(0);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.users WHERE email = 'bob@purge.local'`)
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.users WHERE email = 'carol@purge.local'`)
    ).toBe(1);
    // Carol's membership on her own account survives.
    expect(
      await count(
        `SELECT count(*)::text AS n FROM public.staff s
          JOIN public.users u ON u.id = s.user_id
          WHERE u.id = $1 AND s.account_id = $2`,
        [carolUserId, carol.account.id]
      )
    ).toBe(1);

    // Global, cross-tenant data is never touched.
    expect(await count("SELECT count(*)::text AS n FROM public.board_profiles")).toBe(
      globalBoardsBefore
    );
    expect(await count("SELECT count(*)::text AS n FROM public.firmware_releases")).toBe(
      firmwareBefore
    );
    expect(
      await count(`SELECT count(*)::text AS n FROM public.accounts WHERE id = $1`, [
        bob.account.id,
      ])
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.homes WHERE account_id = $1`, [
        bob.account.id,
      ])
    ).toBe(1);
  });

  it("lets the same email register again after deletion", async () => {
    const again = await req("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": REGISTER_IP },
      body: JSON.stringify({
        email: "alice@purge.local",
        password: PASSWORD,
        fullName: "Alice Reborn",
        homeName: "Fresh Home",
      }),
    });
    expect(again.status).toBe(201);
    const { accountId: rebornId } = await registeredAccount(
      dbHarness.pg,
      "alice@purge.local"
    );
    const { rows: rebornRows } = await dbHarness.pg.query<{ name: string }>(
      "SELECT name FROM public.accounts WHERE id = $1",
      [rebornId]
    );
    // Auto-generated name from the owner's full name, not the old account's.
    expect(rebornRows[0]!.name).toBe("Alice Reborn's Homecore");

    // The old account's data did not resurrect with the new identity.
    expect(
      await count(
        `SELECT count(*)::text AS n FROM public.rooms r JOIN public.accounts a ON a.id = r.account_id
          WHERE a.id = $1`,
        [rebornId]
      )
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.homes WHERE account_id = $1`, [
        rebornId,
      ])
    ).toBe(1);
  });

  it("purges through the Platform Admin route with the same rules", async () => {
    const dave = await register("dave@purge.local", "Dave AdminDeleted");
    await seedAccountData(dave.account.id);
    const { ctrl, rt } = await seedBrokerCredentials(dave.account.id, "dave");

    const globalBoardsBefore = await count(
      "SELECT count(*)::text AS n FROM public.board_profiles"
    );

    const del = await req(`/api/admin/accounts/${dave.account.id}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    expect(del.status).toBe(200);
    const body = (await del.json()) as { purged: boolean; revokedBrokerIdentities: number };
    expect(body.purged).toBe(true);
    expect(body.revokedBrokerIdentities).toBe(2);

    expect(
      await count(`SELECT count(*)::text AS n FROM public.accounts WHERE id = $1`, [
        dave.account.id,
      ])
    ).toBe(0);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.devices WHERE account_id = $1`, [
        dave.account.id,
      ])
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*)::text AS n FROM public.physical_sensor_instances WHERE account_id = $1`,
        [dave.account.id]
      )
    ).toBe(0);
    expect(emqx.state.users.has(ctrl)).toBe(false);
    expect(emqx.state.users.has(rt)).toBe(false);

    // Dave's identity is deleted (his only membership was purged).
    expect(
      await count(`SELECT count(*)::text AS n FROM public.users WHERE email = 'dave@purge.local'`)
    ).toBe(0);
    expect(await count("SELECT count(*)::text AS n FROM public.board_profiles")).toBe(
      globalBoardsBefore
    );
    // The administrator still exists.
    expect(
      await count(`SELECT count(*)::text AS n FROM public.users WHERE email = 'purge.admin@homecoreos.local'`)
    ).toBe(1);
  });

  it("aborts with 502 and deletes nothing while broker revocation fails", async () => {
    const eve = await register("eve@purge.local", "Eve Blocked");
    await seedAccountData(eve.account.id);
    const { ctrl } = await seedBrokerCredentials(eve.account.id, "eve");

    // Broker that refuses to delete authentication records.
    const failingFetch: CustomFetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "DELETE" && url.includes("/authentication/")) {
        return new Response(JSON.stringify({ message: "broker unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return emqx.fetch(input, init);
    };
    const failingApp = createWorkerApp({ dbFetch: dbHarness.fetch, emqxFetch: failingFetch });

    const del = await failingApp.fetch(
      new Request("https://homecore.local/api/account/request-deletion", {
        method: "POST",
        headers: { Cookie: eve.cookie },
      }),
      env
    );
    expect(del.status).toBe(502);
    const body = (await del.json()) as { code?: string; error?: string };
    expect(body.code).toBe("BROKER_REVOKE_FAILED");
    expect(body.error).not.toMatch(/broker unavailable|password_based/i);

    // Nothing was deleted: account, data, identity, session and credential
    // rows all survive for a later retry.
    const accountId = eve.account.id;
    expect(
      await count(`SELECT count(*)::text AS n FROM public.accounts WHERE id = $1`, [accountId])
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.homes WHERE account_id = $1`, [
        accountId,
      ])
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.devices WHERE account_id = $1`, [
        accountId,
      ])
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.users WHERE email = 'eve@purge.local'`)
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::text AS n FROM public.mqtt_credentials_metadata
          WHERE account_id = $1 AND status = 'active'`,
        [accountId]
      )
    ).toBe(1);
    expect(emqx.state.users.has(ctrl)).toBe(true);

    const me = await failingApp.fetch(
      new Request("https://homecore.local/api/auth/me", { headers: { Cookie: eve.cookie } }),
      env
    );
    expect(me.status).toBe(200);

    // Retrying through a healthy broker succeeds and clears everything.
    const retry = await req("/api/account/request-deletion", {
      method: "POST",
      headers: { Cookie: eve.cookie },
    });
    expect(retry.status).toBe(200);
    expect(
      await count(`SELECT count(*)::text AS n FROM public.accounts WHERE id = $1`, [accountId])
    ).toBe(0);
    expect(emqx.state.users.has(ctrl)).toBe(false);
  });
});
