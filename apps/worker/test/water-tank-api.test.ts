import { afterAll, describe, expect, it } from "vitest";
import type { WorkerBindings } from "../src/config/env";
import { createWorkerApp } from "../src/index";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";
import { seedInstalledFirmwareWithDrivers } from "./helpers/firmware-fixture";
import { sessionAfterRegister } from "./helpers/http";

describe("HC-SR04 water tank authenticated sensor lifecycle", () => {
  let db: PgliteHarness;
  const emqxMock = createMockEmqxFetch();
  const env: WorkerBindings = {
    SUPABASE_URL: "https://tank-test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service-role-key-secret",
    EMQX_API_BASE: "https://mock.emqx.cloud:8443/api/v5",
    EMQX_APP_ID: "app-id", EMQX_APP_SECRET: "app-secret",
    EMQX_BROKER_HOST: "mock.emqx.cloud", EMQX_TLS_PORT: "8883",
    FIRMWARE_BUCKET: createMockR2Bucket(),
  };
  let app: ReturnType<typeof createWorkerApp>;

  afterAll(async () => { await db?.close(); });

  it("scopes HC-SR04 by account/board, persists calibration through restarts, recalibrates and rejects invalid distance", async () => {
    db = await createPglitePostgrest();
    app = createWorkerApp({ dbFetch: db.fetch, emqxFetch: emqxMock.fetch });
    const req = (path: string, init?: RequestInit) => app.fetch(new Request(`https://homecore.local${path}`, init), env);

    const register = await req("/api/auth/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "tank-owner@example.com", password: "Password123!", fullName: "Tank Owner", accountName: "Tank Home" }),
    });
    expect(register.status).toBe(201);
    const cookie = await sessionAfterRegister(register, db.pg);
    const homeResult = await req("/api/homes", { headers: { Cookie: cookie } });
    const home = ((await homeResult.json()) as { homes: Array<{ id: string }> }).homes[0]!;
    const catalog = await req("/api/board-library/catalog", { headers: { Cookie: cookie } });
    const boards = (await catalog.json()) as { boards: Array<{ id: string; slug: string }> };
    const board = boards.boards.find((candidate) => candidate.slug === "esp32-s3-devkitc-1-n16r8")!;
    const created = await req("/api/board-instances", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "Tank S3", homeId: home.id, boardProfileId: board.id }),
    });
    const { controller, pairingCode } = await created.json() as { controller: { id: string }; pairingCode: string };
    const paired = await req("/api/device/pair", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode, macAddress: "AA:BB:CC:DD:EE:81", firmwareVersion: "1.5.0", boardSlug: board.slug, chipVariant: "esp32s3", flashSizeMb: 16, psramSizeMb: 8 }),
    });
    const { device_api_token: deviceToken } = await paired.json() as { device_api_token: string };
    const firmware = await seedInstalledFirmwareWithDrivers({
      pg: db.pg, boardInstanceId: controller.id, boardId: board.id, boardSlug: board.slug,
      chipFamily: "esp32s3", version: "1.5.0", driverIds: ["hc_sr04"],
    });
    await db.pg.query("UPDATE public.board_instances SET installed_firmware_release_id = $1, firmware_version = '1.5.0' WHERE id = $2", [firmware.releaseId, controller.id]);

    const tankConfig = {
      automaticMode: true, shape: "rectangular", capacityLiters: 2000,
      internalHeightMm: 2000, internalLengthMm: 1000, internalWidthMm: 1000, mountingOffsetMm: 0,
      alertsEnabled: false, lowWaterThresholdPct: 20, highWaterThresholdPct: 90,
    };
    const sensorResponse = await req("/api/sensors", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "Roof tank", sensorType: "distance_hc_sr04", boardInstanceId: controller.id,
        gpioPin: 6, driverId: "hc_sr04", model: "HC-SR04",
        resources: { driverId: "hc_sr04", model: "HC-SR04", pins: { gpio_out: 6, gpio_in: 7 }, waterTank: tankConfig },
      }),
    });
    expect(sensorResponse.status).toBe(201);
    const { sensor } = await sensorResponse.json() as { sensor: { id: string; unit: string } };
    expect(sensor.unit).toBe("mm");
    const profile = await db.pg.query<{ tank_config: Record<string, unknown>; calibration: Record<string, unknown> }>("SELECT tank_config, calibration FROM public.water_tank_calibrations WHERE sensor_id = $1", [sensor.id]);
    expect(profile.rows[0]?.tank_config.shape).toBe("rectangular");
    expect(profile.rows[0]?.calibration.status).toBe("learning");

    const send = async (distance: number, driverId = "hc_sr04") => req("/api/device/telemetry", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${deviceToken}` },
      body: JSON.stringify({ sensors: [{ sensorId: sensor.id, value: distance, unit: "mm", driverId, status: "ok" }] }),
    });
    for (let i = 0; i < 9; i++) expect((await send(3000)).status).toBe(200);
    for (let i = 0; i < 9; i++) expect((await send(2000)).status).toBe(200);
    let stored = await db.pg.query<{ calibration: Record<string, unknown> }>("SELECT calibration FROM public.water_tank_calibrations WHERE sensor_id = $1", [sensor.id]);
    expect(stored.rows[0]?.calibration.status).toBe("provisional");
    app = createWorkerApp({ dbFetch: db.fetch, emqxFetch: emqxMock.fetch });
    await send(2000);
    stored = await db.pg.query<{ calibration: Record<string, unknown> }>("SELECT calibration FROM public.water_tank_calibrations WHERE sensor_id = $1", [sensor.id]);
    expect(stored.rows[0]?.calibration.stableSamples).toBeGreaterThan(0);

    const sensorList = await req("/api/sensors", { headers: { Cookie: cookie } });
    const tankItem = ((await sensorList.json()) as { sensors: Array<{ id: string; last_raw_payload: Record<string, unknown> }> }).sensors.find((item) => item.id === sensor.id)!;
    const derived = tankItem.last_raw_payload.water_tank as Record<string, unknown>;
    expect(typeof derived.levelPct).toBe("number");
    expect(typeof derived.volumeLiters).toBe("number");
    expect(derived.relativeEstimate).toBe(true);

    const invalid = await send(6000);
    expect(invalid.status).toBe(200);
    const invalidRow = await db.pg.query<{ is_online: boolean; last_value: number; last_raw_payload: Record<string, unknown> }>("SELECT is_online,last_value,last_raw_payload FROM public.sensors WHERE id = $1", [sensor.id]);
    expect(invalidRow.rows[0]?.is_online).toBe(false);
    expect(Number(invalidRow.rows[0]?.last_value)).toBe(2000);
    expect((invalidRow.rows[0]?.last_raw_payload.last_error as string)).toMatch(/outside valid range/);

    const recalibrated = await req(`/api/sensors/${sensor.id}/water-tank/recalibrate`, { method: "POST", headers: { Cookie: cookie } });
    expect(recalibrated.status).toBe(200);
    stored = await db.pg.query<{ calibration: Record<string, unknown> }>("SELECT calibration FROM public.water_tank_calibrations WHERE sensor_id = $1", [sensor.id]);
    expect(stored.rows[0]?.calibration.status).toBe("learning");

    // Tenant mismatch cannot reveal or reset another account's profile.
    const wrongOwner = await req(`/api/sensors/${sensor.id}/water-tank/recalibrate`, { method: "POST", headers: { "Content-Type": "application/json" } });
    expect(wrongOwner.status).toBe(401);
  }, 15_000);
});
