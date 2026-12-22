import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerBindings } from "../src/config/env";
import { createWorkerApp } from "../src/index";
import { sessionAfterRegister } from "./helpers/http";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Pairing integrity for HomecoreOS-Access.
 *
 * The rules this file locks down are the ones that produced the original
 * "Attendly board appears connected but never works" reports:
 *
 *   - a project has exactly one board record, and every code targets it;
 *   - a known pre-validation failure (wrong firmware family) does not consume
 *     the code, so the user can retry after fixing the image;
 *   - a known post-validation state (an ordinary board, a duplicate identity)
 *     is refused with a reason the browser can explain;
 *   - success is only reported with a heartbeat, never from `paired` alone.
 */
describe("Board pairing integrity (project boards, claim release, verification)", () => {
  let dbHarness: PgliteHarness;
  let emqxMock: ReturnType<typeof createMockEmqxFetch>;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;
  let ownerCookie: string;
  let projectId: string;
  let projectBoardId: string;
  let s3DevkitId: string;

  beforeAll(async () => {
    dbHarness = await createPglitePostgrest();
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
    app = createWorkerApp({ dbFetch: dbHarness.fetch, emqxFetch: emqxMock.fetch });

    const regRes = await app.fetch(
      new Request("https://homecore.local/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "pairing-integrity@example.com",
          password: "Password123!",
          fullName: "Pairing Integrity",
          accountName: "Integrity Operations",
        }),
      }),
      env
    );
    expect(regRes.status).toBe(201);
    ownerCookie = await sessionAfterRegister(regRes, dbHarness.pg);

    const boardsRes = await req("/api/board-library/catalog");
    const boards = (await boardsRes.json()) as {
      boards: Array<{ id: string; slug: string }>;
    };
    s3DevkitId = boards.boards.find((b) => b.slug === "esp32-s3-devkitc-1-n16r8")!.id;

    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        templateSlug: "attendly",
        name: "Integrity Front Desk",
        timezone: "UTC",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { project: { id: string } };
    projectId = created.project.id;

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
    const wizard = (await wizardRes.json()) as {
      project: { board_instance_id: string };
    };
    projectBoardId = wizard.project.board_instance_id;
    expect(projectBoardId).toBeTruthy();
  });

  afterAll(async () => {
    await dbHarness.close();
  });

  function req(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (!headers.has("Cookie")) headers.set("Cookie", ownerCookie);
    return Promise.resolve(
      app.fetch(new Request(`https://homecore.local${path}`, { ...init, headers }), env)
    );
  }

  async function issueProjectCode(): Promise<{
    code: string;
    boardInstanceId: string;
    operation: string;
  }> {
    const res = await req(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "primary" }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      code: string;
      boardInstanceId: string;
      operation: string;
    };
  }

  async function setBoardRow(id: string, patch: Record<string, unknown>) {
    const res = await dbHarness.fetch(
      new Request(`https://test.supabase.co/rest/v1/board_instances?id=eq.${id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(patch),
      })
    );
    expect(res.ok).toBe(true);
  }

  it("issues every code for the project's one permanent board record", async () => {
    const first = await issueProjectCode();
    expect(first.boardInstanceId).toBe(projectBoardId);
    expect(first.operation).toBe("initial");

    // Regenerating must reuse the same record, not allocate another one.
    const second = await req(`/api/board-instances/${projectBoardId}/regenerate-pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      pairingCode: string;
      boardInstanceId: string;
    };
    expect(secondBody.boardInstanceId).toBe(projectBoardId);
    expect(secondBody.pairingCode).not.toBe(first.code);

    // Exactly one board row exists for this project, and it is the project board.
    const projectRes = await req(`/api/projects/${projectId}`);
    const project = (await projectRes.json()) as {
      project: { board_instance_id: string; pending_replacement_board_id: string | null };
    };
    expect(project.project.board_instance_id).toBe(projectBoardId);
    expect(project.project.pending_replacement_board_id).toBeNull();

    const listRes = await req("/api/board-instances");
    const list = (await listRes.json()) as { controllers: Array<{ id: string }> };
    // Project boards never leak into the ordinary Smart Things list.
    expect(list.controllers.some((c) => c.id === projectBoardId)).toBe(false);
  });

  it("rejects an ordinary Smart Things board for an Attendly project code", async () => {
    const ordinaryRes = await req("/api/board-instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ordinary Controller", boardProfileId: s3DevkitId }),
    });
    expect(ordinaryRes.status).toBe(201);
    const ordinary = (await ordinaryRes.json()) as { controller: { id: string } };

    const res = await req(
      `/api/board-instances/${ordinary.controller.id}/regenerate-pairing-code`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      }
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/Smart Things/i);
  });

  it("does not consume the code on a pre-validation firmware-family mismatch", async () => {
    const issued = await issueProjectCode();

    const wrongFamily = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: issued.code,
        macAddress: "AA:BB:CC:00:11:22",
        firmwareFamily: "homecoreos",
        firmwareVersion: "1.4.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(wrongFamily.status).toBe(400);
    const failure = (await wrongFamily.json()) as { reason: string; error: string };
    expect(failure.reason).toBe("incompatible_firmware");
    expect(failure.error).toMatch(/not used/i);

    // The very same code must still pair the correct firmware: the rejection
    // released the reservation instead of burning it.
    const correct = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: issued.code,
        macAddress: "AA:BB:CC:00:11:22",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        flashSizeMb: 16,
        psramSizeMb: 8,
      }),
    });
    expect(correct.status).toBe(200);
    const paired = (await correct.json()) as { board_instance_id: string };
    expect(paired.board_instance_id).toBe(projectBoardId);
  });

  it("rejects Access firmware for an ordinary Smart Things board without consuming the code", async () => {
    const ordinaryRes = await req("/api/board-instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Smart Home Reader", boardProfileId: s3DevkitId }),
    });
    const ordinary = (await ordinaryRes.json()) as {
      controller: { id: string };
      pairingCode: string;
    };

    const res = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: ordinary.pairingCode,
        macAddress: "AA:BB:CC:00:11:33",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { reason: string };
    expect(body.reason).toBe("incompatible_firmware");

    // The same code still works for the ordinary firmware.
    const retry = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: ordinary.pairingCode,
        macAddress: "AA:BB:CC:00:11:33",
        firmwareFamily: "homecoreos",
        firmwareVersion: "1.4.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(retry.status).toBe(200);
  });

  it("answers pairing-status for the exact board and only reports verified with a heartbeat", async () => {
    const pending = await req("/api/board-instances/pairing-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardInstanceId: projectBoardId }),
    });
    expect(pending.status).toBe(200);
    const pendingBody = (await pending.json()) as {
      controller: { id: string; pairing_status: string };
      verified: boolean;
    };
    expect(pendingBody.controller.id).toBe(projectBoardId);
    expect(pendingBody.verified).toBe(false);

    // `paired` + MQTT without a heartbeat is *not* verified: the Worker has not
    // heard from the board, so "backend communication" is unproven.
    await setBoardRow(projectBoardId, {
      pairing_status: "paired",
      mqtt_connected: true,
      last_heartbeat_at: null,
    });
    const noHeartbeat = await req("/api/board-instances/pairing-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardInstanceId: projectBoardId }),
    });
    expect(((await noHeartbeat.json()) as { verified: boolean }).verified).toBe(false);

    await setBoardRow(projectBoardId, {
      last_heartbeat_at: new Date().toISOString(),
    });
    const verified = await req("/api/board-instances/pairing-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardInstanceId: projectBoardId }),
    });
    expect(((await verified.json()) as { verified: boolean }).verified).toBe(true);
  });

  it("lets exactly one of two concurrent claims with the same code provision a board", async () => {
    // A fresh, never-paired ordinary board: its code is single-use, and the
    // reservation happens inside `claim_pairing_code`, so a duplicate request
    // racing it must be refused rather than rotating credentials twice.
    const created = await req("/api/board-instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Concurrent Hub", boardProfileId: s3DevkitId }),
    });
    const body = (await created.json()) as { controller: { id: string }; pairingCode: string };

    const payload = JSON.stringify({
      pairingCode: body.pairingCode,
      macAddress: "AA:BB:CC:00:11:77",
      firmwareFamily: "homecoreos",
      firmwareVersion: "1.4.0",
      boardSlug: "esp32-s3-devkitc-1-n16r8",
      chipVariant: "esp32s3",
    });
    const [a, b] = await Promise.all([
      req("/api/device/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }),
      req("/api/device/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).toBe(400);

    // One board record, provisioned once.
    const listRes = await req("/api/board-instances");
    const list = (await listRes.json()) as { controllers: Array<{ id: string; name: string }> };
    expect(list.controllers.filter((c) => c.name === "Concurrent Hub")).toHaveLength(1);
  });

  it("keeps normal Smart Things setup unchanged", async () => {
    const created = await req("/api/board-instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Hallway Hub", boardProfileId: s3DevkitId }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      controller: { id: string; board_purpose?: string | null };
      pairingCode: string;
    };
    expect(body.controller.board_purpose ?? "smart_home").not.toBe("project");

    const first = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: body.pairingCode,
        macAddress: "AA:BB:CC:00:11:44",
        firmwareFamily: "homecoreos",
        firmwareVersion: "1.4.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(first.status).toBe(200);
    const paired = (await first.json()) as {
      board_instance_id: string;
      mqtt_username: string;
      mqtt_password: string;
      topic_prefix: string;
      device_api_token: string;
    };
    expect(paired.board_instance_id).toBe(body.controller.id);
    expect(paired.mqtt_password.length).toBeGreaterThan(16);

    // Replaying the same single-use code must fail with a sanitized reason.
    const replay = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: body.pairingCode,
        macAddress: "AA:BB:CC:00:11:44",
        firmwareFamily: "homecoreos",
        firmwareVersion: "1.4.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(replay.status).toBe(400);
    const replayBody = (await replay.json()) as { reason: string; error: string };
    expect(["code_already_used", "invalid_code"]).toContain(replayBody.reason);
    expect(replayBody.error).not.toMatch(/\d{6}/);
  });

  it("refuses to pair a board with no broker configured, without touching the code", async () => {
    // This board already paired earlier in the file, so a new code is a
    // recovery code (physical confirmation is implied by the Worker).
    const issued = await issueProjectCode();
    const noBrokerEnv: WorkerBindings = {
      ...env,
      EMQX_API_BASE: "",
      EMQX_BROKER_HOST: "",
      EMQX_APP_ID: "",
      EMQX_APP_SECRET: "",
    };

    const blocked = await app.fetch(
      new Request("https://homecore.local/api/device/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairingCode: issued.code,
          macAddress: "AA:BB:CC:00:11:55",
          firmwareFamily: "homecoreos-access",
          firmwareVersion: "1.0.0",
          boardSlug: "esp32-s3-devkitc-1-n16r8",
          chipVariant: "esp32s3",
        }),
      }),
      noBrokerEnv
    );
    expect(blocked.status).toBe(503);
    const blockedBody = (await blocked.json()) as { reason: string };
    expect(blockedBody.reason).toBe("broker_not_configured");

    // With the broker back, the untouched code still pairs. A fresh MAC is used
    // because the earlier claim may already have stamped this board's hardware
    // UID during `resolve_pairing_board`, and a second pairing of the same UID
    // is correctly refused as an identity conflict.
    const retry = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: issued.code,
        macAddress: "AA:BB:CC:00:11:56",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        physicalConfirmed: true,
        physicalConfirmationMethod: "button_press",
        identityKey: "access-identity-key-for-the-integrity-test-0001",
      }),
    });
    expect(retry.status).toBe(200);
  });

  it("preserves the project link and board ID across a Wi-Fi repair code", async () => {
    const repair = await req(`/api/board-instances/${projectBoardId}/regenerate-pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, operation: "wifi_repair" }),
    });
    expect(repair.status).toBe(200);
    const body = (await repair.json()) as {
      pairingCode: string;
      operation: string;
      boardInstanceId: string;
    };
    expect(body.boardInstanceId).toBe(projectBoardId);
    // The board is already paired, so this is a repair, not an initial pair.
    expect(body.operation).toBe("wifi_repair");

    const projectRes = await req(`/api/projects/${projectId}`);
    const project = (await projectRes.json()) as {
      project: { board_instance_id: string };
    };
    expect(project.project.board_instance_id).toBe(projectBoardId);
  });

  it("reuses the project's single board when the project has no board yet", async () => {
    const draftRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ templateSlug: "attendly", name: "Draft Desk", timezone: "UTC" }),
    });
    expect(draftRes.status).toBe(201);
    const draft = (await draftRes.json()) as { project: { id: string } };

    // No board chosen yet: pairing must fail cleanly, not create a record.
    const refused = await req(`/api/projects/${draft.project.id}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "primary" }),
    });
    expect(refused.status).toBe(400);

    await req(`/api/projects/${draft.project.id}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupStep: 3,
        boardProfileId: s3DevkitId,
        displayType: "ssd1306_oled",
      }),
    });
    const wizardRes = await req(`/api/projects/${draft.project.id}`);
    const wizardProject = (await wizardRes.json()) as {
      project: { board_instance_id: string };
    };
    const firstCode = await req(`/api/projects/${draft.project.id}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "primary" }),
    });
    expect(firstCode.status).toBe(200);
    const firstBody = (await firstCode.json()) as { boardInstanceId: string };
    expect(firstBody.boardInstanceId).toBe(wizardProject.project.board_instance_id);

    const secondCode = await req(`/api/projects/${draft.project.id}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "primary" }),
    });
    const secondBody = (await secondCode.json()) as { boardInstanceId: string };
    expect(secondBody.boardInstanceId).toBe(firstBody.boardInstanceId);
  });

  it("accepts the legacy `boot_button` confirmation token an older image still sends", async () => {
    /* The Access image used to persist `confirm_method = "boot_button"` and post
     * it verbatim. The Worker enum had no such member, so the *whole* request
     * failed schema validation with a generic 400 and the board could never
     * finish pairing after the physical button press. New firmware normalises
     * the token itself; the Worker must still accept an already-flashed board. */
    const issued = await issueProjectCode();
    const res = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: issued.code,
        macAddress: "AA:BB:CC:00:11:57",
        identityKey: "access-identity-key-legacy-boot-button-01",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        physicalConfirmed: true,
        physicalConfirmationMethod: "boot_button",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { board_instance_id: string };
    expect(body.board_instance_id).toBeTruthy();

    /* An unknown token is still refused: the alias table widens the accepted
     * vocabulary, it does not turn validation off. */
    const unknown = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: "000000",
        macAddress: "AA:BB:CC:00:11:58",
        physicalConfirmed: true,
        physicalConfirmationMethod: "telepathy",
      }),
    });
    expect(unknown.status).toBe(400);
    const unknownBody = (await unknown.json()) as { error: string };
    expect(unknownBody.error).toBeTruthy();
  });
});
