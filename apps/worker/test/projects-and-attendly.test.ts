import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerBindings } from "../src/config/env";
import { createWorkerApp } from "../src/index";
import { extractCookie, sessionAfterRegister } from "./helpers/http";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

describe("Projects Platform & Attendly (HomecoreOS-Access) End-to-End", () => {
  let dbHarness: PgliteHarness;
  let emqxMock: ReturnType<typeof createMockEmqxFetch>;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;

  let ownerCookie: string;
  let accountId: string;
  let catalogBoards: Array<{ id: string; slug: string; chip_family: string }>;
  let esp32DevkitId: string;
  let s3DevkitId: string;
  let xiaoS3Id: string;
  let esp8266Id: string;

  let projectId: string;
  let primaryBoardId: string;
  let primaryDeviceToken: string;

  let aliceId: string;
  let tanvirId: string;
  let aliceCardId: string;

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
          email: "attendly-admin@example.com",
          password: "Password123!",
          fullName: "Attendly Admin",
          accountName: "Acme Operations",
        }),
      }),
      env
    );
    expect(regRes.status).toBe(201);
    ownerCookie = await sessionAfterRegister(regRes, dbHarness.pg);

    const meRes = await app.fetch(
      new Request("https://homecore.local/api/auth/me", {
        headers: { Cookie: ownerCookie },
      }),
      env
    );
    const me = (await meRes.json()) as { account: { id: string } };
    accountId = me.account.id;

    const boardsRes = await app.fetch(
      new Request("https://homecore.local/api/board-library/catalog", {
        headers: { Cookie: ownerCookie },
      }),
      env
    );
    const body = (await boardsRes.json()) as {
      boards: Array<{ id: string; slug: string; chip_family: string }>;
    };
    catalogBoards = body.boards;

    esp32DevkitId = catalogBoards.find((b) => b.slug === "esp32-devkitc-v4")!.id;
    s3DevkitId = catalogBoards.find((b) => b.slug === "esp32-s3-devkitc-1-n16r8")!.id;
    xiaoS3Id = catalogBoards.find((b) => b.slug === "seeed-xiao-esp32s3")!.id;
    esp8266Id = catalogBoards.find((b) => b.slug === "nodemcu-esp8266")!.id;
    /* The deprecated ESP32-H2 is not offered by the catalog any more, so there
     * is no id to try; the admin view keeps the row for history. */
  });

  afterAll(async () => {
    await dbHarness.close();
  });

  function req(path: string, init?: RequestInit): Promise<Response> {
    return Promise.resolve(app.fetch(new Request(`https://homecore.local${path}`, init), env));
  }

  it("exposes Attendly template with its compatible Wi-Fi ESP32 boards and excludes ESP8266", async () => {
    const res = await req("/api/projects/templates/attendly", {
      headers: { Cookie: ownerCookie },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      template: { slug: string; firmware: { firmwareFamily: string } };
      compatibleBoards: Array<{ boardSpec: { slug: string } }>;
      incompatibleBoards: Array<{ boardSpec: { slug: string }; reasons: string[] }>;
    };

    expect(data.template.slug).toBe("attendly");
    expect(data.template.firmware.firmwareFamily).toBe("homecoreos-access");
    expect(data.compatibleBoards.length).toBeGreaterThanOrEqual(11);

    const incompatibleSlugs = data.incompatibleBoards.map((b) => b.boardSpec.slug);
    expect(incompatibleSlugs).toContain("nodemcu-esp8266");
    /* Neither list may mention the deprecated ESP32-H2: it cannot be chosen at
     * all, so it is neither compatible nor "incompatible but selectable". */
    const allSlugs = [
      ...data.compatibleBoards.map((b) => b.boardSpec.slug),
      ...incompatibleSlugs,
    ];
    expect(allSlugs).not.toContain("esp32-h2-devkitm-1");

    // Attempting to create an Attendly project on ESP8266 must fail with 400
    for (const badId of [esp8266Id]) {
      const badRes = await req("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({
          templateSlug: "attendly",
          name: "Invalid Board Attempt",
          boardProfileId: badId,
        }),
      });
      expect(badRes.status).toBe(400);
    }
  });

  it("supports resumable 7-step wizard, pin conflict validation, firmware family isolation, and setup completion", async () => {
    // Step 1: Create draft project
    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        templateSlug: "attendly",
        name: "HQ Front Desk Attendly",
        description: "Main lobby attendance terminal",
        locationLabel: "Lobby Entrance",
        timezone: "UTC",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      project: { id: string; status: string; setup_step: number };
    };
    projectId = created.project.id;
    expect(created.project.status).toBe("setup_in_progress");
    expect(created.project.setup_step).toBe(1);

    // Step 2: Select ESP32 DevKit V1 (which has input-only pins 34/35/36/39)
    const step2Res = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 3,
        boardProfileId: esp32DevkitId,
        displayType: "ssd1306_oled",
      }),
    });
    expect(step2Res.status).toBe(200);
    const step2Data = (await step2Res.json()) as {
      project: { board_instance_id: string; pin_config: Record<string, number | null> };
      pinValidation: { valid: boolean };
      wiringPlan: { valid: boolean; connections: unknown[] };
    };
    expect(step2Data.pinValidation.valid).toBe(true);
    expect(step2Data.wiringPlan.valid).toBe(true);
    expect(step2Data.wiringPlan.connections.length).toBeGreaterThanOrEqual(8);
    primaryBoardId = step2Data.project.board_instance_id;
    expect(primaryBoardId).toBeTruthy();

    // Project boards must NOT appear in default Smart-Home My Boards list
    const smartBoardsRes = await req("/api/board-instances", {
      headers: { Cookie: ownerCookie },
    });
    const smartBoards = (await smartBoardsRes.json()) as {
      controllers: Array<{ id: string }>;
    };
    expect(smartBoards.controllers.some((c) => c.id === primaryBoardId)).toBe(false);

    // Step 3 Validation: Reject assigning input-only GPIO34 to output role rc522_rst
    const badPinRes = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        pinConfig: {
          ...step2Data.project.pin_config,
          rc522_rst: 34,
        },
      }),
    });
    expect(badPinRes.status).toBe(400);

    // Switch to ESP32-S3-DevKitC-1 before pairing and save checklist state
    const switchS3Res = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 5,
        boardProfileId: s3DevkitId,
        displayType: "ssd1306_oled",
        componentChecklist: { rc522: "available", buzzer: "available" },
        assemblyChecklist: { power_rails: true, spi_rc522: true },
      }),
    });
    expect(switchS3Res.status).toBe(200);

    // Step 6: Generate pairing code — verify standard "homecoreos" firmware is REJECTED
    const badCodeRes = await req(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ target: "primary" }),
    });
    const badCode = (await badCodeRes.json()) as { code: string };

    const wrongFamilyPair = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: badCode.code,
        macAddress: "AA:11:22:33:44:01",
        firmwareFamily: "homecoreos",
        firmwareVersion: "1.4.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
      }),
    });
    expect(wrongFamilyPair.status).toBe(400);

    // Issue fresh code and pair with genuine "homecoreos-access" firmware
    const goodCodeRes = await req(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ target: "primary" }),
    });
    const goodCode = (await goodCodeRes.json()) as { code: string };

    const pairRes = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: goodCode.code,
        macAddress: "AA:11:22:33:44:02",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        flashSizeMb: 16,
        psramSizeMb: 8,
      }),
    });
    expect(pairRes.status).toBe(200);
    const paired = (await pairRes.json()) as {
      device_api_token: string;
      config: {
        project?: {
          projectId: string;
          slug: string;
          displayType: string;
          pins: Record<string, number | null>;
        };
      };
    };
    primaryDeviceToken = paired.device_api_token;
    expect(paired.config.project?.projectId).toBe(projectId);
    expect(paired.config.project?.slug).toBe("attendly");
    expect(paired.config.project?.displayType).toBe("ssd1306_oled");

    // Step 7: Hardware self-test + Complete Setup
    const hwReqRes = await req(`/api/projects/${projectId}/hardware-test`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    expect(hwReqRes.status).toBe(200);
    const hwReq = (await hwReqRes.json()) as { requestId: string };

    const hwAckRes = await req("/api/device/project/hardware-test-ack", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        requestId: hwReq.requestId,
        configured: true,
        rc522Ok: true,
        rc522VersionHex: "0x92",
        buzzerOk: true,
        displayOk: true,
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
      }),
    });
    expect(hwAckRes.status).toBe(200);

    const completeRes = await req(`/api/projects/${projectId}/complete-setup`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as {
      project: { status: string; setup_step: number; hardware_test_status: string };
    };
    expect(completed.project.status).toBe("active");
    expect(completed.project.setup_step).toBe(7);
    expect(completed.project.hardware_test_status).toBe("passed");
  });

  it("enforces strict OTA firmware family separation between HomecoreOS and HomecoreOS-Access", async () => {
    // Seed one published HomecoreOS release and one published HomecoreOS-Access release
    await dbHarness.pg.exec(`
      INSERT INTO public.firmware_releases (
        id, name, version, channel, chip_family, firmware_family, project_template_slug,
        target_board_slug, compatible_board_slugs, partition_scheme, psram_mode, flash_size_mb,
        ota_available, usb_available, status, published_at
      ) VALUES
      (
        'f1111111-1111-4111-8111-111111111111',
        'HomecoreOS Smart Controller', '2.0.0', 'stable', 'esp32s3', 'homecoreos', NULL,
        'esp32-s3-devkitc-1-n16r8', ARRAY['esp32-s3-devkitc-1-n16r8'], 'dual_ota_16mb', 'octal', 16,
        true, true, 'published', now()
      ),
      (
        'f2222222-2222-4222-8222-222222222222',
        'HomecoreOS-Access Attendly', '1.1.0', 'stable', 'esp32s3', 'homecoreos-access', 'attendly',
        'esp32-s3-devkitc-1-n16r8', ARRAY['esp32-s3-devkitc-1-n16r8'], 'dual_ota_16mb', 'octal', 16,
        true, true, 'published', now()
      );
    `);

    // Default /api/firmware/releases only returns standard HomecoreOS builds
    const stdListRes = await req("/api/firmware/releases", {
      headers: { Cookie: ownerCookie },
    });
    const stdList = (await stdListRes.json()) as {
      releases: Array<{ id: string; firmware_family: string }>;
    };
    expect(stdList.releases.every((r) => r.firmware_family === "homecoreos")).toBe(true);

    // ?firmwareFamily=homecoreos-access only returns HomecoreOS-Access builds
    const accessListRes = await req(
      "/api/firmware/releases?firmwareFamily=homecoreos-access",
      { headers: { Cookie: ownerCookie } }
    );
    const accessList = (await accessListRes.json()) as {
      releases: Array<{ id: string; firmware_family: string }>;
    };
    expect(accessList.releases.length).toBe(1);
    expect(accessList.releases[0]!.firmware_family).toBe("homecoreos-access");

    // Attempting to OTA-push standard HomecoreOS firmware onto our Attendly project board MUST fail!
    const crossOtaRes = await req("/api/firmware/ota/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        boardInstanceId: primaryBoardId,
        releaseId: "f1111111-1111-4111-8111-111111111111",
      }),
    });
    expect(crossOtaRes.status).toBe(400);
  });

  it("manages employees, live RFID enrollment, duplicate-card conflict protection, and lost-card replacement", async () => {
    const emp1Res = await req(`/api/projects/${projectId}/attendly/employees`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        employeeCode: "EMP-001",
        fullName: "Alice Rahman",
        department: "Engineering",
        roleTitle: "Firmware Engineer",
      }),
    });
    expect(emp1Res.status).toBe(201);
    aliceId = ((await emp1Res.json()) as { employee: { id: string } }).employee.id;

    // Duplicate employee code rejected
    const dupEmpRes = await req(`/api/projects/${projectId}/attendly/employees`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        employeeCode: "emp-001",
        fullName: "Duplicate Person",
      }),
    });
    expect(dupEmpRes.status).toBe(409);

    const emp2Res = await req(`/api/projects/${projectId}/attendly/employees`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        employeeCode: "EMP-002",
        fullName: "Tanvir Ahmed",
        department: "Operations",
        roleTitle: "Operations Lead",
      }),
    });
    expect(emp2Res.status).toBe(201);
    tanvirId = ((await emp2Res.json()) as { employee: { id: string } }).employee.id;

    // Start live enrollment for Alice and tap card 04:A1:B2:C3 on the ESP32 reader
    const enrollAliceRes = await req(`/api/projects/${projectId}/attendly/enrollments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ employeeId: aliceId }),
    });
    expect(enrollAliceRes.status).toBe(201);
    const aliceSession = (await enrollAliceRes.json()) as { enrollment: { id: string } };

    const tapAliceRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "boot1-seq1",
        cardUid: "04a1b2c3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    expect(tapAliceRes.status).toBe(200);
    const tapAlice = (await tapAliceRes.json()) as {
      accepted: boolean;
      eventType: string;
      cardUid: string;
      cardId: string;
      buzzerTone: string;
    };
    expect(tapAlice.accepted).toBe(true);
    expect(tapAlice.eventType).toBe("enrolled");
    expect(tapAlice.cardUid).toBe("04:A1:B2:C3");
    expect(tapAlice.buzzerTone).toBe("enrolled");
    aliceCardId = tapAlice.cardId;

    const verifySessionRes = await req(
      `/api/projects/${projectId}/attendly/enrollments/${aliceSession.enrollment.id}`,
      { headers: { Cookie: ownerCookie } }
    );
    const verifiedSession = (await verifySessionRes.json()) as {
      enrollment: { status: string; registered_card_id: string };
    };
    expect(verifiedSession.enrollment.status).toBe("completed");
    expect(verifiedSession.enrollment.registered_card_id).toBe(aliceCardId);

    // Start live enrollment for Tanvir and accidentally tap Alice's card -> must report conflict!
    const enrollTanvirConflict = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ employeeId: tanvirId }),
      }
    );
    expect(enrollTanvirConflict.status).toBe(201);

    const dupTapRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "boot1-seq2",
        cardUid: "04:A1:B2:C3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    const dupTap = (await dupTapRes.json()) as {
      accepted: boolean;
      eventType: string;
      buzzerTone: string;
    };
    expect(dupTap.accepted).toBe(false);
    // Tapping Alice's card while enrolling Tanvir is an ownership conflict, and
    // it is reported as one so the modal can say *who* already holds the badge.
    expect(dupTap.eventType).toBe("rejected_conflict");
    expect(dupTap.buzzerTone).toBe("error_rejected");

    // Register Tanvir's distinct card via manual fallback
    const manualCardRes = await req(`/api/projects/${projectId}/attendly/cards/manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        employeeId: tanvirId,
        cardUid: "99:88:77:66",
        cardLabel: "Tanvir Main Badge",
      }),
    });
    expect(manualCardRes.status).toBe(201);
  });

  it("processes authoritative attendance scans, idempotency, debounce, manual adjustments, and CSV export", async () => {
    // Lower minCheckoutIntervalMinutes & scanDebounceSeconds so we can test check-in, debounce, and check-out cleanly
    await req(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        settings: {
          minCheckoutIntervalMinutes: 0,
          scanDebounceSeconds: 60,
        },
      }),
    });

    // 1. Unregistered card scan -> rejected_unregistered
    const unknownScanRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "scan-unknown-1",
        cardUid: "DE:AD:BE:EF",
        firmwareFamily: "homecoreos-access",
      }),
    });
    const unknownScan = (await unknownScanRes.json()) as {
      accepted: boolean;
      eventType: string;
    };
    expect(unknownScan.accepted).toBe(false);
    expect(unknownScan.eventType).toBe("rejected_unregistered");

    // Clear last_scanned_at / enrollment timestamp window by backdating the enrollment event 5 minutes
    await dbHarness.pg.exec(`
      UPDATE public.project_attendance_events
      SET server_received_at = now() - interval '5 minutes'
      WHERE project_id = '${projectId}';
    `);

    // A database write failure must never be reported to the reader as a successful scan.
    await dbHarness.pg.exec(`
      CREATE FUNCTION public.test_reject_attendance_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated attendance write failure'; END $$;
      CREATE TRIGGER test_reject_attendance_write BEFORE INSERT ON public.project_attendance_records
      FOR EACH ROW EXECUTE FUNCTION public.test_reject_attendance_write();
    `);
    try {
      const failedSave = await req("/api/device/project/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${primaryDeviceToken}` },
        body: JSON.stringify({ eventId: "scan-write-failure", cardUid: "04:A1:B2:C3", firmwareFamily: "homecoreos-access" }),
      });
      expect(failedSave.status).toBe(503);
      expect((await failedSave.json()) as { accepted?: boolean }).not.toHaveProperty("accepted", true);
    } finally {
      await dbHarness.pg.exec(`DROP TRIGGER test_reject_attendance_write ON public.project_attendance_records; DROP FUNCTION public.test_reject_attendance_write();`);
    }

    // 2. Alice checks in!
    const checkInRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "scan-alice-in-1",
        cardUid: "04:A1:B2:C3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    expect(checkInRes.status).toBe(200);
    const checkIn = (await checkInRes.json()) as {
      accepted: boolean;
      eventType: string;
      employeeName: string;
    };
    expect(checkIn.accepted).toBe(true);
    expect(["check_in", "late_check_in"]).toContain(checkIn.eventType);
    expect(checkIn.employeeName).toBe("Alice Rahman");

    // 3. Exact same eventId replayed -> idempotentReplay: true, no duplicate row!
    const replayRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "scan-alice-in-1",
        cardUid: "04:A1:B2:C3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    const replay = (await replayRes.json()) as { idempotentReplay?: boolean };
    expect(replay.idempotentReplay).toBe(true);

    // 4. Different eventId immediately afterward -> duplicate_debounced!
    const debounceRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "scan-alice-rapid-2",
        cardUid: "04:A1:B2:C3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    const debounced = (await debounceRes.json()) as {
      accepted: boolean;
      eventType: string;
    };
    expect(debounced.accepted).toBe(false);
    expect(debounced.eventType).toBe("duplicate_debounced");

    // 5. Simulate 2 hours later -> Alice checks out!
    await dbHarness.pg.exec(`
      UPDATE public.project_attendance_events
      SET server_received_at = now() - interval '2 hours'
      WHERE project_id = '${projectId}' AND event_id = 'scan-alice-in-1';
      UPDATE public.project_attendance_records
      SET first_check_in_at = now() - interval '2 hours'
      WHERE project_id = '${projectId}' AND employee_id = '${aliceId}';
    `);

    const checkOutRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "scan-alice-out-3",
        cardUid: "04:A1:B2:C3",
        firmwareFamily: "homecoreos-access",
      }),
    });
    const checkOut = (await checkOutRes.json()) as {
      accepted: boolean;
      eventType: string;
      dailyStatus: string;
    };
    expect(checkOut.accepted).toBe(true);
    expect(checkOut.eventType).toBe("check_out");
    expect(checkOut.dailyStatus).toBe("checked_out");

    // 6. Admin manual adjustment for Tanvir with audit log
    const overviewRes = await req(`/api/projects/${projectId}/attendly/overview`, {
      headers: { Cookie: ownerCookie },
    });
    const overview = (await overviewRes.json()) as { localDate: string };

    const adjustRes = await req(`/api/projects/${projectId}/attendly/records/adjust`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        employeeId: tanvirId,
        attendanceDate: overview.localDate,
        status: "present",
        workedMinutes: 480,
        reason: "Off-site client installation visit verified by manager",
      }),
    });
    expect(adjustRes.status).toBe(200);

    // 7. Export CSV report and verify both employees and audit notes appear
    const csvRes = await req(
      `/api/projects/${projectId}/attendly/reports/export?from=${overview.localDate}&to=${overview.localDate}&format=csv`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("Content-Type")).toContain("text/csv");
    const csvText = await csvRes.text();
    expect(csvText).toContain("Alice Rahman");
    expect(csvText).toContain("Tanvir Ahmed");
    expect(csvText).toContain("Off-site client installation visit");
  });

  it("serves the Attendance Explorer with server-side search, pagination, date filtering, summary and PDF/CSV export", async () => {
    // 1. Seed a large roster (60 more employees) — the Explorer must never
    //    hand the browser more than one page of it. Cleaned up at the end so
    //    later tests keep seeing the original two-person roster.
    let exp60Id = "";
    for (let i = 1; i <= 60; i++) {
      const code = `EXP-${String(i).padStart(3, "0")}`;
      const res = await req(`/api/projects/${projectId}/attendly/employees`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({
          employeeCode: code,
          fullName: `Explorer User ${String(i).padStart(3, "0")}`,
          department: i === 7 ? "QA-Zebra" : "Operations",
        }),
      });
      expect(res.status).toBe(201);
      if (i === 60) {
        exp60Id = ((await res.json()) as { employee: { id: string } }).employee.id;
      }
    }

    // 2. Server-side search: exact total, capped page, matching rows only.
    const searchRes = await req(
      `/api/projects/${projectId}/attendly/employees/search?q=Explorer%20User&limit=10`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      employees: Array<{ employee_code: string; full_name: string }>;
      total: number;
    };
    expect(searchBody.total).toBe(60);
    expect(searchBody.employees).toHaveLength(10);
    expect(searchBody.employees.every((e) => e.full_name.includes("Explorer User"))).toBe(true);

    // Pagination: the next page is disjoint from the first.
    const page2Res = await req(
      `/api/projects/${projectId}/attendly/employees/search?q=Explorer%20User&limit=10&offset=10`,
      { headers: { Cookie: ownerCookie } }
    );
    const page2 = (await page2Res.json()) as {
      employees: Array<{ employee_code: string }>;
    };
    const page1Codes = new Set(searchBody.employees.map((e) => e.employee_code));
    expect(page2.employees).toHaveLength(10);
    expect(page2.employees.some((e) => page1Codes.has(e.employee_code))).toBe(false);

    // Department search (and the RFID path below) hits the same query builder.
    const deptRes = await req(
      `/api/projects/${projectId}/attendly/employees/search?q=QA-Zebra`,
      { headers: { Cookie: ownerCookie } }
    );
    const deptBody = (await deptRes.json()) as {
      employees: Array<{ employee_code: string }>;
      total: number;
    };
    expect(deptBody.total).toBe(1);
    expect(deptBody.employees[0]?.employee_code).toBe("EXP-007");

    // RFID card UID search: a card registered for EXP-060 matches her UID
    // (Alice already holds the roster's one active card — the table allows a
    // single active card per employee).
    await dbHarness.pg.query(
      `INSERT INTO public.project_rfid_cards (account_id, project_id, employee_id, card_uid, card_label)
       VALUES ($1, $2, $3, $4, $5)`,
      [accountId, projectId, exp60Id, "FEEDFACE01", "Explorer RFID"]
    );
    const rfidRes = await req(
      `/api/projects/${projectId}/attendly/employees/search?q=FEEDFACE`,
      { headers: { Cookie: ownerCookie } }
    );
    const rfidBody = (await rfidRes.json()) as {
      employees: Array<{ employee_code: string }>;
      total: number;
    };
    expect(rfidBody.total).toBe(1);
    expect(rfidBody.employees[0]?.employee_code).toBe("EXP-060");

    // 3. Explorer: server-side date range + employee page (max 93-day range).
    const explorerRes = await req(
      `/api/projects/${projectId}/attendly/explorer?from=2026-11-02&to=2026-11-06&limit=5`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(explorerRes.status).toBe(200);
    const explorerBody = (await explorerRes.json()) as {
      rows: Array<{ date: string; employee_id: string; status: string }>;
      employees: Array<{ id: string }>;
      totalEmployees: number;
      from: string;
      to: string;
    };
    expect(explorerBody.totalEmployees).toBeGreaterThanOrEqual(62);
    expect(explorerBody.employees).toHaveLength(5);
    expect(explorerBody.from).toBe("2026-11-02");
    expect(explorerBody.to).toBe("2026-11-06");
    // Every synthesised row stays inside the requested range and page.
    const pageIds = new Set(explorerBody.employees.map((e) => e.id));
    expect(explorerBody.rows.length).toBeGreaterThan(0);
    for (const row of explorerBody.rows) {
      expect(row.date >= "2026-11-02" && row.date <= "2026-11-06").toBe(true);
      expect(pageIds.has(row.employee_id)).toBe(true);
    }

    // Range over 93 days is refused — nothing large can be pulled by accident.
    const tooWide = await req(
      `/api/projects/${projectId}/attendly/explorer?from=2026-01-01&to=2026-12-01`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(tooWide.status).toBe(400);

    // Status filter is applied server-side.
    const absentRes = await req(
      `/api/projects/${projectId}/attendly/explorer?from=2026-11-02&to=2026-11-06&status=absent&limit=5`,
      { headers: { Cookie: ownerCookie } }
    );
    const absentBody = (await absentRes.json()) as {
      rows: Array<{ status: string }>;
    };
    expect(absentBody.rows.length).toBeGreaterThan(0);
    expect(absentBody.rows.every((r) => r.status === "absent")).toBe(true);

    // 4. Individual summary: identification + aggregates for the range only.
    const summaryRes = await req(
      `/api/projects/${projectId}/attendly/employees/${aliceId}/summary?from=2026-11-02&to=2026-11-06`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(summaryRes.status).toBe(200);
    const summaryBody = (await summaryRes.json()) as {
      employee: { full_name: string; employee_code: string; card_uid: string | null };
      summary: { presentDays: number; absentDays: number; daysInRange: number };
      rows: Array<{ date: string; employee_id: string }>;
    };
    expect(summaryBody.employee.full_name).toBe("Alice Rahman");
    // Alice's enrolled card from the enrollment test (normalised UID form).
    expect(summaryBody.employee.card_uid?.replace(/:/g, "").toLowerCase()).toBe(
      "04a1b2c3"
    );
    expect(summaryBody.summary.daysInRange).toBe(5);
    expect(summaryBody.rows).toHaveLength(5);
    expect(summaryBody.rows.every((r) => r.employee_id === aliceId)).toBe(true);

    // 5. Individual export: CSV filtered to one employee, and a real PDF.
    const indCsvRes = await req(
      `/api/projects/${projectId}/attendly/reports/export?from=2026-11-02&to=2026-11-06&employeeId=${aliceId}&format=csv`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(indCsvRes.status).toBe(200);
    const indCsv = await indCsvRes.text();
    expect(indCsv).toContain("Alice Rahman");
    expect(indCsv).not.toContain("Explorer User 001");

    const pdfRes = await req(
      `/api/projects/${projectId}/attendly/reports/export?from=2026-11-02&to=2026-11-06&employeeId=${aliceId}&format=pdf`,
      { headers: { Cookie: ownerCookie } }
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("Content-Type")).toBe("application/pdf");
    expect(pdfRes.headers.get("Content-Disposition")).toContain(".pdf");
    const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
    expect(pdfBytes.length).toBeGreaterThan(500);
    const pdfHead = String.fromCharCode(...pdfBytes.slice(0, 8));
    expect(pdfHead.startsWith("%PDF-1.4")).toBe(true);
    const pdfTail = String.fromCharCode(...pdfBytes.slice(-32));
    expect(pdfTail).toContain("%%EOF");

    // 6. Cleanup: restore the original two-person roster for later tests.
    await dbHarness.pg.query(
      `DELETE FROM public.project_rfid_cards WHERE project_id = $1 AND card_uid = $2`,
      [projectId, "FEEDFACE01"]
    );
    await dbHarness.pg.query(
      `DELETE FROM public.project_employees WHERE project_id = $1 AND employee_code LIKE 'EXP-%'`,
      [projectId]
    );
  });

  it("migrates project to a replacement ESP32 board (different model), revokes old board, and preserves all data", async () => {
    // Stage a Seeed Studio XIAO ESP32S3 replacement board (different header & GPIO layout!)
    const startRes = await req(`/api/projects/${projectId}/replace-board/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        newBoardProfileId: xiaoS3Id,
        boardName: "Lobby XIAO S3 Reader",
        reason: "Upgrading enclosure to compact XIAO ESP32S3",
      }),
    });
    expect(startRes.status).toBe(200);
    const staged = (await startRes.json()) as {
      stagingBoard: { id: string };
      pinValidation: { valid: boolean };
      pairingCode: { code: string };
    };
    expect(staged.pinValidation.valid).toBe(true);

    // Pair the replacement XIAO S3 board
    const pairNewRes = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: staged.pairingCode.code,
        macAddress: "CC:DD:EE:FF:00:99",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.1",
        boardSlug: "seeed-xiao-esp32s3",
        chipVariant: "esp32s3",
        flashSizeMb: 8,
        psramSizeMb: 8,
      }),
    });
    expect(pairNewRes.status).toBe(200);
    const newPaired = (await pairNewRes.json()) as { device_api_token: string };

    // Commit board replacement
    const commitRes = await req(`/api/projects/${projectId}/replace-board/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        reason: "Completed physical swap to XIAO ESP32S3",
      }),
    });
    expect(commitRes.status).toBe(200);
    const committed = (await commitRes.json()) as {
      ok: boolean;
      previousBoardRevoked: boolean;
      project: { board_instance_id: string; selected_board_slug: string };
    };
    expect(committed.ok).toBe(true);
    expect(committed.previousBoardRevoked).toBe(true);
    expect(committed.project.board_instance_id).toBe(staged.stagingBoard.id);
    expect(committed.project.selected_board_slug).toBe("seeed-xiao-esp32s3");

    // Old board MUST be rejected immediately if it tries to submit scans!
    const oldBoardScanRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        eventId: "rogue-old-board-scan",
        cardUid: "99:88:77:66",
        firmwareFamily: "homecoreos-access",
      }),
    });
    expect([401, 403]).toContain(oldBoardScanRes.status);

    // New replacement board CAN submit scans seamlessly and all employee/card/attendance data is intact!
    const newBoardScanRes = await req("/api/device/project/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${newPaired.device_api_token}`,
      },
      body: JSON.stringify({
        eventId: "new-xiao-scan-1",
        cardUid: "99:88:77:66",
        firmwareFamily: "homecoreos-access",
      }),
    });
    expect(newBoardScanRes.status).toBe(200);

    const empsAfter = await req(`/api/projects/${projectId}/attendly/employees`, {
      headers: { Cookie: ownerCookie },
    });
    const empsJson = (await empsAfter.json()) as { employees: unknown[] };
    expect(empsJson.employees.length).toBe(2);
  });

  it("enforces strict multi-tenant account isolation across all project & Attendly endpoints", async () => {
    const otherReg = await req("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "outsider@example.com",
        password: "Password123!",
        fullName: "Outsider User",
        accountName: "Other Company",
      }),
    });
    const outsiderCookie = await sessionAfterRegister(otherReg, dbHarness.pg);

    const listOther = await req("/api/projects", {
      headers: { Cookie: outsiderCookie },
    });
    expect(((await listOther.json()) as { projects: unknown[] }).projects.length).toBe(0);

    for (const path of [
      `/api/projects/${projectId}`,
      `/api/projects/${projectId}/attendly/overview`,
      `/api/projects/${projectId}/attendly/records`,
      `/api/projects/${projectId}/attendly/reports/export`,
      `/api/projects/${projectId}/attendly/explorer?from=2026-11-02&to=2026-11-06`,
      `/api/projects/${projectId}/attendly/employees/search?q=a`,
      `/api/projects/${projectId}/attendly/employees/${aliceId}/summary?from=2026-11-02&to=2026-11-06`,
    ]) {
      const res = await req(path, { headers: { Cookie: outsiderCookie } });
      expect(res.status).toBe(404);
    }

    // Outsider cannot PATCH Step 1 wizard state of another account's project
    const outsiderPatch = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: outsiderCookie },
      body: JSON.stringify({ name: "Hijacked Project", setupStep: 2 }),
    });
    expect(outsiderPatch.status).toBe(404);

    // Account ID sanity check
    expect(accountId).toBeTruthy();
  });

  it("persists Step 1 project naming on PATCH /wizard, enforces validation/auth/RBAC, prevents duplicates, and surfaces DB failures", async () => {
    // 1. Initialize a fresh Attendly project (setup_step = 1)
    const beforeListRes = await req("/api/projects", {
      headers: { Cookie: ownerCookie },
    });
    const beforeCount = (
      (await beforeListRes.json()) as { projects: Array<{ id: string }> }
    ).projects.length;

    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        templateSlug: "attendly",
        name: "Attendly",
        timezone: "UTC",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      project: { id: string; name: string; setup_step: number; status: string };
    };
    const step1ProjectId = created.project.id;
    expect(step1ProjectId).toBeTruthy();
    expect(created.project.setup_step).toBe(1);
    expect(created.project.status).toBe("setup_in_progress");

    // Verify no duplicate bypass `/setup` endpoint was invented
    const legacySetupRes = await req(`/api/projects/${step1ProjectId}/setup`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ name: "Should Not Route", setupStep: 2 }),
    });
    expect(legacySetupRes.status).toBe(404);

    // 2. Unauthenticated Step 1 submission -> 401
    const unauthRes = await req(`/api/projects/${step1ProjectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "No Session", setupStep: 2 }),
    });
    expect(unauthRes.status).toBe(401);

    // 3. Viewer staff member cannot update Step 1 setup -> 403
    const addViewerRes = await req("/api/account/staff", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        email: "projects-viewer@example.com",
        fullName: "Projects Viewer",
        password: "ViewerPassword123!",
        role: "viewer",
      }),
    });
    expect(addViewerRes.status).toBe(201);

    const viewerLogin = await req("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "projects-viewer@example.com",
        password: "ViewerPassword123!",
      }),
    });
    expect(viewerLogin.status).toBe(200);
    const viewerCookie = extractCookie(viewerLogin, "hc_user_session");

    const viewerPatch = await req(`/api/projects/${step1ProjectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: viewerCookie },
      body: JSON.stringify({ name: "Viewer Rename", setupStep: 2 }),
    });
    expect(viewerPatch.status).toBe(403);

    // 4. Invalid Step 1 inputs -> 400 with clear error message, DB unchanged
    for (const invalidPayload of [
      { name: "", setupStep: 2 },
      { name: "    ", setupStep: 2 },
      { name: "A".repeat(121), setupStep: 2 },
    ]) {
      const badRes = await req(`/api/projects/${step1ProjectId}/wizard`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify(invalidPayload),
      });
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as { error: string };
      expect(badJson.error).toContain("Project name must be between 1 and 120 characters");
    }

    const badStepRes = await req(`/api/projects/${step1ProjectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ name: "Valid Name", setupStep: 99 }),
    });
    expect(badStepRes.status).toBe(400);

    // 5. Valid Step 1 submission persists trimmed name + setup_step = 2
    const patchRes = await req(`/api/projects/${step1ProjectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ name: "  HQ Main Gate Attendly  ", setupStep: 2 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      project: { id: string; name: string; setup_step: number; status: string };
    };
    expect(patched.project.id).toBe(step1ProjectId);
    expect(patched.project.name).toBe("HQ Main Gate Attendly");
    expect(patched.project.setup_step).toBe(2);
    expect(patched.project.status).toBe("setup_in_progress");

    // 6. Verify real database persistence & resume fetch
    const dbRow = await dbHarness.pg.query<{ id: string; name: string; setup_step: number }>(
      `SELECT id, name, setup_step FROM public.projects WHERE id = $1`,
      [step1ProjectId]
    );
    expect(dbRow.rows).toHaveLength(1);
    expect(dbRow.rows[0]?.name).toBe("HQ Main Gate Attendly");
    expect(dbRow.rows[0]?.setup_step).toBe(2);

    const resumeRes = await req(`/api/projects/${step1ProjectId}`, {
      headers: { Cookie: ownerCookie },
    });
    expect(resumeRes.status).toBe(200);
    const resumed = (await resumeRes.json()) as {
      project: { id: string; name: string; setup_step: number };
    };
    expect(resumed.project.id).toBe(step1ProjectId);
    expect(resumed.project.name).toBe("HQ Main Gate Attendly");
    expect(resumed.project.setup_step).toBe(2);

    // 7. Repeated Step 1 submissions update the same project and never create duplicates
    const repeatPatch = await req(`/api/projects/${step1ProjectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ name: "HQ Main Gate Attendly v2", setupStep: 2 }),
    });
    expect(repeatPatch.status).toBe(200);

    const afterListRes = await req("/api/projects", {
      headers: { Cookie: ownerCookie },
    });
    const afterProjects = (
      (await afterListRes.json()) as { projects: Array<{ id: string; name: string }> }
    ).projects;
    expect(afterProjects.length).toBe(beforeCount + 1);
    expect(afterProjects.find((p) => p.id === step1ProjectId)?.name).toBe(
      "HQ Main Gate Attendly v2"
    );

    // 8. Database write failure returns HTTP 500 instead of silent 200 { project: null }
    await dbHarness.pg.exec(`
      CREATE FUNCTION public.test_reject_project_wizard_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated project setup write failure'; END $$;
      CREATE TRIGGER test_reject_project_wizard_update BEFORE UPDATE ON public.projects
      FOR EACH ROW EXECUTE FUNCTION public.test_reject_project_wizard_update();
    `);
    try {
      const failWriteRes = await req(`/api/projects/${step1ProjectId}/wizard`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ name: "Should Fail Write", setupStep: 2 }),
      });
      expect(failWriteRes.status).toBe(500);
      const failBody = (await failWriteRes.json()) as { error?: string; project?: unknown };
      expect(failBody.error).toBeTruthy();
      expect(failBody.project).toBeUndefined();
    } finally {
      await dbHarness.pg.exec(`
        DROP TRIGGER test_reject_project_wizard_update ON public.projects;
        DROP FUNCTION public.test_reject_project_wizard_update();
      `);
    }
  });

  it("enforces Step 2 boardProfileId persistence, rejects boardless Step 3, migrates legacy pin keys, persists Step 3 edits, and restores full Step 3 resume state", async () => {
    // 1. Create a fresh Attendly draft project on Step 1
    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ templateSlug: "attendly", name: "Step 3 Resume Test" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      project: { id: string; setup_step: number; selected_board_profile_id: string | null };
    };
    const pid = created.project.id;
    expect(created.project.setup_step).toBe(1);
    expect(created.project.selected_board_profile_id).toBeNull();

    // 2. Attempting to jump to setupStep = 3 without a boardProfileId must fail with 400
    const boardlessStep3 = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 3,
        selectedBoardProfileId: esp32DevkitId, // wrong/legacy key must NOT advance to Step 3
      }),
    });
    expect(boardlessStep3.status).toBe(400);

    const dbStillStep1 = await dbHarness.pg.query<{
      setup_step: number;
      selected_board_profile_id: string | null;
    }>(
      `SELECT setup_step, selected_board_profile_id FROM public.projects WHERE id = $1`,
      [pid]
    );
    expect(dbStillStep1.rows[0]?.setup_step).toBe(1);
    expect(dbStillStep1.rows[0]?.selected_board_profile_id).toBeNull();

    // 3. Valid Step 2 submission with boardProfileId persists board profile, slug, instance, assignment, canonical pins & returns boardSpec
    const step2Res = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 3,
        boardProfileId: esp32DevkitId,
        displayType: "none",
      }),
    });
    expect(step2Res.status).toBe(200);
    const step2Body = (await step2Res.json()) as {
      project: {
        selected_board_profile_id: string | null;
        selected_board_slug: string | null;
        board_instance_id: string | null;
        setup_step: number;
        pin_config: Record<string, number | null>;
      };
      boardSpec: { slug: string } | null;
      pinValidation: { valid: boolean } | null;
      wiringPlan: { valid: boolean } | null;
    };
    expect(step2Body.project.selected_board_profile_id).toBe(esp32DevkitId);
    expect(step2Body.project.selected_board_slug).toBe("esp32-devkitc-v4");
    expect(step2Body.project.board_instance_id).toBeTruthy();
    expect(step2Body.project.setup_step).toBe(3);
    expect(step2Body.boardSpec?.slug).toBe("esp32-devkitc-v4");
    expect(step2Body.pinValidation?.valid).toBe(true);
    expect(step2Body.wiringPlan?.valid).toBe(true);
    expect(typeof step2Body.project.pin_config.rc522_sck).toBe("number");
    expect(typeof step2Body.project.pin_config.buzzer).toBe("number");

    // Verify project_board_assignments row was created with matching board profile & slug
    const assignRows = await dbHarness.pg.query<{
      board_profile_id: string;
      board_slug: string;
      status: string;
    }>(
      `SELECT board_profile_id, board_slug, status FROM public.project_board_assignments WHERE project_id = $1`,
      [pid]
    );
    expect(assignRows.rows).toHaveLength(1);
    expect(assignRows.rows[0]?.board_profile_id).toBe(esp32DevkitId);
    expect(assignRows.rows[0]?.board_slug).toBe("esp32-devkitc-v4");

    // 4. Legacy pin keys in PATCH /wizard migrate cleanly to canonical keys and remove obsolete aliases
    const legacyPatchRes = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 3,
        displayType: "ssd1306_oled",
        pinConfig: {
          rfidSck: 18,
          rfidMosi: 23,
          rfidMiso: 19,
          rfidSda: 5,
          rfidRst: 22,
          buzzerPin: 25,
          i2cSda: 21,
          i2cScl: 26,
        },
      }),
    });
    expect(legacyPatchRes.status).toBe(200);
    const legacyPatched = (await legacyPatchRes.json()) as {
      project: { pin_config: Record<string, number | null>; display_type: string };
    };
    expect(legacyPatched.project.display_type).toBe("ssd1306_oled");
    expect(legacyPatched.project.pin_config).toEqual({
      rc522_sck: 18,
      rc522_mosi: 23,
      rc522_miso: 19,
      rc522_cs: 5,
      rc522_rst: 22,
      buzzer: 25,
      display_sda: 21,
      display_scl: 26,
    });
    expect("buzzerPin" in legacyPatched.project.pin_config).toBe(false);

    // 5. Reject pin conflict (assigning buzzer to same GPIO as rc522_cs = 5) and input-only GPIO 34
    const conflictRes = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        pinConfig: { ...legacyPatched.project.pin_config, buzzer: 5 },
      }),
    });
    expect(conflictRes.status).toBe(400);

    const inputOnlyBuzzerRes = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        pinConfig: { ...legacyPatched.project.pin_config, buzzer: 34 },
      }),
    });
    expect(inputOnlyBuzzerRes.status).toBe(400);

    // 6. Resume fetch restores setup_step = 3, boardSpec, custom canonical pin_config, and display_type intact
    const resumeRes = await req(`/api/projects/${pid}`, {
      headers: { Cookie: ownerCookie },
    });
    expect(resumeRes.status).toBe(200);
    const resumed = (await resumeRes.json()) as {
      project: {
        setup_step: number;
        selected_board_profile_id: string | null;
        selected_board_slug: string | null;
        display_type: string;
        pin_config: Record<string, number | null>;
      };
      boardSpec: { slug: string } | null;
      wiringPlan: { valid: boolean } | null;
    };
    expect(resumed.project.setup_step).toBe(3);
    expect(resumed.project.selected_board_profile_id).toBe(esp32DevkitId);
    expect(resumed.project.selected_board_slug).toBe("esp32-devkitc-v4");
    expect(resumed.project.display_type).toBe("ssd1306_oled");
    expect(resumed.project.pin_config.buzzer).toBe(25);
    expect("buzzerPin" in resumed.project.pin_config).toBe(false);
    expect(resumed.boardSpec?.slug).toBe("esp32-devkitc-v4");
    expect(resumed.wiringPlan?.valid).toBe(true);

    // 7. Switching board updates both board_instances and project_board_assignments
    const switchBoardRes = await req(`/api/projects/${pid}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 2,
        boardProfileId: s3DevkitId,
        displayType: "none",
      }),
    });
    expect(switchBoardRes.status).toBe(200);
    const switchedAssign = await dbHarness.pg.query<{
      board_profile_id: string;
      board_slug: string;
    }>(
      `SELECT board_profile_id, board_slug FROM public.project_board_assignments WHERE project_id = $1 AND status = 'provisioning'`,
      [pid]
    );
    expect(switchedAssign.rows[0]?.board_profile_id).toBe(s3DevkitId);
    expect(switchedAssign.rows[0]?.board_slug).toBe("esp32-s3-devkitc-1-n16r8");
  });

  it("keeps project notifications and activity within the project console feed", async () => {
    const projectActivity = `project console activity ${Date.now()}`;
    const homeActivity = `home console activity ${Date.now()}`;
    const projectNotification = `project console alert ${Date.now()}`;
    const homeNotification = `home console alert ${Date.now()}`;

    await dbHarness.pg.query(
      `INSERT INTO public.activity_logs (account_id, board_instance_id, category, action, summary)
       VALUES ($1, $2, 'firmware', 'firmware.project_test', $3),
              ($1, NULL, 'account', 'account.home_test', $4)`,
      [accountId, primaryBoardId, projectActivity, homeActivity]
    );
    await dbHarness.pg.query(
      `INSERT INTO public.notifications
        (scope, account_id, category, event_key, preference_key, severity, title, message, metadata)
       VALUES ('user', $1, 'firmware', 'firmware.install_result', 'firmware_install_results', 'info', $2, $2, $3::jsonb),
              ('user', $1, 'security', 'security.home_test', 'security_events', 'info', $4, $4, '{}'::jsonb)`,
      [accountId, projectNotification, JSON.stringify({ boardInstanceId: primaryBoardId }), homeNotification]
    );

    const projectActivityRes = await req("/api/activity?console=project", {
      headers: { Cookie: ownerCookie },
    });
    const projectActivityBody = (await projectActivityRes.json()) as {
      activity: Array<{ summary: string }>;
    };
    expect(projectActivityBody.activity.some((row) => row.summary === projectActivity)).toBe(true);
    expect(projectActivityBody.activity.some((row) => row.summary === homeActivity)).toBe(false);

    const homeActivityRes = await req("/api/activity?console=home", {
      headers: { Cookie: ownerCookie },
    });
    const homeActivityBody = (await homeActivityRes.json()) as {
      activity: Array<{ summary: string }>;
    };
    expect(homeActivityBody.activity.some((row) => row.summary === homeActivity)).toBe(true);
    expect(homeActivityBody.activity.some((row) => row.summary === projectActivity)).toBe(false);

    const [projectNotificationsRes, homeNotificationsRes] = await Promise.all([
      req("/api/notifications?console=project", { headers: { Cookie: ownerCookie } }),
      req("/api/notifications?console=home", { headers: { Cookie: ownerCookie } }),
    ]);
    const projectNotifications = (await projectNotificationsRes.json()) as {
      notifications: Array<{ title: string }>;
    };
    const homeNotifications = (await homeNotificationsRes.json()) as {
      notifications: Array<{ title: string }>;
    };
    expect(projectNotifications.notifications.some((row) => row.title === projectNotification)).toBe(true);
    expect(projectNotifications.notifications.some((row) => row.title === homeNotification)).toBe(false);
    expect(homeNotifications.notifications.some((row) => row.title === homeNotification)).toBe(true);
    expect(homeNotifications.notifications.some((row) => row.title === projectNotification)).toBe(false);
  });
});
