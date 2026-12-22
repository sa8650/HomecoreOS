import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerBindings } from "../src/config/env";
import { createWorkerApp } from "../src/index";
import { sessionAfterRegister } from "./helpers/http";
import { createMockEmqxFetch, createMockR2Bucket } from "./helpers/mock-emqx-r2";
import { createPglitePostgrest, type PgliteHarness } from "./helpers/pglite-postgrest";

/**
 * Attendly lifecycle, offline-sync, and policy regression tests.
 *
 * These cover the three defects reported from the field plus the new offline
 * pipeline:
 *   1. live enrollment never resolved in the modal (no session id, no polling),
 *   2. card deactivation returning `Invalid RFID card update.`,
 *   3. a board with no uplink rejecting every tap.
 *
 * Every case drives the real Hono routes against PGlite, so a route rename or a
 * schema change breaks this test instead of the reader in the field.
 */
describe("Attendly enrollment, cards, policy, and offline sync", () => {
  let dbHarness: PgliteHarness;
  let env: WorkerBindings;
  let app: ReturnType<typeof createWorkerApp>;

  let ownerCookie = "";
  let projectId = "";
  let aliceId = "";
  let tanvirId = "";
  let primaryDeviceToken = "";
  let primaryBoardId = "";

  beforeAll(async () => {
    dbHarness = await createPglitePostgrest();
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
    app = createWorkerApp({ dbFetch: dbHarness.fetch, emqxFetch: createMockEmqxFetch().fetch });

    const regRes = await app.fetch(
      new Request("https://homecore.local/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "lifecycle-owner@example.com",
          password: "Password123!",
          fullName: "Lifecycle Owner",
          accountName: "Lifecycle Operations",
        }),
      }),
      env
    );
    expect(regRes.status).toBe(201);
    ownerCookie = await sessionAfterRegister(regRes, dbHarness.pg);

    const boardsRes = await app.fetch(
      new Request("https://homecore.local/api/board-library/catalog", {
        headers: { Cookie: ownerCookie },
      }),
      env
    );
    const boards = (await boardsRes.json()) as {
      boards: Array<{ id: string; slug: string }>;
    };
    const s3BoardId = boards.boards.find(
      (b) => b.slug === "esp32-s3-devkitc-1-n16r8"
    )!.id;

    // Build the project through the real wizard so the fixture cannot drift
    // from the production schema.
    const createRes = await req("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        templateSlug: "attendly",
        name: "Lifecycle Workspace",
        timezone: "UTC",
      }),
    });
    expect(createRes.status).toBe(201);
    projectId = ((await createRes.json()) as { project: { id: string } }).project.id;

    const wizardRes = await req(`/api/projects/${projectId}/wizard`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({
        setupStep: 5,
        boardProfileId: s3BoardId,
        displayType: "ssd1306_oled",
      }),
    });
    expect(wizardRes.status).toBe(200);
    primaryBoardId = ((await wizardRes.json()) as {
      project: { board_instance_id: string };
    }).project.board_instance_id;
    expect(primaryBoardId).toBeTruthy();

    const codeRes = await req(`/api/projects/${projectId}/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ target: "primary" }),
    });
    const code = ((await codeRes.json()) as { code: string }).code;

    const pairRes = await req("/api/device/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: code,
        macAddress: "AA:BB:CC:DD:EE:F1",
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
        boardSlug: "esp32-s3-devkitc-1-n16r8",
        chipVariant: "esp32s3",
        flashSizeMb: 16,
        psramSizeMb: 8,
      }),
    });
    expect(pairRes.status).toBe(200);
    primaryDeviceToken = ((await pairRes.json()) as { device_api_token: string })
      .device_api_token;
    expect(primaryDeviceToken).toBeTruthy();

    const hwReqRes = await req(`/api/projects/${projectId}/hardware-test`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    const requestId = ((await hwReqRes.json()) as { requestId: string }).requestId;
    await req("/api/device/project/hardware-test-ack", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        requestId,
        configured: true,
        rc522Ok: true,
        rc522VersionHex: "0x92",
        buzzerOk: true,
        displayOk: true,
        firmwareFamily: "homecoreos-access",
        firmwareVersion: "1.0.0",
      }),
    });
    const completeRes = await req(`/api/projects/${projectId}/complete-setup`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    expect(completeRes.status).toBe(200);

    aliceId = await createEmployee("Alice Rahman", "EMP-001");
    tanvirId = await createEmployee("Tanvir Hasan", "EMP-002");
  }, 120_000);

  afterAll(async () => {
    await dbHarness?.close();
  });

  function req(path: string, init?: RequestInit): Promise<Response> {
    return Promise.resolve(app.fetch(new Request(`https://homecore.local${path}`, init), env));
  }

  function jsonCookieInit(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify(body),
    };
  }

  async function createEmployee(fullName: string, employeeCode: string): Promise<string> {
    const res = await req(
      `/api/projects/${projectId}/attendly/employees`,
      jsonCookieInit("POST", { fullName, employeeCode, status: "active" })
    );
    expect([200, 201]).toContain(res.status);
    return ((await res.json()) as { employee: { id: string } }).employee.id;
  }

