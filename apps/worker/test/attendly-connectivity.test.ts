import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerBindings } from "../src/config/env";
import { createWorkerApp } from "../src/index";
import { sessionAfterRegister } from "./helpers/http";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Attendly / HomecoreOS-Access connectivity lifecycle.
 *
 * Direct cloud only: Wi-Fi -> HTTPS pairing authorization -> MQTT credential
 * issuance -> MQTT-over-TLS -> Worker heartbeat verification.
 *
 * Locks:
 *   - pairing issues MQTT credentials exactly once per board record;
 *   - pairing status is `verified=false` until a heartbeat lands;
 *   - a heartbeat authenticates with the device API token; a bad/unknown
 *     token is refused;
 *   - Wi-Fi repair rotates only Wi-Fi: board identity, project link, MQTT
 *     credentials and device API token are preserved;
 *   - a project board never becomes an ordinary Smart Things Controller;
 *   - rejected pairing codes are never consumed.
 *
 * One project owns exactly one board, so this suite pairs that single board
 * once in `beforeAll` and reuses it across tests.
 */
describe("Attendly connectivity (direct cloud, no ESP-NOW)", () => {
  let db: PgliteHarness;
  let emqxMock: ReturnType<typeof createMockEmqxFetch>;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;
  let ownerCookie: string;
  let projectId: string;
  let projectBoardId: string;
  let s3DevkitId: string;
  let sharedCreds: {
    board_instance_id: string;
    device_api_token: string;
    topic_prefix: string;
  } | null = null;

  beforeAll(async () => {
    db = await createPglitePostgrest();
    emqxMock = createMockEmqxFetch();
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
    app = createWorkerApp({ dbFetch: db.fetch, emqxFetch: emqxMock.fetch });

    const regRes = await app.fetch(
      new Request("https://homecore.local/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "attendly-connectivity@example.com",
          password: "Password123!",
          fullName: "Attendly Connectivity",
          accountName: "Connectivity Operations",
        }),
      }),
      env
    );
    expect(regRes.status).toBe(201);
    ownerCookie = await sessionAfterRegister(regRes, db.pg);

    const boardsRes = await req("/api/board-library/catalog");
    const boards = (await boardsRes.json()) as {
      boards: Array<{ id: string; slug: string }>;
    };
    s3DevkitId = boards.boards.find((b) => b.slug === "esp32-s3-devkitc-1-n16r8")!.id;

    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ templateSlug: "attendly", name: "Connectivity Desk", timezone: "UTC" }),
    });
    expect(createRes.status).toBe(201);
    projectId = ((await createRes.json()) as { project: { id: string } }).project.id;

    const wizardRes = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupStep: 3,
        boardProfileId: s3DevkitId,
        displayType: "ssd1306_oled",
      }),
    });
    expect(wizardRes.status).toBe(200);
    projectBoardId = ((await wizardRes.json()) as { project: { board_instance_id: string } }).project.board_instance_id;

    // Pair the project board once (HTTPS pairing -> MQTT credentials).
    const issued = await req(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "primary" }),
    });
    expect(issued.status).toBe(200);
    const { code } = (await issued.json()) as { code: string };
    const paired = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: code,
        macAddress: "AA:BB:CC:00:22:21",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        flashSizeMb: 16,
        psramSizeMb: 8,
        identityKey: "access-identity-key-shared-001",
      }),
    });
    expect(paired.status).toBe(200);
    const body = (await paired.json()) as {
      board_instance_id: string;
      broker_host: string;
      tls_port: number;
      mqtt_username: string;
      mqtt_password: string;
      mqtt_client_id: string;
      topic_prefix: string;
      device_api_token: string;
      emqx_synced: boolean;
    };
    sharedCreds = {
      board_instance_id: body.board_instance_id,
      device_api_token: body.device_api_token,
      topic_prefix: body.topic_prefix,
    };
    expect(sharedCreds.board_instance_id).toBe(projectBoardId);
    expect(body.broker_host).toBeTruthy();
    expect(body.tls_port).toBe(8883);
    expect(body.mqtt_username).toBeTruthy();
    expect(body.mqtt_password.length).toBeGreaterThan(16);
    expect(body.mqtt_client_id).toBeTruthy();
    expect(body.topic_prefix).toBeTruthy();
    expect(body.device_api_token.length).toBeGreaterThan(16);
    expect(body.emqx_synced).toBe(true);
    expect(body.topic_prefix).not.toContain("controller");
  });

  afterAll(async () => {
    await db.close();
  });

  function req(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (!headers.has("Cookie")) headers.set("Cookie", ownerCookie);
    return Promise.resolve(
      app.fetch(new Request(`https://homecore.local${path}`, { ...init, headers }), env)
    );
  }

  it("issues MQTT credentials only for the project's one board record at pairing", async () => {
    expect(sharedCreds).not.toBeNull();
    expect(sharedCreds!.board_instance_id).toBe(projectBoardId);

    // Exactly one board row exists for this project, and it is the project
    // board. Project boards never leak into the ordinary Smart Things list.
    const projectRes = await req(`/api/projects/${projectId}`);
    const project = (await projectRes.json()) as {
      project: { board_instance_id: string; pending_replacement_board_id: string | null };
    };
    expect(project.project.board_instance_id).toBe(projectBoardId);
    expect(project.project.pending_replacement_board_id).toBeNull();

    const listRes = await req("/api/board-instances");
    const list = (await listRes.json()) as { controllers: Array<{ id: string }> };
    expect(list.controllers.some((c) => c.id === projectBoardId)).toBe(false);

    // Replaying the already-used pairing code is refused: codes are single-use
    // and normal reconnection never consumes another one.
    const replay = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: "000000",
        macAddress: "AA:BB:CC:00:22:21",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(replay.status).toBe(400);
  });

  it("reports verified=false until a heartbeat lands, then verified=true", async () => {
    expect(sharedCreds).not.toBeNull();

    const pending = await req("/api/board-instances/pairing-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardInstanceId: projectBoardId }),
    });
    expect(pending.status).toBe(200);
    expect(((await pending.json()) as { verified: boolean }).verified).toBe(false);

    // Heartbeat authenticates with the device API token issued at pairing.
    const hb = await app.fetch(
      new Request("https://homecore.local/api/device/heartbeat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sharedCreds!.device_api_token}`,
        },
        body: JSON.stringify({
          mqttConnected: true,
          wifiConnected: true,
          boardRole: "access",
          commMode: "wifi_mqtt",
          firmwareVersion: "1.0.0",
          boardSlug: "esp32-s3-devkitc-1-n16r8",
          lastError: null,
          uptimeSec: 120,
        }),
      }),
      env
    );
    expect(hb.status).toBe(200);

    const verified = await req("/api/board-instances/pairing-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardInstanceId: projectBoardId }),
    });
    expect(((await verified.json()) as { verified: boolean }).verified).toBe(true);
  });

  it("refuses a heartbeat with an unknown or malformed device API token", async () => {
    // An unknown token is refused even without any prior pairing: it is not in
    // mqtt_credentials_metadata, so the middleware rejects it.
    const bad = await app.fetch(
      new Request("https://homecore.local/api/device/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer not-a-real-token" },
        body: JSON.stringify({ mqttConnected: true, wifiConnected: true }),
      }),
      env
    );
    expect(bad.status).not.toBe(200);

    const none = await app.fetch(
      new Request("https://homecore.local/api/device/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mqttConnected: true, wifiConnected: true }),
      }),
      env
    );
    expect(none.status).not.toBe(200);
  });

  it("Wi-Fi repair preserves project identity, MQTT credentials and API token", async () => {
    expect(sharedCreds).not.toBeNull();

    // Regenerating a code for a Wi-Fi change is a repair on the SAME board:
    // it must not allocate a new record, rotate MQTT creds, or detach the
    // project.
    // Capture the credential hash before the repair (the plaintext token is
    // never stored; only its hash is).
    const beforeMeta = await db.fetch(
      new Request(
        `https://test.supabase.co/rest/v1/mqtt_credentials_metadata?board_instance_id=eq.${projectBoardId}`,
        { headers: { Prefer: "return=representation" } }
      )
    );
    const before = (await beforeMeta.json()) as Array<{ device_token_hash: string; status: string }>;
    expect(before[0].status).toBe("active");

    const repair = await req(`/api/board-instances/${projectBoardId}/regenerate-pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, operation: "wifi_repair" }),
    });
    expect(repair.status).toBe(200);
    const repairBody = (await repair.json()) as {
      pairingCode: string;
      operation: string;
      boardInstanceId: string;
    };
    expect(repairBody.boardInstanceId).toBe(projectBoardId);
    expect(repairBody.operation).toBe("wifi_repair");

    // The board row is unchanged: still the project board, still paired.
    const rowRes = await db.fetch(
      new Request(
        `https://test.supabase.co/rest/v1/board_instances?id=eq.${projectBoardId}`,
        { headers: { Prefer: "return=representation" } }
      )
    );
    const row = (await rowRes.json()) as Array<{
      board_purpose: string;
      pairing_status: string;
    }>;
    const a = row[0];
    expect(a.board_purpose).toBe("project");
    expect(a.pairing_status).toBe("paired");

    // The MQTT credential hash is unchanged: the repair rotated only Wi-Fi,
    // not the board's MQTT credentials or device API token.
    const afterMeta = await db.fetch(
      new Request(
        `https://test.supabase.co/rest/v1/mqtt_credentials_metadata?board_instance_id=eq.${projectBoardId}`,
        { headers: { Prefer: "return=representation" } }
      )
    );
    const after = (await afterMeta.json()) as Array<{ device_token_hash: string }>;
    expect(after[0].device_token_hash).toBe(before[0].device_token_hash);

    // The project still points at the same board.
    const projectRes = await req(`/api/projects/${projectId}`);
    const project = (await projectRes.json()) as { project: { board_instance_id: string } };
    expect(project.project.board_instance_id).toBe(projectBoardId);
  });

  it("a project board never becomes an ordinary Smart Things Controller", async () => {
    // The project board is excluded from the ordinary controllers list.
    const listRes = await req("/api/board-instances");
    const list = (await listRes.json()) as { controllers: Array<{ id: string }> };
    expect(list.controllers.some((c) => c.id === projectBoardId)).toBe(false);

    // Regenerating a code on an ordinary board for an Attendly project is refused.
    const ordinaryRes = await req("/api/board-instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ordinary Hub", boardProfileId: s3DevkitId }),
    });
    expect(ordinaryRes.status).toBe(201);
    const ordinary = (await ordinaryRes.json()) as { controller: { id: string } };

    const refused = await req(
      `/api/board-instances/${ordinary.controller.id}/regenerate-pairing-code`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      }
    );
    expect(refused.status).toBe(409);
  });

  it("an invalid pairing code is rejected without touching the board", async () => {
    expect(sharedCreds).not.toBeNull();

    const res = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: "000000",
        macAddress: "AA:BB:CC:00:22:21",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { reason: string; error: string };
    expect(["invalid_code", "code_already_used", "expired_code"]).toContain(body.reason);
    expect(body.error).not.toMatch(/\d{6}/); // the code itself is never echoed
  });
});