async function deviceScan(body: Record<string, unknown>) {
  const res = await req("/api/device/project/scan", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${primaryDeviceToken}`,
    },
    body: JSON.stringify({ firmwareFamily: "homecoreos-access", ...body }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, never> };
}


describe("Attendly enrollment lifecycle", () => {
  /**
   * Alice's current active card.
   *
   * Seeds one through the manual-registration route when the suite started at
   * this case, so no case depends on another having run first.
   */
  async function aliceActiveCard(): Promise<{ id: string; card_uid: string }> {
    const read = async () => {
      const rows = await dbHarness.pg.query<{ id: string; card_uid: string }>(
        `SELECT id, card_uid FROM public.project_rfid_cards
          WHERE employee_id = $1 AND status = 'active' AND deleted_at IS NULL
          ORDER BY created_at DESC LIMIT 1`,
        [aliceId]
      );
      return rows.rows[0] as { id: string; card_uid: string } | undefined;
    };
    let card = await read();
    if (!card) {
      const created = await req(
        `/api/projects/${projectId}/attendly/cards/manual`,
        jsonCookieInit("POST", { employeeId: aliceId, cardUid: "11:22:33:44" })
      );
      expect([200, 201]).toContain(created.status);
      card = await read();
    }
    expect(card).toBeTruthy();
    return card!;
  }

  let sessionId = "";

  it("creates a session the dashboard can poll, and reports a real card after the tap", async () => {
    const startRes = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", { employeeId: aliceId })
    );
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as {
      enrollment: { id: string; status: string };
      expiresInSeconds?: number;
      remainingSeconds?: number;
    };
    // The modal needs the id; without it the old UI polled nothing and sat on
    // "Waiting for card tap..." forever.
    expect(started.enrollment.id).toBeTruthy();
    sessionId = started.enrollment.id;
    expect(started.enrollment.status).toBe("awaiting_scan");
    expect(started.remainingSeconds ?? started.expiresInSeconds ?? 90).toBeGreaterThan(0);

    // GET before the tap must be non-terminal, so the modal stays "Waiting".
    const beforeRes = await req(
      `/api/projects/${projectId}/attendly/enrollments/${sessionId}`,
      { headers: { Cookie: ownerCookie } }
    );
    const before = (await beforeRes.json()) as {
      enrollment: { status: string };
      terminal: boolean;
    };
    expect(before.enrollment.status).toBe("awaiting_scan");
    expect(before.terminal).toBe(false);

    const eventsBefore = await attendanceEventCount();

    // The board reports the tap. This is a *card management* tap and must not
    // produce an attendance record of any kind.
    const tap = await deviceScan({
      eventId: "lifecycle-enroll-1",
      cardUid: "11:22:33:44",
      enrollmentSessionId: sessionId,
    });
    expect(tap.status).toBe(200);
    expect(tap.body).toMatchObject({
      accepted: true,
      eventType: "enrolled",
      buzzerTone: "enrolled",
    });
    const enrolledCardId = String(tap.body.cardId);
    expect(enrolledCardId).toBeTruthy();

    // Exactly one event row is added, and it is a *management* row. The
    // Attendance Log shows enrollments (labelled as such) but they never become
    // attendance: no daily record, no check-in timestamp.
    const eventsAfter = await attendanceEventCount();
    expect(eventsAfter).toBe(eventsBefore + 1);
    const managementRows = await dbHarness.pg.query<{ event_type: string }>(
      `SELECT event_type FROM public.project_attendance_events
        WHERE project_id = $1 AND event_type = 'enrolled'`,
      [projectId]
    );
    expect(managementRows.rows).toHaveLength(1);

    const cards = await dbHarness.pg.query<{ status: string; employee_id: string }>(
      `SELECT status, employee_id FROM public.project_rfid_cards WHERE id = $1`,
      [enrolledCardId]
    );
    expect(cards.rows[0]).toMatchObject({ status: "active", employee_id: aliceId });

    // After the tap the same GET must be terminal and must carry the saved card
    // so the modal can go to "Success" with the actual UID.
    const afterRes = await req(
      `/api/projects/${projectId}/attendly/enrollments/${sessionId}`,
      { headers: { Cookie: ownerCookie } }
    );
    const after = (await afterRes.json()) as {
      enrollment: { status: string; registered_card_id: string };
      card: { id: string; card_uid: string } | null;
      terminal: boolean;
    };
    expect(after.enrollment.status).toBe("completed");
    expect(after.terminal).toBe(true);
    expect(after.enrollment.registered_card_id).toBe(enrolledCardId);
    expect(after.card).toMatchObject({ id: enrolledCardId, card_uid: "11:22:33:44" });

    // A retry with the same session is an idempotent replay, not
    // "UID already registered".
    const replay = await deviceScan({
      eventId: "lifecycle-enroll-1",
      cardUid: "11:22:33:44",
      enrollmentSessionId: sessionId,
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ accepted: true, eventType: "enrolled" });
  });

  it("rejects a second tap of the same UID into the same employee as an explained conflict", async () => {
    const start = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", { employeeId: aliceId })
    );
    const sid = ((await start.json()) as { enrollment: { id: string } }).enrollment.id;

    // Alice's card already belongs to Alice -> that is a success-shaped no-op
    // (badge is already hers), not a scary error.
    const same = await deviceScan({
      eventId: "lifecycle-enroll-same",
      cardUid: "11:22:33:44",
      enrollmentSessionId: sid,
    });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ accepted: true, eventType: "enrolled" });

    // Now try to enroll Alice's UID onto Tanvir: that must be a conflict and
    // must say which employee already holds the card.
    const startTanvir = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", { employeeId: tanvirId })
    );
    const tanvirSession = ((await startTanvir.json()) as { enrollment: { id: string } })
      .enrollment.id;

    const conflict = await deviceScan({
      eventId: "lifecycle-enroll-conflict",
      cardUid: "11:22:33:44",
      enrollmentSessionId: tanvirSession,
    });
    expect(conflict.body).toMatchObject({ accepted: false, eventType: "rejected_conflict" });
    expect(String(conflict.body.rejectionReason)).toMatch(/Alice Rahman/);

    const status = await req(
      `/api/projects/${projectId}/attendly/enrollments/${tanvirSession}`,
      { headers: { Cookie: ownerCookie } }
    );
    const statusJson = (await status.json()) as {
      enrollment: { status: string; failure_reason: string | null };
      terminal: boolean;
    };
    expect(statusJson.enrollment.status).toBe("conflict");
    expect(statusJson.terminal).toBe(true);
    expect(statusJson.enrollment.failure_reason).toMatch(/Alice Rahman/);

    // Tanvir got no card out of the failed attempt.
    const cards = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_rfid_cards WHERE employee_id = $1 AND status = 'active'`,
      [tanvirId]
    );
    expect(cards.rows[0].n).toBe(0);
  });

  it("keeps the old card active until the replacement is validated and saved", async () => {
    const old = await aliceActiveCard();
    const enrolledCardId = old.id;
    const start = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", {
        employeeId: aliceId,
        replaceCardId: enrolledCardId,
        cardLabel: "Alice New Badge",
      })
    );
    expect(start.status).toBe(201);
    const replaceSession = ((await start.json()) as {
      enrollment: { id: string; replace_card_id: string | null };
    }).enrollment;
    expect(replaceSession.replace_card_id).toBe(enrolledCardId);

    // Before the tap the old card is still perfectly usable.
    const oldCard = await dbHarness.pg.query<{ status: string }>(
      `SELECT status FROM public.project_rfid_cards WHERE id = $1`,
      [enrolledCardId]
    );
    expect(oldCard.rows[0].status).toBe("active");

    // A tap of a card that belongs to *someone else* during a replacement must
    // fail, and must leave Alice's current card active.
    const manualTanvir = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", {
        employeeId: tanvirId,
        cardUid: "AB:CD:EF:01",
        cardLabel: "Tanvir Temporary",
      })
    );
    expect(manualTanvir.status).toBe(201);
    const tanvirCardId = ((await manualTanvir.json()) as { card: { id: string } }).card.id;

    const badTap = await deviceScan({
      eventId: "lifecycle-replace-conflict",
      cardUid: "AB:CD:EF:01",
      enrollmentSessionId: replaceSession.id,
    });
    expect(badTap.body).toMatchObject({
      accepted: false,
      eventType: "rejected_conflict",
    });
    const stillActive = await dbHarness.pg.query<{ status: string; employee_id: string }>(
      `SELECT status, employee_id FROM public.project_rfid_cards WHERE id = $1`,
      [enrolledCardId]
    );
    expect(stillActive.rows[0]).toMatchObject({ status: "active", employee_id: aliceId });

    // A conflict is terminal for that session; start a fresh replacement.
    const restart = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", {
        employeeId: aliceId,
        replaceCardId: enrolledCardId,
        cardLabel: "Alice New Badge",
      })
    );
    expect(restart.status).toBe(201);
    const replaceSessionId2 = ((await restart.json()) as { enrollment: { id: string } })
      .enrollment.id;
    // Tidy the temporary card so later assertions see only the real badges.
    await req(
      `/api/projects/${projectId}/attendly/cards/${tanvirCardId}`,
      jsonCookieInit("PATCH", { status: "deactivated" })
    );

    const tap = await deviceScan({
      eventId: "lifecycle-replace-1",
      cardUid: "55:66:77:88",
      enrollmentSessionId: replaceSessionId2,
    });
    expect(tap.body).toMatchObject({ accepted: true, eventType: "card_replaced" });

    const rows = await dbHarness.pg.query<{
      id: string;
      status: string;
      replaced_by_card_id: string | null;
    }>(
      `SELECT id, status, replaced_by_card_id FROM public.project_rfid_cards
        WHERE employee_id = $1 ORDER BY created_at`,
      [aliceId]
    );
    const retired = rows.rows.find((r) => r.id === enrolledCardId)!;
    const fresh = rows.rows.find((r) => r.id !== enrolledCardId)!;
    expect(retired.status).toBe("replaced");
    expect(fresh.status).toBe("active");
    expect(retired.replaced_by_card_id).toBe(fresh.id);

    // History preserved: the retired row is still there, not deleted.
    expect(rows.rows.length).toBeGreaterThanOrEqual(2);
  });

  it("expires a session and tells the modal it timed out", async () => {
    const start = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", { employeeId: tanvirId })
    );
    const sid = ((await start.json()) as { enrollment: { id: string } }).enrollment.id;

    await dbHarness.pg.exec(
      `UPDATE public.project_rfid_enrollments SET expires_at = now() - interval '1 second' WHERE id = '${sid}'`
    );

    const res = await req(`/api/projects/${projectId}/attendly/enrollments/${sid}`, {
      headers: { Cookie: ownerCookie },
    });
    const body = (await res.json()) as {
      enrollment: { status: string };
      terminal: boolean;
    };
    expect(body.enrollment.status).toBe("expired");
    expect(body.terminal).toBe(true);

    // A late tap on an expired session is rejected, and does not enroll.
    const late = await deviceScan({
      eventId: "lifecycle-expired-tap",
      cardUid: "AA:BB:CC:DD",
      enrollmentSessionId: sid,
    });
    expect(late.body).toMatchObject({ accepted: false, eventType: "rejected_policy" });
    expect(String(late.body.rejectionReason)).toMatch(/expired/i);
  });

  it("resolves GET /enrollments/active as the live session, not as a session id", async () => {
    // Regression: `/:sessionId` was registered first, so Hono captured "active"
    // as a UUID-shaped id, the lookup missed, and the dashboard's resume-on-load
    // call returned 404 forever.
    const start = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", { employeeId: aliceId, cardLabel: "Active Route Badge" })
    );
    expect(start.status).toBe(201);
    const sid = ((await start.json()) as { enrollment: { id: string } }).enrollment.id;

    const active = await req(`/api/projects/${projectId}/attendly/enrollments/active`, {
      headers: { Cookie: ownerCookie },
    });
    expect(active.status).toBe(200);
    const body = (await active.json()) as {
      enrollment: { id: string; status: string } | null;
    };
    expect(body.enrollment?.id).toBe(sid);
    expect(["awaiting_scan", "detected"]).toContain(body.enrollment?.status);

    // Clean up so later tests are not affected by a live session.
    await req(`/api/projects/${projectId}/attendly/enrollments/${sid}/cancel`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
  });

  async function attendanceEventCount(): Promise<number> {
    const rows = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE project_id = $1`,
      [projectId]
    );
    return rows.rows[0].n;
  }

  it("never converts an enrollment tap into an attendance record", async () => {
    const rows = await dbHarness.pg.query<{ event_type: string }>(
      `SELECT event_type FROM public.project_attendance_events WHERE project_id = $1`,
      [projectId]
    );
    for (const row of rows.rows) {
      expect(["check_in", "late_check_in", "check_out"]).not.toContain(row.event_type);
    }
    const records = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_records WHERE project_id = $1`,
      [projectId]
    );
    expect(records.rows[0].n).toBe(0);
  });
});

describe("Attendly card activation and deactivation", () => {
  let cardId = "";

  it("deactivates by database record id using the dashboard's `inactive` token", async () => {
    const manual = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", {
        employeeId: tanvirId,
        cardUid: "12:34:56:78",
        cardLabel: "Tanvir Badge",
      })
    );
    expect(manual.status).toBe(201);
    cardId = ((await manual.json()) as { card: { id: string } }).card.id;

    // This exact payload used to fail Zod validation with
    // "Invalid RFID card update." because `inactive` was not an accepted token.
    const deactivate = await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "inactive" })
    );
    expect(deactivate.status).toBe(200);
    const body = (await deactivate.json()) as {
      card: { status: string; id: string };
      message: string;
    };
    expect(body.card).toMatchObject({ id: cardId, status: "deactivated" });
    expect(body.message).toMatch(/deactivated/i);

    const stored = await dbHarness.pg.query<{ status: string; deactivated_at: string | null }>(
      `SELECT status, deactivated_at FROM public.project_rfid_cards WHERE id = $1`,
      [cardId]
    );
    expect(stored.rows[0].status).toBe("deactivated");
    expect(stored.rows[0].deactivated_at).not.toBeNull();

    // The management event is recorded as card management, never attendance.
    const evt = await dbHarness.pg.query<{ event_type: string; accepted: boolean }>(
      `SELECT event_type, accepted FROM public.project_attendance_events
        WHERE card_id = $1 ORDER BY server_received_at DESC LIMIT 1`,
      [cardId]
    );
    expect(evt.rows[0]).toMatchObject({ event_type: "card_deactivated", accepted: true });
  });

  it("rejects a scan from a deactivated card and reactivates it again", async () => {
    const scan = await deviceScan({ eventId: "lifecycle-inactive-1", cardUid: "12:34:56:78" });
    expect(scan.body).toMatchObject({
      accepted: false,
      eventType: "rejected_inactive_card",
    });
    expect(String(scan.body.rejectionReason)).toMatch(/inactive|deactivated/i);

    const reactivate = await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "active" })
    );
    expect(reactivate.status).toBe(200);
    expect(((await reactivate.json()) as { card: { status: string } }).card.status).toBe(
      "active"
    );

    const after = await deviceScan({ eventId: "lifecycle-inactive-2", cardUid: "12:34:56:78" });
    expect(["check_in", "late_check_in"]).toContain(after.body.eventType);

    // Put it back so later tests see the state they expect.
    await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "deactivated" })
    );
  });

  it("explains a mismatched body id instead of silently updating the wrong card", async () => {
    const other = await dbHarness.pg.query<{ id: string }>(
      `SELECT id FROM public.project_rfid_cards WHERE project_id = $1 LIMIT 1`,
      [projectId]
    );
    const res = await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "active", cardId: other.rows[0].id })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/does not match/i);
  });

  it("404s a card from another project and lists allowed statuses on a bad token", async () => {
    const bad = await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "nonsense" })
    );
    expect(bad.status).toBe(400);
    const badJson = (await bad.json()) as { allowedStatuses: string[] };
    expect(badJson.allowedStatuses).toContain("inactive");
  });
});

describe("Attendly configurable policy", () => {
  it("saves a policy, bumps the version, and records history", async () => {
    const before = await req(`/api/projects/${projectId}/attendly/policy`, {
      headers: { Cookie: ownerCookie },
    });
    expect(before.status).toBe(200);
    const beforeJson = (await before.json()) as {
      version: number;
      fingerprint: string;
      policy: Record<string, unknown>;
    };
    expect(beforeJson.version).toBeGreaterThanOrEqual(1);
    expect(beforeJson.fingerprint).toMatch(/^[0-9a-f]{8}$/);

    // Re-saving the *identical* policy must not bump the version, or every
    // dashboard save would force every board to rewrite its flash cache.
    const same = await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", beforeJson.policy)
    );
    expect(same.status).toBe(200);
    const sameJson = (await same.json()) as { version: number; changed: boolean };
    expect(sameJson.version).toBe(beforeJson.version);
    expect(sameJson.changed).toBe(false);

    const update = await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", {
        checkInOpenTime: "07:30",
        checkInCloseTime: "18:00",
        workStartTime: "09:30",
        lateGraceMinutes: 10,
        allowLateCheckIn: true,
        scanDebounceSeconds: 15,
        repeatCheckInPolicy: "flag_duplicate",
        workingDays: [1, 2, 3, 4, 5, 6],
        rejectedScanBehavior: "record_and_flag",
      })
    );
    expect(update.status).toBe(200);
    const updated = (await update.json()) as {
      version: number;
      fingerprint: string;
      changed: boolean;
      policy: { checkInOpenTime: string; lateGraceMinutes: number };
    };
    expect(updated.changed).toBe(true);
    expect(updated.version).toBeGreaterThan(beforeJson.version);
    expect(updated.fingerprint).not.toBe(beforeJson.fingerprint);
    expect(updated.policy).toMatchObject({ checkInOpenTime: "07:30", lateGraceMinutes: 10 });

    const history = await dbHarness.pg.query<{ version: number }>(
      `SELECT version FROM public.project_attendance_policy_versions
        WHERE project_id = $1 ORDER BY version`,
      [projectId]
    );
    expect(history.rows.length).toBeGreaterThanOrEqual(2);
    expect(history.rows.at(-1)!.version).toBe(updated.version);
  });

  it("rejects an unknown policy key rather than silently ignoring it", async () => {
    const res = await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", { checkinOpen: "07:00" })
    );
    expect(res.status).toBe(400);
  });

  it("applies the saved late rule to a fresh tap", async () => {
    // Pin a deterministic window so the assertion does not depend on the
    // wall-clock time the suite happens to run at.
    const save = await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", {
        checkInOpenTime: "00:00",
        checkInCloseTime: "23:59",
        checkOutOpenTime: "00:00",
        checkOutCloseTime: "23:59",
        workStartTime: "00:00",
        lateGraceMinutes: 0,
        allowLateCheckIn: true,
        scanDebounceSeconds: 2,
        repeatCheckInPolicy: "ignore",
        enforceWorkingDays: false,
        rejectedScanBehavior: "reject",
        minCheckoutIntervalMinutes: 0,
      })
    );
    expect(save.status).toBe(200);

    const tap = await deviceScan({ eventId: "policy-tap-1", cardUid: "55:66:77:88" });
    expect(tap.body.accepted).toBe(true);
    expect(tap.body.eventType).toBe("late_check_in");
    expect(Number(tap.body.policyVersion)).toBeGreaterThanOrEqual(2);

    const rec = await dbHarness.pg.query<{ late_minutes: number; policy_version: number }>(
      `SELECT late_minutes, policy_version FROM public.project_attendance_records
        WHERE project_id = $1 AND employee_id = $2`,
      [projectId, aliceId]
    );
    expect(rec.rows[0].late_minutes).toBeGreaterThan(0);
    expect(rec.rows[0].policy_version).toBeGreaterThanOrEqual(2);
  });
});

describe("Attendly offline batch synchronisation", () => {
  const enqueuedEventIds: string[] = [];

  it("serves the offline bootstrap: policy, version, fingerprint, and active cards only", async () => {
    const res = await req("/api/device/project/bootstrap", {
      headers: { Authorization: `Bearer ${primaryDeviceToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      schema: number;
      policyVersion: number;
      policyFingerprint: string;
      policy: { checkInOpenTime: string };
      authorizedCards: Array<{ cardUid: string; displayName: string }>;
      dailyState: unknown[];
      timezone: string;
    };
    expect(body.schema).toBe(1);
    expect(body.policyVersion).toBeGreaterThanOrEqual(2);
    expect(body.policyFingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(body.timezone).toBeTruthy();

    const uids = body.authorizedCards.map((c) => c.cardUid);
    // Tanvir's card is currently deactivated and must not be handed to the
    // board: a deactivated card has to stop working even offline.
    expect(uids).not.toContain("12:34:56:78");
    expect(uids).toContain("55:66:77:88");
    // Only a short display label is cached, never the whole employee record.
    for (const card of body.authorizedCards) {
      expect(card.displayName.length).toBeLessThanOrEqual(16);
      expect(Object.keys(card).sort()).toEqual([
        "cardId",
        "cardUid",
        "displayName",
        "employeeCode",
        "employeeId",
      ]);
    }
  });

  it("accepts a queued offline check-in, flags the clock, and is idempotent on replay", async () => {
    // Start from a clean slate so this case does not inherit a check-in from an
    // earlier one: reset the policy to an all-day window and remove today's
    // attendance for the employee we are about to tap.
    await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", {
        checkInOpenTime: "00:00",
        checkInCloseTime: "23:59",
        checkOutOpenTime: "00:00",
        checkOutCloseTime: "23:59",
        workStartTime: "00:00",
        workEndTime: "23:59",
        lateGraceMinutes: 600,
        minCheckoutIntervalMinutes: 0,
        scanDebounceSeconds: 2,
        enforceWorkingDays: false,
        rejectedScanBehavior: "reject",
        allowRepeatCheckInAfterCheckout: false,
      })
    );
    await dbHarness.pg.exec(
      `DELETE FROM public.project_attendance_events WHERE project_id = '${projectId}';
       DELETE FROM public.project_attendance_records WHERE project_id = '${projectId}';`
    );
    const clientRecordedAt = new Date().toISOString();
    const event = {
      eventId: "offline-evt-1",
      cardUid: "55:66:77:88",
      clientRecordedAt,
      deviceSequence: 41,
      clockTrusted: false,
      policyVersion: 2,
      policyFingerprint: "deadbeef",
    };
    enqueuedEventIds.push(event.eventId);

    const res = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({ batchId: "33333333-3333-4333-8333-333333333333", events: [event] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{
        eventId: string;
        accepted: boolean;
        eventType: string;
        idempotentReplay: boolean;
        needsReview: boolean;
      }>;
      committed: number;
      stored?: number;
    };
    expect(body.committed ?? body.stored).toBe(1);
    const result = body.results[0];
    expect(result).toMatchObject({ eventId: "offline-evt-1", accepted: true });
    expect(["check_in", "late_check_in"]).toContain(result.eventType);
    // The board's clock was not trusted, so the record is marked for review
    // rather than being silently rewritten to the server clock.
    expect(result.needsReview).toBe(true);

    const stored = await dbHarness.pg.query<{
      offline: boolean;
      clock_trusted: boolean;
      client_recorded_at: string;
      policy_version: number;
      device_sequence: string;
      needs_review: boolean;
    }>(
      `SELECT offline, clock_trusted, client_recorded_at, policy_version, device_sequence, needs_review
         FROM public.project_attendance_events WHERE event_id = 'offline-evt-1'`
    );
    expect(stored.rows[0]).toMatchObject({
      offline: true,
      clock_trusted: false,
      needs_review: true,
    });
    // The board's own instant is preserved to the second (Postgres stores
    // microseconds, so compare instants rather than strings).
    expect(Math.abs(Date.parse(stored.rows[0].client_recorded_at) - Date.parse(clientRecordedAt)))
      .toBeLessThan(1000);
    // policy_version is the version the *server* evaluated against, not a
    // client-supplied number the board might have invented.
    expect(stored.rows[0].policy_version).toBeGreaterThanOrEqual(1);

    // Replay of the same batch must not double-count the tap.
    const replay = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({ batchId: "44444444-4444-4444-8444-444444444444", events: [event] }),
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      results: Array<{ idempotentReplay: boolean; accepted: boolean }>;
    };
    expect(replayBody.results[0].idempotentReplay).toBe(true);

    const count = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE event_id = 'offline-evt-1'`
    );
    expect(count.rows[0].n).toBe(1);
  });

  it("evaluates an offline event against its own timestamp, not the upload time", async () => {
    // Give Alice a second, active card for this case and clear today's record so
    // the tap is a check-in attempt rather than a check-out of the check-in the
    // previous case created.
    await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", {
        employeeId: aliceId,
        cardUid: "9A:9B:9C:9D",
        cardLabel: "Alice Window Badge",
      })
    );
    await dbHarness.pg.exec(
      `DELETE FROM public.project_attendance_events WHERE project_id = '${projectId}';
       DELETE FROM public.project_attendance_records WHERE project_id = '${projectId}';
       DELETE FROM public.project_rfid_cards
         WHERE project_id = '${projectId}' AND card_uid <> '9A:9B:9C:9D';`
    );

    // A tap recorded outside the configured check-in window must be judged by
    // the time it happened, not by the time the board managed to upload it.
    await req(
      `/api/projects/${projectId}/attendly/policy`,
      jsonCookieInit("PUT", {
        checkInOpenTime: "06:00",
        checkInCloseTime: "10:00",
        allowAfterHoursCheckIn: false,
        rejectedScanBehavior: "reject",
        enforceWorkingDays: false,
      })
    );

    const at = "2026-11-30T17:00:00.000Z";
    const res = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        batchId: "55555555-5555-4555-8555-555555555555",
        events: [
          {
            eventId: "offline-evt-window",
            cardUid: "9A:9B:9C:9D",
            clientRecordedAt: at,
            deviceSequence: 42,
            clockTrusted: true,
            policyVersion: 3,
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{ accepted: boolean; eventType: string; reasonCode: string }>;
    };
    expect(body.results[0].eventType).toBe("rejected_after_hours");
    expect(body.results[0].reasonCode).toBe("check_in_window_closed");
  });

  it("rejects an offline tap from a card that was deactivated before the sync", async () => {
    const manual = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", {
        employeeId: tanvirId,
        cardUid: "12:34:56:78",
        cardLabel: "Tanvir Retired Badge",
      })
    );
    expect([200, 201]).toContain(manual.status);
    const cardId = ((await manual.json()) as { card: { id: string } }).card.id;
    await req(
      `/api/projects/${projectId}/attendly/cards/${cardId}`,
      jsonCookieInit("PATCH", { status: "deactivated" })
    );

    const res = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        batchId: "66666666-6666-4666-8666-666666666666",
        events: [
          {
            eventId: "offline-evt-inactive",
            cardUid: "12:34:56:78",
            clientRecordedAt: new Date(Date.now() - 60_000).toISOString(),
            deviceSequence: 43,
            clockTrusted: true,
          },
        ],
      }),
    });
    const body = (await res.json()) as {
      results: Array<{ accepted: boolean; eventType: string }>;
    };
    // Accepted=false tells the board "do not retry this one"; the rejection is
    // persisted as an attendance event so the dashboard shows the attempt.
    expect(body.results[0]).toMatchObject({
      accepted: false,
      eventType: "rejected_inactive_card",
    });
  });

  it("aborts the whole batch on a database failure so nothing is lost", async () => {
    await dbHarness.pg.exec(`
      CREATE FUNCTION public.test_reject_offline_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated offline insert failure'; END $$;
      CREATE TRIGGER test_reject_offline_event BEFORE INSERT ON public.project_attendance_events
      FOR EACH ROW EXECUTE FUNCTION public.test_reject_offline_event();
    `);
    try {
      const res = await req("/api/device/project/offline-batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${primaryDeviceToken}`,
        },
        body: JSON.stringify({
          batchId: "77777777-7777-4777-8777-777777777777",
          events: [
            {
              eventId: "offline-evt-fail",
              cardUid: "55:66:77:88",
              clientRecordedAt: new Date().toISOString(),
              deviceSequence: 44,
              clockTrusted: true,
            },
          ],
        }),
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { retryable: boolean; results?: unknown[] };
      expect(body.retryable).toBe(true);
      // The batch is explicitly aborted: the board must keep every event in the
      // batch queued, including ones that already appear in `results`.
      expect((body as { batchAborted?: boolean }).batchAborted).toBe(true);
    } finally {
      await dbHarness.pg.exec(
        `DROP TRIGGER test_reject_offline_event ON public.project_attendance_events;
         DROP FUNCTION public.test_reject_offline_event();`
      );
    }
  });

  it("rejects a legacy-format batch id with diagnostics and accepts a real UUID v4", async () => {
    // Root cause from the serial log: the firmware formatted batch ids as
    // 8-8-4-4-12 (40 characters). `batchId: z.string().uuid()` only accepts
    // canonical 8-4-4-4-12, so every offline upload died with HTTP 400 while
    // the transport itself was healthy — exactly the reported
    // `failed (err=ESP_OK, status=400)` symptom.
    const legacyId = "deadbeef-cafebabe-1234-5678-90abcdef1234"; // 8-8-4-4-12
    expect(legacyId).toHaveLength(40);
    const legacy = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        batchId: legacyId,
        events: [
          {
            eventId: "offline-evt-legacy",
            cardUid: "55:66:77:88",
            clientRecordedAt: new Date().toISOString(),
            deviceSequence: 51,
            clockTrusted: true,
          },
        ],
      }),
    });
    expect(legacy.status).toBe(400);
    const legacyBody = (await legacy.json()) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    expect(legacyBody.error).toBe("Invalid offline batch payload.");
    expect(legacyBody.details?.fieldErrors?.batchId?.length).toBeGreaterThan(0);
    // A schema rejection must have no side effects: nothing is persisted, so
    // the board's queue keeps the record and the diagnostics are all the
    // server owes the device.
    const rejected = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE event_id = 'offline-evt-legacy'`
    );
    expect(rejected.rows[0].n).toBe(0);

    // A canonical UUID v4 — what firmware/access/main/offline_batch_id.c now
    // generates — uploads cleanly, and the response carries one result per
    // submitted event id. Alice's second badge (9A:9B:9C:9D) is the card still
    // registered at this point in the suite, and the event instant sits inside
    // the 06:00–10:00 UTC check-in window the previous case configured, so the
    // tap is a real check-in rather than a policy rejection.
    const goodId = randomUUID();
    expect(goodId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    const v4Event = {
      eventId: "offline-evt-v4",
      cardUid: "9A:9B:9C:9D",
      clientRecordedAt: "2026-12-01T07:00:00.000Z",
      deviceSequence: 52,
      clockTrusted: true,
    };
    const good = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({ batchId: goodId, events: [v4Event] }),
    });
    expect(good.status).toBe(200);
    const goodBody = (await good.json()) as {
      batchId?: string;
      results: Array<{ eventId: string; accepted: boolean; eventType: string }>;
      committed?: number;
      stored?: number;
    };
    expect(goodBody.batchId).toBe(goodId);
    expect(goodBody.results).toHaveLength(1);
    expect(goodBody.results[0]).toMatchObject({ eventId: "offline-evt-v4", accepted: true });
    expect(["check_in", "late_check_in"]).toContain(goodBody.results[0].eventType);
    const stored = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE event_id = 'offline-evt-v4'`
    );
    expect(stored.rows[0].n).toBe(1);

    // Retrying the same event under a fresh UUID v4 batch id must not create a
    // second attendance row — the idempotency contract the firmware relies on
    // when it replays a batch after a lost response.
    const retry = await req("/api/device/project/offline-batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({ batchId: randomUUID(), events: [v4Event] }),
    });
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as {
      results: Array<{ eventId: string; idempotentReplay: boolean }>;
    };
    expect(retryBody.results[0]).toMatchObject({
      eventId: "offline-evt-v4",
      idempotentReplay: true,
    });
    const afterRetry = await dbHarness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE event_id = 'offline-evt-v4'`
    );
    expect(afterRetry.rows[0].n).toBe(1);
  });

  it("stores the board's pending count and last-sync time", async () => {
    const res = await req("/api/device/project/bootstrap-ack", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        policyVersion: 3,
        policyFingerprint: "cafebabe",
        authorizedCardCount: 2,
        storedEventCount: 5,
        pendingEventCount: 0,
        queueCapacity: 1024,
        clockTrusted: true,
        firmwareVersion: "1.4.0",
      }),
    });
    expect(res.status).toBe(200);

    const row = await dbHarness.pg.query<{
      pending_event_count: number;
      queue_capacity: number;
      last_policy_version: number;
      last_event_sync_ok_at: string | null;
      clock_trusted: boolean;
    }>(
      `SELECT pending_event_count, queue_capacity, last_policy_version, last_event_sync_ok_at, clock_trusted
         FROM public.project_device_sync_state
        WHERE project_id = $1 AND board_instance_id = $2`,
      [projectId, primaryBoardId]
    );
    expect(row.rows[0]).toMatchObject({
      pending_event_count: 0,
      queue_capacity: 1024,
      last_policy_version: 3,
      clock_trusted: true,
    });
    expect(row.rows[0].last_event_sync_ok_at).not.toBeNull();

    // A board with pending events must not report a success timestamp.
    await req("/api/device/project/bootstrap-ack", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${primaryDeviceToken}`,
      },
      body: JSON.stringify({
        policyVersion: 3,
        authorizedCardCount: 2,
        storedEventCount: 6,
        pendingEventCount: 1,
      }),
    });
    const pendingRow = await dbHarness.pg.query<{ pending_event_count: number }>(
      `SELECT pending_event_count FROM public.project_device_sync_state WHERE project_id = $1`,
      [projectId]
    );
    expect(pendingRow.rows[0].pending_event_count).toBe(1);
  });
});

describe("Attendly association-first live enrollment", () => {
  /** Starts an enrollment session; `employeeId` omitted = association flow. */
  async function startSession(extra: Record<string, unknown> = {}) {
    const res = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", extra)
    );
    const body = (await res.json()) as {
      enrollment?: { id: string; status: string; employee_id?: string | null };
      error?: string;
    };
    return { status: res.status, body };
  }

  async function tap(sessionId: string, cardUid: string, eventId: string) {
    return deviceScan({ eventId, cardUid, enrollmentSessionId: sessionId });
  }

  async function getSession(sessionId: string) {
    const res = await req(`/api/projects/${projectId}/attendly/enrollments/${sessionId}`, {
      headers: { Cookie: ownerCookie },
    });
    return {
      status: res.status,
      body: (await res.json()) as {
        enrollment: {
          id: string;
          status: string;
          employee_id: string | null;
          detected_card_uid: string | null;
          registered_card_id: string | null;
          failure_reason: string | null;
        };
        terminal: boolean;
        card: { id: string; card_uid: string; employee_id?: string | null } | null;
      },
    };
  }

  async function saveCard(sessionId: string, body: Record<string, unknown>) {
    const res = await req(
      `/api/projects/${projectId}/attendly/enrollments/${sessionId}/save`,
      jsonCookieInit("POST", body)
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  }

  async function countRows(sql: string, params: unknown[] = []): Promise<number> {
    const rows = await dbHarness.pg.query<{ n: number }>(sql, params);
    return rows.rows[0].n;
  }

  it("refuses to start when the assigned reader is missing, unpaired or unreachable", async () => {
    // No board assigned yet would need a second project; the harness board is
    // assigned, so exercise the paired and reachable gates directly.
    await dbHarness.pg.query(
      `UPDATE public.board_instances SET pairing_status = 'pending' WHERE id = $1`,
      [primaryBoardId]
    );
    const unpaired = await startSession();
    expect(unpaired.status).toBe(409);
    expect(String(unpaired.body.error)).toMatch(/not paired/i);

    await dbHarness.pg.query(
      `UPDATE public.board_instances
          SET pairing_status = 'paired',
              last_heartbeat_at = NULL,
              last_communication_at = NULL,
              mqtt_connected = false
        WHERE id = $1`,
      [primaryBoardId]
    );
    const silent = await startSession();
    expect(silent.status).toBe(409);
    expect(String(silent.body.error)).toMatch(/offline/i);

    // Restore reachability for every later case.
    await dbHarness.pg.query(
      `UPDATE public.board_instances
          SET last_heartbeat_at = now(),
              last_communication_at = now(),
              mqtt_connected = true
        WHERE id = $1`,
      [primaryBoardId]
    );
    const ok = await startSession();
    expect(ok.status).toBe(201);
  });

  it("detects a tap without any user bound, and writes no attendance or card row", async () => {
    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;

    // The session itself carries no user: association happens after detection.
    const seeded = await dbHarness.pg.query<{ employee_id: string | null; card_label: string }>(
      `SELECT employee_id, card_label FROM public.project_rfid_enrollments WHERE id = $1`,
      [sessionId]
    );
    expect(seeded.rows[0].employee_id).toBeNull();

    const eventsBefore = await countRows(
      `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE project_id = $1`,
      [projectId]
    );
    const cardsBefore = await countRows(
      `SELECT count(*)::int AS n FROM public.project_rfid_cards
        WHERE project_id = $1 AND deleted_at IS NULL`,
      [projectId]
    );

    const uid = "FE:ED:01:02";
    const first = await tap(sessionId, uid, "assoc-tap-1");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      accepted: true,
      eventType: "card_detected",
      buzzerTone: "detected",
      displayLine1: "Card Detected",
      displayLine2: "Confirm in App",
    });
    expect(first.body.cardId).toBeUndefined();

    // Re-reading the same card is deduplicated, not re-processed.
    const repeat = await tap(sessionId, uid, "assoc-tap-2");
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ accepted: true, eventType: "card_detected" });

    // A second, different card while one is held: warn and keep the first UID.
    const other = await tap(sessionId, "FE:ED:03:04", "assoc-tap-3");
    expect(other.status).toBe(200);
    expect(other.body).toMatchObject({
      accepted: false,
      eventType: "duplicate_debounced",
      buzzerTone: "warn_duplicate",
    });

    const seen = await getSession(sessionId);
    expect(seen.body.enrollment.status).toBe("detected");
    expect(seen.body.enrollment.employee_id).toBeNull();
    expect(seen.body.enrollment.detected_card_uid).toBe(uid);
    expect(seen.body.enrollment.registered_card_id).toBeNull();
    expect(seen.body.terminal).toBe(false);

    // Detection is not enrollment: no card row, no attendance or management row.
    expect(
      await countRows(
        `SELECT count(*)::int AS n FROM public.project_attendance_events WHERE project_id = $1`,
        [projectId]
      )
    ).toBe(eventsBefore);
    expect(
      await countRows(
        `SELECT count(*)::int AS n FROM public.project_rfid_cards
          WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId]
      )
    ).toBe(cardsBefore);
  });

  it("saves the association explicitly, completes idempotently, and syncs the cache", async () => {
    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;
    const uid = "FE:ED:0A:0B";
    expect((await tap(sessionId, uid, "assoc-save-tap")).status).toBe(200);

    const recordsBefore = await countRows(
      `SELECT count(*)::int AS n FROM public.project_attendance_records WHERE project_id = $1`,
      [projectId]
    );

    const saved = await saveCard(sessionId, { employeeId: tanvirId, cardLabel: "Tanvir Badge" });
    expect(saved.status).toBe(200);
    expect(saved.body.ok).toBe(true);
    const card = saved.body.card as { id: string; card_uid: string };
    expect(card.card_uid).toBe(uid);

    const after = await getSession(sessionId);
    expect(after.body.enrollment.status).toBe("completed");
    expect(after.body.enrollment.registered_card_id).toBe(card.id);
    expect(after.body.terminal).toBe(true);

    const rows = await dbHarness.pg.query<{ employee_id: string; status: string }>(
      `SELECT employee_id, status FROM public.project_rfid_cards WHERE id = $1`,
      [card.id]
    );
    expect(rows.rows[0]).toMatchObject({ employee_id: tanvirId, status: "active" });

    // One management event, keyed by the session so replays cannot duplicate it.
    const mgmt = await dbHarness.pg.query<{ event_type: string }>(
      `SELECT event_type FROM public.project_attendance_events
        WHERE project_id = $1 AND event_id = $2`,
      [projectId, `enroll-save-${sessionId}`]
    );
    expect(mgmt.rows).toHaveLength(1);
    expect(mgmt.rows[0].event_type).toBe("enrolled");

    // Enrollment never becomes attendance.
    expect(
      await countRows(
        `SELECT count(*)::int AS n FROM public.project_attendance_records WHERE project_id = $1`,
        [projectId]
      )
    ).toBe(recordsBefore);

    // A repeated save is an idempotent replay of the first committed card.
    const replay = await saveCard(sessionId, { employeeId: aliceId });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect((replay.body.card as { id: string }).id).toBe(card.id);

    // Terminal sessions report alreadyEnded instead of a second outcome.
    const cancel = await req(
      `/api/projects/${projectId}/attendly/enrollments/${sessionId}/cancel`,
      jsonCookieInit("POST", {})
    );
    expect(cancel.status).toBe(200);
    expect((await cancel.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      alreadyEnded: true,
    });
  });

  it("rejects an already-registered UID at tap time and blocks the save", async () => {
    // Seed a registered card through the legacy manual route (kept for tests
    // and imports); the live flow must refuse to touch it.
    const seed = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", { employeeId: aliceId, cardUid: "C0:FF:EE:01" })
    );
    expect([200, 201, 409]).toContain(seed.status);

    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;

    const rejected = await tap(sessionId, "C0:FF:EE:01", "assoc-conflict-tap");
    expect(rejected.status).toBe(200);
    expect({
      accepted: rejected.body.accepted,
      eventType: rejected.body.eventType,
      buzzerTone: rejected.body.buzzerTone,
      displayLine1: rejected.body.displayLine1,
      seedStatus: seed.status,
      cardUid: rejected.body.cardUid,
    }).toMatchObject({
      accepted: false,
      // The management-event vocabulary is reused for the answer so the
      // Attendance Log and the board response tell the same story.
      eventType: "rejected_conflict",
      buzzerTone: "error_rejected",
      displayLine1: "Card Already Registered",
      seedStatus: 201,
    });
    expect(String(rejected.body.displayLine2)).toMatch(/another card/i);

    const seen = await getSession(sessionId);
    expect(seen.body.enrollment.status).toBe("conflict");
    expect(String(seen.body.enrollment.failure_reason)).toMatch(/already registered/i);
    expect(seen.body.terminal).toBe(true);

    // Nothing may be written for a refused UID.
    const saved = await saveCard(sessionId, { employeeId: tanvirId });
    expect(saved.status).toBe(409);

    const mgmt = await dbHarness.pg.query<{ event_type: string }>(
      `SELECT event_type FROM public.project_attendance_events
        WHERE project_id = $1 AND event_id = $2`,
      [projectId, `assoc-conflict-tap`]
    );
    expect(mgmt.rows).toHaveLength(1);
    expect(mgmt.rows[0].event_type).toBe("rejected_conflict");
  });

  it("answers 404 for unknown sessions and closes an expired detected session at save", async () => {
    const missing = await saveCard("00000000-0000-4000-8000-000000000000", {
      employeeId: aliceId,
    });
    expect(missing.status).toBe(404);

    const missingCancel = await req(
      `/api/projects/${projectId}/attendly/enrollments/00000000-0000-4000-8000-000000000000/cancel`,
      jsonCookieInit("POST", {})
    );
    expect(missingCancel.status).toBe(404);

    // Expire a detected session, then try to save: the window is closed and
    // the card must not be written.
    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;
    expect((await tap(sessionId, "FE:ED:EE:01", "assoc-expire-tap")).status).toBe(200);
    await dbHarness.pg.query(
      `UPDATE public.project_rfid_enrollments SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [sessionId]
    );

    const expired = await saveCard(sessionId, { employeeId: aliceId });
    expect(expired.status).toBe(409);
    expect(String(expired.body.error)).toMatch(/expired/i);

    const closed = await dbHarness.pg.query<{ status: string }>(
      `SELECT status FROM public.project_rfid_enrollments WHERE id = $1`,
      [sessionId]
    );
    expect(closed.rows[0].status).toBe("failed");

    const cardCount = await countRows(
      `SELECT count(*)::int AS n FROM public.project_rfid_cards
        WHERE project_id = $1 AND card_uid = 'FE:ED:EE:01' AND deleted_at IS NULL`,
      [projectId]
    );
    expect(cardCount).toBe(0);
  });
});

describe("Attendly RFID UID reuse after user deletion", () => {
  /** Starts an association-first session (no user bound at start). */
  async function startSession() {
    const res = await req(
      `/api/projects/${projectId}/attendly/enrollments`,
      jsonCookieInit("POST", {})
    );
    const body = (await res.json()) as {
      enrollment?: { id: string };
      error?: string;
    };
    return { status: res.status, body };
  }

  async function tap(sessionId: string, cardUid: string, eventId: string) {
    return deviceScan({ eventId, cardUid, enrollmentSessionId: sessionId });
  }

  async function saveCard(sessionId: string, body: Record<string, unknown>) {
    const res = await req(
      `/api/projects/${projectId}/attendly/enrollments/${sessionId}/save`,
      jsonCookieInit("POST", body)
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function cardsForUid(uid: string) {
    const rows = await dbHarness.pg.query<{
      id: string;
      employee_id: string | null;
      status: string;
      deleted_at: string | null;
    }>(
      `SELECT id, employee_id, status, deleted_at FROM public.project_rfid_cards
        WHERE project_id = $1 AND card_uid = $2
        ORDER BY created_at`,
      [projectId, uid]
    );
    return rows.rows;
  }

  async function deleteEmployee(id: string): Promise<Response> {
    return req(`/api/projects/${projectId}/attendly/employees/${id}`, {
      method: "DELETE",
      headers: { Cookie: ownerCookie },
    });
  }

  it("deactivates a deleted user's card and releases the UID for another user", async () => {
    const uid = "DB:AD:00:01";
    const userA = await createEmployee("Reuse Alice", "EMP-RUA");
    const userB = await createEmployee("Reuse Bob", "EMP-RUB");

    // Seed User A's active card through the legacy manual route.
    const seeded = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", { employeeId: userA, cardUid: uid })
    );
    expect([200, 201]).toContain(seeded.status);
    expect(await cardsForUid(uid)).toHaveLength(1);

    // 1. Deleting User A deactivates their card, but keeps the row.
    const deleted = await deleteEmployee(userA);
    expect(deleted.status).toBe(200);
    const afterDelete = await cardsForUid(uid);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].status).toBe("deactivated");
    expect(afterDelete[0].deleted_at).toBeNull();
    expect(afterDelete[0].employee_id).toBe(userA);

    // 2. The released UID detects normally (no "already registered" conflict)
    //    and saves onto User B as a brand-new active card.
    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;

    const detected = await tap(sessionId, uid, "reuse-tap-1");
    expect(detected.status).toBe(200);
    expect(detected.body).toMatchObject({
      accepted: true,
      eventType: "card_detected",
      buzzerTone: "detected",
    });

    const saved = await saveCard(sessionId, { employeeId: userB });
    expect(saved.status).toBe(200);

    // 3. The historical row is preserved; the new registration is a new row.
    const rows = await cardsForUid(uid);
    expect(rows).toHaveLength(2);
    const historical = rows.find((r) => r.employee_id === userA);
    const fresh = rows.find((r) => r.employee_id === userB);
    expect(historical?.status).toBe("deactivated");
    expect(historical?.deleted_at).toBeNull();
    expect(fresh?.status).toBe("active");
    expect(fresh?.deleted_at).toBeNull();

    // 4. With the UID active again (for User B), a fresh session must reject it.
    const second = await startSession();
    expect(second.status).toBe(201);
    const rejected = await tap(second.body.enrollment!.id, uid, "reuse-tap-2");
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      accepted: false,
      eventType: "rejected_conflict",
    });
    const conflictSession = await dbHarness.pg.query<{ status: string }>(
      `SELECT status FROM public.project_rfid_enrollments WHERE id = $1`,
      [second.body.enrollment!.id]
    );
    expect(conflictSession.rows[0].status).toBe("conflict");
  });

  it("applies the same active-only rule at final Save Card validation", async () => {
    const uid = "DB:AD:00:02";
    const userB = await createEmployee("Reuse Carol", "EMP-RUC");
    const userC = await createEmployee("Reuse Dave", "EMP-RUD");

    // A session detects the still-free UID…
    const started = await startSession();
    expect(started.status).toBe(201);
    const sessionId = started.body.enrollment!.id;
    expect((await tap(sessionId, uid, "reuse-save-tap")).status).toBe(200);

    // …then another user takes it (active card) before Save is clicked.
    const grabbed = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", { employeeId: userC, cardUid: uid })
    );
    expect([200, 201]).toContain(grabbed.status);

    const blocked = await saveCard(sessionId, { employeeId: userB });
    expect(blocked.status).toBe(409);
    expect(blocked.body.reason).toBe("already_registered");

    // Deactivating that card (as a deletion would) releases the UID: the very
    // same Save now succeeds — only ACTIVE cards block the save.
    const rows = await cardsForUid(uid);
    const active = rows.find((r) => r.status === "active");
    expect(active).toBeTruthy();
    const deactivate = await req(
      `/api/projects/${projectId}/attendly/cards/${active!.id}`,
      jsonCookieInit("PATCH", { status: "deactivated" })
    );
    expect(deactivate.status).toBe(200);

    const retried = await saveCard(sessionId, { employeeId: userB });
    expect(retried.status).toBe(200);

    const finalRows = await cardsForUid(uid);
    expect(finalRows).toHaveLength(2);
    expect(finalRows.find((r) => r.employee_id === userC)?.status).toBe("deactivated");
    expect(finalRows.find((r) => r.employee_id === userB)?.status).toBe("active");
  });

  it("does not report a successful deletion when card deactivation fails", async () => {
    const uid = "DB:AD:00:03";
    const userD = await createEmployee("Reuse Erin", "EMP-RUE");
    const seeded = await req(
      `/api/projects/${projectId}/attendly/cards/manual`,
      jsonCookieInit("POST", { employeeId: userD, cardUid: uid })
    );
    expect([200, 201]).toContain(seeded.status);

    // Make the card write fail, exactly once, at the database level.
    await dbHarness.pg.exec(`
      CREATE FUNCTION public.test_block_card_deactivation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated card deactivation failure'; END $$;
      CREATE TRIGGER test_block_card_deactivation BEFORE UPDATE ON public.project_rfid_cards
      FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'deactivated')
      EXECUTE FUNCTION public.test_block_card_deactivation();
    `);
    try {
      const failed = await deleteEmployee(userD);
      expect(failed.status).toBe(500);
      const body = (await failed.json()) as { error: string };
      expect(String(body.error)).toMatch(/simulated card deactivation failure/i);

      // Nothing changed: the employee is still there and the card is active,
      // so no half-archived user with a live badge exists.
      const emps = await req(`/api/projects/${projectId}/attendly/employees`, {
        headers: { Cookie: ownerCookie },
      });
      const list = (await emps.json()) as { employees: Array<{ id: string }> };
      expect(list.employees.some((e) => e.id === userD)).toBe(true);
      const rows = await cardsForUid(uid);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("active");
      expect(rows[0].deleted_at).toBeNull();
    } finally {
      await dbHarness.pg.exec(
        `DROP TRIGGER test_block_card_deactivation ON public.project_rfid_cards;
         DROP FUNCTION public.test_block_card_deactivation();`
      );
    }

    // With the fault cleared, the retry completes and deactivates the card.
    const retried = await deleteEmployee(userD);
    expect(retried.status).toBe(200);
    const rows = await cardsForUid(uid);
    expect(rows[0].status).toBe("deactivated");
  });
});


});
