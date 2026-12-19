import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENDLY_PROJECT_TEMPLATE,
  VERIFIED_BOARD_CATALOG,
  evaluateBoardForProjectTemplate,
} from "@homecoreos/shared";
import { invalidateApiCache } from "@/lib/api";
import { AttendlyWorkspacePage } from "./AttendlyWorkspacePage";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The dashboard's own workflow, driven through the UI against a scripted API.
 *
 * These exist because the reported defects were all *UI* defects that the API
 * tests could not see: the enrollment modal never resolved, an already
 * registered card slipped through, and deactivation sent a status the Worker
 * rejected. The only registration path is live enrollment: start a session,
 * tap, get "Card Detected", associate the user, Save (or Cancel).
 */
describe("Attendly workspace: enrollment and card lifecycle UI", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    vi.useRealTimers();
  });

  function stubBoard(overrides: {
    enrollmentStatus: () => string;
    onDeactivate?: (body: unknown) => void;
    onEnrollmentStart?: (body: unknown) => void;
    onEnrollmentSave?: (body: unknown) => void;
    /** Published Access releases served by GET /api/firmware/releases. */
    releases?: unknown[];
    /** Job history served by GET /api/firmware/updates (restore path). */
    otaHistory?: unknown[];
    /** Called on POST /api/projects/:id/firmware/ota with the request body. */
    onOtaStart?: (body: unknown) => void;
    /** When set, the OTA start POST waits on this gate before responding. */
    otaStartGate?: Promise<unknown>;
  }) {
    const cards = [
      {
        id: "card-1",
        card_uid: "A1B2C3D4",
        card_label: "Main Card",
        status: "active",
        last_scanned_at: "2026-11-29T09:00:00Z",
      },
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;

      if (url.endsWith("/api/projects/proj-1")) {
        const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
        const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
        return jsonResponse({
          project: {
            id: "proj-1",
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Engineering Attendly",
            status: "active",
            setup_step: 6,
            setup_completed_at: "2026-11-29T10:00:00Z",
            selected_board_profile_id: "bp-1",
            selected_board_slug: devkit.slug,
            board_instance_id: "board-1",
            pending_replacement_board_id: null,
            installed_firmware_version: "1.0.0",
            firmware_install_status: "installed",
            firmware_install_method: "usb",
            pin_config: evaluation.defaultPins,
            display_type: "none",
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "passed",
            hardware_tested_at: "2026-11-29T10:00:00Z",
            timezone: "UTC",
            settings: {},
            last_activity_at: "2026-11-29T10:00:00Z",
            created_at: "2026-11-29T09:00:00Z",
            updated_at: "2026-11-29T10:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: {
            id: "board-1",
            name: "Lobby ESP32",
            board_model: "ESP32-DevKitC V4",
            board_profile_id: "bp-1",
            chip_variant: "ESP32-WROOM-32",
            status: "online",
            pairing_status: "paired",
            wifi_connected: true,
            mqtt_connected: true,
            wifi_rssi: -50,
            firmware_version: "1.0.0",
            reported_firmware_family: "homecoreos-access",
            last_communication_at: "2026-11-29T10:00:00Z",
            last_heartbeat_at: "2026-11-29T10:00:00Z",
          },
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: null,
          events: [],
        });
      }

      if (url.includes("/api/projects/proj-1/attendly/overview")) {
        return jsonResponse({
          localDate: "2026-11-29",
          localTime: "10:15",
          timezone: "UTC",
          kpis: {
            totalActiveEmployees: 1,
            presentCount: 0,
            currentlyInCount: 0,
            lateCount: 0,
            checkedOutCount: 0,
            absentCount: 0,
            activeCardsCount: 1,
            employeesWithoutCardCount: 0,
          },
          board: null,
          activeEnrollment: null,
          departmentBreakdown: [],
          recentScans: [],
          todayRoster: [],
        });
      }
      if (url.endsWith("/api/projects/proj-1/attendly/employees")) {
        return jsonResponse({
          employees: [
            {
              id: "emp-1",
              employee_code: "EMP-001",
              full_name: "Tariq Hasan",
              department: "Engineering",
              designation: null,
              email: "tariq@example.com",
              phone: null,
              status: "active",
              notes: null,
              created_at: "2026-11-29T08:00:00Z",
              activeCard: cards[0],
              card: cards[0],
            },
          ],
        });
      }
      if (url.endsWith("/api/projects/proj-1/attendly/cards") && method === "GET") {
        return jsonResponse({ cards });
      }
      if (url.endsWith("/api/projects/proj-1/attendly/records") && method === "GET") {
        return jsonResponse({ events: [] });
      }
      if (url.endsWith("/api/projects/proj-1/attendly/policy") && method === "GET") {
        return jsonResponse({
          policy: {
            attendanceMode: "check_in_out",
            checkInOpenTime: "07:00",
            checkInCloseTime: "17:00",
            workStartTime: "09:00",
            workEndTime: "17:00",
            lateGraceMinutes: 15,
            allowLateCheckIn: true,
            allowAfterHoursCheckIn: false,
            checkOutOpenTime: "07:00",
            checkOutCloseTime: "23:59",
            earlyDepartureGraceMinutes: 0,
            allowEarlyCheckout: true,
            allowLateCheckout: true,
            minCheckoutIntervalMinutes: 5,
            scanDebounceSeconds: 10,
            repeatCheckInPolicy: "ignore",
            allowRepeatCheckInAfterCheckout: false,
            workingDays: [1, 2, 3, 4, 5],
            enforceWorkingDays: false,
            rejectedScanBehavior: "reject",
            timezone: "Asia/Dhaka",
          },
          version: 3,
          fingerprint: "deadbeef",
          timezone: "Asia/Dhaka",
          history: [],
        });
      }

      // Manual registration must go to /cards/manual.
      if (url.endsWith("/api/projects/proj-1/attendly/cards/manual") && method === "POST") {
        return jsonResponse({ card: { id: "card-2", ...body } }, 201);
      }

      if (
        url.match(/\/api\/projects\/proj-1\/attendly\/cards\/[^/]+$/) &&
        method === "PATCH"
      ) {
        overrides.onDeactivate?.(body);
        const status = body?.status === "active" ? "active" : "deactivated";
        return jsonResponse({
          ok: true,
          card: { id: "card-1", status, card_uid: "A1B2C3D4" },
          message: status === "active" ? "RFID card reactivated." : "RFID card deactivated.",
        });
      }

      if (url.endsWith("/api/projects/proj-1/attendly/enrollments") && method === "POST") {
        overrides.onEnrollmentStart?.(body);
        return jsonResponse({
          enrollment: {
            id: "sess-1",
            status: "awaiting_scan",
            employee_id: null,
            detected_card_uid: null,
            registered_card_id: null,
            error_message: null,
            failure_reason: null,
            expires_at: new Date(Date.now() + 90_000).toISOString(),
            replace_card_id: null,
          },
          remainingSeconds: 90,
          terminal: false,
        }, 201);
      }

      // "Save Card" on an association-pending session.
      if (url.match(/\/api\/projects\/proj-1\/attendly\/enrollments\/sess-1\/save$/) && method === "POST") {
        overrides.onEnrollmentSave?.(body);
        return jsonResponse({
          enrollment: {
            id: "sess-1",
            status: "completed",
            employee_id: (body?.employeeId as string) ?? null,
            detected_card_uid: "04:A1:B2:C3",
            registered_card_id: "card-9",
            error_message: null,
            failure_reason: null,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            replace_card_id: null,
          },
          card: {
            id: "card-9",
            card_uid: "04:A1:B2:C3",
            card_label: "New Badge",
            status: "active",
          },
          remainingSeconds: 60,
          terminal: true,
        });
      }

      if (url.match(/\/api\/projects\/proj-1\/attendly\/enrollments\/sess-1$/)) {
        const status = overrides.enrollmentStatus();
        const row = {
          id: "sess-1",
          employee_id: null,
          registered_card_id: null,
          error_message: null,
          failure_reason: null,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          replace_card_id: null,
        };
        if (status === "completed") {
          return jsonResponse({
            enrollment: {
              ...row,
              status: "completed",
              employee_id: "emp-1",
              detected_card_uid: "04:A1:B2:C3",
              registered_card_id: "card-9",
            },
            card: {
              id: "card-9",
              card_uid: "04:A1:B2:C3",
              card_label: "New Badge",
              status: "active",
            },
            remainingSeconds: 60,
            terminal: true,
          });
        }
        if (status === "detected") {
          return jsonResponse({
            enrollment: {
              ...row,
              status: "detected",
              detected_card_uid: "04:A1:B2:C3",
            },
            card: null,
            remainingSeconds: 70,
            terminal: false,
          });
        }
        if (status === "conflict") {
          return jsonResponse({
            enrollment: {
              ...row,
              status: "conflict",
              detected_card_uid: "04:A1:B2:C3",
              failure_reason: "Card Already Registered. Use another card.",
            },
            card: null,
            remainingSeconds: 55,
            terminal: true,
          });
        }
        return jsonResponse({
          enrollment: {
            ...row,
            status: "awaiting_scan",
            detected_card_uid: null,
          },
          card: null,
          remainingSeconds: 80,
          terminal: false,
        });
      }

      if (url.includes("/api/projects/proj-1/attendly/enrollments/sess-1/cancel")) {
        return jsonResponse({ ok: true });
      }

      // --- OTA (Firmware & Updates) ---------------------------------------
      if (url.includes("/api/firmware/releases")) {
        return jsonResponse({ releases: overrides.releases ?? [] });
      }
      if (url.startsWith("/api/firmware/updates")) {
        return jsonResponse({ history: overrides.otaHistory ?? [] });
      }
      if (url.includes("/api/firmware/ota/") && url.endsWith("/cancel") && method === "POST") {
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/firmware/ota") && method === "POST") {
        overrides.onOtaStart?.(body);
        if (overrides.otaStartGate) await overrides.otaStartGate;
        return jsonResponse(
          {
            update: {
              id: "ota-test-1",
              board_instance_id: "board-1",
              release_id: String(
                (body as { releaseId?: string } | null)?.releaseId ?? "rel-1"
              ),
              target_version: "1.3.0",
              firmware_family: "homecoreos-access",
              status: "sending",
              progress_percent: 5,
              error_message: null,
              started_at: "2026-12-01T10:00:00Z",
              completed_at: null,
            },
          },
          201
        );
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;
  }

  it("runs the association-first live flow: detect, assign, save, Success", async () => {
    let pollCount = 0;
    const startBodies: unknown[] = [];
    const saveBodies: unknown[] = [];
    stubBoard({
      enrollmentStatus: () => {
        pollCount += 1;
        // First poll: still waiting for the tap. After that: detected with a
        // UID and no user bound — the association step must appear.
        return pollCount >= 2 ? "detected" : "awaiting_scan";
      },
      onEnrollmentStart: (body) => startBodies.push(body),
      onEnrollmentSave: (body) => saveBodies.push(body),
    });

    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-users"));
    await waitFor(() => expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument());

    // The only registration entry point: one live-enrollment dialog per user.
    await user.click(screen.getByRole("button", { name: /enroll card/i }));
    const startButton = await screen.findByTestId("attendly-start-live-enrollment");
    await user.click(startButton);

    // The session starts WITHOUT a user: association happens after detection.
    await waitFor(() => expect(startBodies).toHaveLength(1));
    expect((startBodies[0] as Record<string, unknown>).employeeId).toBeUndefined();

    // Waiting → detected: the status block shows the UID and the Save/Cancel step.
    await waitFor(() =>
      expect(screen.getByTestId("attendly-enrollment-status")).toHaveAttribute(
        "data-phase",
        expect.stringMatching(/waiting|detected/)
      )
    );
    await waitFor(
      () => expect(screen.getByTestId("attendly-enrollment-associate")).toBeInTheDocument(),
      { timeout: 8000 }
    );
    expect(screen.getByTestId("attendly-detected-uid")).toHaveTextContent("04:A1:B2:C3");

    // The dialog pre-selects the user whose row opened it (the picker can
    // still be changed), and Save posts the association.
    expect(screen.getByTestId("attendly-associate-select")).toHaveValue("emp-1");
    expect(screen.getByTestId("attendly-save-card")).not.toBeDisabled();
    await user.click(screen.getByTestId("attendly-save-card"));

    await waitFor(() => expect(saveBodies).toHaveLength(1));
    const saveBody = saveBodies[0] as Record<string, unknown>;
    expect(saveBody.employeeId).toBe("emp-1");
    expect(saveBody.cardUid).toBeUndefined();

    // Success comes only from the server's committed session + card rows.
    await waitFor(
      () => expect(screen.getByTestId("attendly-enrollment-success")).toBeInTheDocument(),
      { timeout: 8000 }
    );
    expect(screen.getAllByText(/04:A1:B2:C3/).length).toBeGreaterThan(0);
    expect(screen.getByText(/assigned to Tariq Hasan/i)).toBeInTheDocument();
    // The old bug: the modal stayed on "Waiting for card tap...".
    expect(screen.queryByText(/waiting for card tap/i)).not.toBeInTheDocument();
  }, 20000);

  it("deactivates by database id and only reports success after the server confirms", async () => {
    const bodies: unknown[] = [];
    stubBoard({
      enrollmentStatus: () => "awaiting_scan",
      onDeactivate: (body) => bodies.push(body),
    });

    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-users"));
    await waitFor(() => expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument());

    await user.click(screen.getByTestId("deactivate-card-emp-1"));

    await waitFor(() => expect(bodies).toHaveLength(1));
    const body = bodies[0] as Record<string, unknown>;
    // The card's database id, not its UID, and the token the Worker accepts.
    expect(body.cardId).toBe("card-1");
    expect(body.status).toBe("deactivated");
  });

  it("blocks a card the server reports as already registered", async () => {
    let pollCount = 0;
    stubBoard({
      enrollmentStatus: () => {
        pollCount += 1;
        return pollCount >= 2 ? "conflict" : "awaiting_scan";
      },
    });

    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-users"));
    await waitFor(() => expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /enroll card/i }));
    await user.click(await screen.findByTestId("attendly-start-live-enrollment"));

    // The conflict is terminal: the dialog must show the server's refusal and
    // never a success state, and the association step must not appear. (The
    // refusal appears both as a toast and in the dialog, so count matches.)
    await waitFor(
      () => expect(screen.getAllByText(/use another card/i).length).toBeGreaterThan(0),
      { timeout: 8000 }
    );
    expect(screen.getAllByText(/already registered/i).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("attendly-enrollment-success")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attendly-enrollment-associate")).not.toBeInTheDocument();
  }, 20000);

  it("keeps Settings sectioned with the wiring diagram collapsed until asked", async () => {
    stubBoard({ enrollmentStatus: () => "awaiting_scan" });
    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-settings"));

    // The five redesigned groups are all present.
    await waitFor(() => expect(screen.getByTestId("attendly-board-hardware")).toBeInTheDocument());
    expect(screen.getByTestId("attendly-policy-editor")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-rfid-users")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-firmware-updates")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-diagnostics")).toBeInTheDocument();

    // The wiring schematic is collapsed by default…
    expect(screen.queryByTestId("project-board-wiring-diagram")).not.toBeInTheDocument();
    const toggle = screen.getByTestId("attendly-wiring-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent(/view wiring diagram/i);

    // …and expands in place via the explicit control.
    await user.click(toggle);
    await waitFor(() =>
      expect(screen.getByTestId("project-board-wiring-diagram")).toBeInTheDocument()
    );
    expect(screen.getByTestId("attendly-wiring-toggle")).toHaveTextContent(
      /hide wiring diagram/i
    );
    expect(screen.getByTestId("attendly-wiring-toggle")).toHaveAttribute("aria-expanded", "true");

    await user.click(screen.getByTestId("attendly-wiring-toggle"));
    await waitFor(() =>
      expect(screen.queryByTestId("project-board-wiring-diagram")).not.toBeInTheDocument()
    );
  });

  it("renders the attendance policy editor with the saved version", async () => {
    stubBoard({ enrollmentStatus: () => "awaiting_scan" });
    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-settings"));

    await waitFor(() => expect(screen.getByTestId("attendly-policy-editor")).toBeInTheDocument());
    // Compact by default: the form and its version badge live behind Edit.
    expect(screen.queryByTestId("attendly-policy-fields")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attendly-policy-save")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("attendly-policy-edit"));
    expect(screen.getByText("v3")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-save")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-cancel")).toBeInTheDocument();
  });
describe("Attendly OTA: confirmation, duplicate-click safety, persistent progress", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
  });

  const RELEASE_1_3_0 = {
    id: "rel-1",
    version: "1.3.0",
    firmware_family: "homecoreos-access",
    channel: "stable",
    changelog: "Bug fixes",
    is_published: true,
    created_at: "2026-11-30T10:00:00Z",
    published_at: "2026-11-30T10:00:00Z",
    release_notes: null,
    file_size_bytes: 1_000_000,
    checksum_sha256: "abc",
  };

  function job(overrides: Record<string, unknown>) {
    return {
      id: "ota-h-1",
      board_instance_id: "board-1",
      release_id: "rel-1",
      target_version: "1.3.0",
      firmware_family: "homecoreos-access",
      status: "downloading",
      progress_percent: 42,
      error_message: null,
      started_at: "2026-12-01T10:00:00Z",
      completed_at: null,
      ...overrides,
    };
  }

  async function openFirmwareSection(opts: {
    releases?: unknown[];
    otaHistory?: unknown[];
    onOtaStart?: (body: unknown) => void;
    otaStartGate?: Promise<unknown>;
  }) {
    stubBoard({ enrollmentStatus: () => "awaiting_scan", ...opts });
    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-settings"));
    await waitFor(() =>
      expect(screen.getByTestId("attendly-firmware-updates")).toBeInTheDocument()
    );
    return user;
  }

  it("opens a confirmation dialog with versions + power warning and starts exactly one job", async () => {
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const otaStarts: unknown[] = [];
    const user = await openFirmwareSection({
      releases: [RELEASE_1_3_0],
      onOtaStart: (body) => otaStarts.push(body),
      otaStartGate: gate,
    });

    // Update must not fire anything by itself — it only opens the dialog.
    await user.click(screen.getByTestId("attendly-ota-update-1.3.0"));
    expect(await screen.findByText("Update reader firmware?")).toBeInTheDocument();
    expect(screen.getByText(/Installed version:/)).toBeInTheDocument();
    // The dialog and the section's version line both show the installed one.
    expect(screen.getAllByText("1.0.0").length).toBeGreaterThan(0);
    expect(screen.getByText(/Target version:/)).toBeInTheDocument();
    expect(screen.getAllByText(/v1\.3\.0/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Keep the reader powered on/)).toBeInTheDocument();
    expect(otaStarts).toHaveLength(0);

    // First click starts the job (response gated so the button stays busy);
    // a second click while busy must not create a duplicate job.
    await user.click(screen.getByTestId("attendly-ota-confirm"));
    await waitFor(() => expect(otaStarts).toHaveLength(1));
    expect(otaStarts[0]).toEqual({ releaseId: "rel-1" });
    await user.click(screen.getByTestId("attendly-ota-confirm"));
    expect(otaStarts).toHaveLength(1);

    releaseGate!();
    await waitFor(() =>
      expect(screen.queryByText("Update reader firmware?")).not.toBeInTheDocument()
    );

    // The pipeline is live immediately (sending stage), and every Update
    // button is locked while a job is running.
    await waitFor(() =>
      expect(screen.getByTestId("attendly-ota-progress")).toBeInTheDocument()
    );
    expect(screen.getAllByText("Sending").length).toBeGreaterThan(0);
    const locked = screen.getByTestId("attendly-ota-update-1.3.0");
    expect(locked).toBeDisabled();
    expect(locked).toHaveTextContent(/Update in progress/i);
  });

  it("restores a running job from history after a refresh and shows real progress", async () => {
    await openFirmwareSection({
      releases: [RELEASE_1_3_0],
      otaHistory: [job({ status: "downloading", progress_percent: 42 })],
    });

    await waitFor(() =>
      expect(screen.getByTestId("attendly-ota-progress")).toBeInTheDocument()
    );
    expect(screen.getAllByText("Downloading").length).toBeGreaterThan(0);
    expect(screen.getAllByText("42%").length).toBeGreaterThan(0);
    expect(screen.getByTestId("attendly-ota-update-1.3.0")).toBeDisabled();
  });

  it("holds a succeeded job at Rebooting until the reader confirms the target version", async () => {
    // Server says succeeded, but the workspace still sees the old firmware —
    // the UI must not claim Completed before the version match.
    await openFirmwareSection({
      releases: [RELEASE_1_3_0],
      otaHistory: [
        job({
          status: "succeeded",
          progress_percent: 100,
          // Relative to "now": terminal outcomes only surface for 30 minutes,
          // exactly like a real refresh right after the reboot.
          completed_at: new Date(Date.now() - 60_000).toISOString(),
        }),
      ],
    });

    await waitFor(() =>
      expect(screen.getByTestId("attendly-ota-progress")).toBeInTheDocument()
    );
    expect(screen.getAllByText("Rebooting").length).toBeGreaterThan(0);
    // No 100% badge and no "Completed" claim until the version is confirmed —
    // the stepper's static step labels are not a status claim.
    expect(screen.queryByText("100%")).not.toBeInTheDocument();
    expect(
      screen.queryByText("The reader is running the target firmware.")
    ).not.toBeInTheDocument();
  });

  it("surfaces a failed job with its error and Retry re-opens the confirmation", async () => {
    const user = await openFirmwareSection({
      releases: [RELEASE_1_3_0],
      otaHistory: [
        job({
          status: "failed",
          progress_percent: 61,
          error_message: "Download stalled: connection reset",
          completed_at: new Date(Date.now() - 60_000).toISOString(),
        }),
      ],
    });

    await waitFor(() =>
      expect(screen.getByTestId("attendly-ota-progress")).toBeInTheDocument()
    );
    expect(screen.getByText(/Download stalled: connection reset/)).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: /retry/i });
    await user.click(retry);
    expect(await screen.findByText("Update reader firmware?")).toBeInTheDocument();
    expect(screen.getByText(/Target version:/)).toBeInTheDocument();
  });
});
});

describe("Attendly policy editor validation", () => {
  it("blocks save when working days are emptied, and shows the reason", async () => {
    // The Worker rejects an empty working-day list; catching it in the editor
    // avoids a round trip that reads like a server fault.
    const { AttendlyPolicyEditor } = await import("./AttendlyPolicyEditor");
    const user = userEvent.setup();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/projects/proj-1/attendly/policy") && method === "GET") {
        return jsonResponse({
          policy: {
            attendanceMode: "check_in_out",
            checkInOpenTime: "07:00",
            checkInCloseTime: "17:00",
            workStartTime: "09:00",
            workEndTime: "17:00",
            lateGraceMinutes: 15,
            allowLateCheckIn: true,
            allowAfterHoursCheckIn: false,
            checkOutOpenTime: "07:00",
            checkOutCloseTime: "23:59",
            earlyDepartureGraceMinutes: 0,
            allowEarlyCheckout: true,
            allowLateCheckout: true,
            minCheckoutIntervalMinutes: 5,
            scanDebounceSeconds: 10,
            repeatCheckInPolicy: "ignore",
            allowRepeatCheckInAfterCheckout: false,
            workingDays: [1],
            // Enforcement on so the day selector is visible — the empty-list
            // guard is about the stored policy, not the toggle.
            enforceWorkingDays: true,
            rejectedScanBehavior: "reject",
            timezone: "UTC",
          },
          version: 1,
          fingerprint: "x",
          timezone: "UTC",
          history: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(<AttendlyPolicyEditor projectId="proj-1" canManage />);
    await waitFor(() => expect(screen.getByTestId("attendly-policy-editor")).toBeInTheDocument());
    await user.click(screen.getByTestId("attendly-policy-edit"));

    // Only Monday is a working day; remove it.
    await user.click(screen.getByTestId("policy-day-1"));

    await waitFor(() =>
      expect(screen.getByText(/at least one working day/i)).toBeInTheDocument()
    );
    expect(screen.getByTestId("attendly-policy-save")).toBeDisabled();
  });

  it("is read-only for a user who cannot manage the project", async () => {
    const { AttendlyPolicyEditor } = await import("./AttendlyPolicyEditor");
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        policy: {
          attendanceMode: "check_in_out",
          checkInOpenTime: "07:00",
          checkInCloseTime: "17:00",
          workStartTime: "09:00",
          workEndTime: "17:00",
          lateGraceMinutes: 15,
          allowLateCheckIn: true,
          allowAfterHoursCheckIn: false,
          checkOutOpenTime: "07:00",
          checkOutCloseTime: "23:59",
          earlyDepartureGraceMinutes: 0,
          allowEarlyCheckout: true,
          allowLateCheckout: true,
          minCheckoutIntervalMinutes: 5,
          scanDebounceSeconds: 10,
          repeatCheckInPolicy: "ignore",
          allowRepeatCheckInAfterCheckout: false,
          workingDays: [1, 2, 3, 4, 5],
          enforceWorkingDays: false,
          rejectedScanBehavior: "reject",
          timezone: "UTC",
        },
        version: 2,
        fingerprint: "y",
        timezone: "UTC",
        history: [],
      })
    ) as typeof fetch;

    render(<AttendlyPolicyEditor projectId="proj-1" canManage={false} />);
    await waitFor(() => expect(screen.getByTestId("attendly-policy-editor")).toBeInTheDocument());
    // A read-only user still gets the compact heading with a View control…
    await user.click(screen.getByTestId("attendly-policy-edit"));
    expect(screen.getByTestId("attendly-policy-fields")).toBeInTheDocument();
    // …but the save control must not be offered at all.
    expect(screen.queryByTestId("attendly-policy-save")).not.toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-cancel")).toBeInTheDocument();
  });
describe("Attendly policy compact editor", () => {
  const TEST_POLICY = {
    attendanceMode: "check_in_out",
    checkInOpenTime: "07:00",
    checkInCloseTime: "17:00",
    workStartTime: "09:00",
    workEndTime: "17:00",
    lateGraceMinutes: 15,
    allowLateCheckIn: true,
    allowAfterHoursCheckIn: false,
    checkOutOpenTime: "07:00",
    checkOutCloseTime: "23:59",
    earlyDepartureGraceMinutes: 0,
    allowEarlyCheckout: true,
    allowLateCheckout: true,
    minCheckoutIntervalMinutes: 5,
    scanDebounceSeconds: 10,
    repeatCheckInPolicy: "ignore",
    allowRepeatCheckInAfterCheckout: false,
    workingDays: [1, 2, 3, 4, 5],
    enforceWorkingDays: false,
    rejectedScanBehavior: "reject",
    timezone: "UTC",
  };

  const PUBLISHED_SYNC = {
    assigned: true,
    attempted: true,
    published: true,
    queuedForReconnect: false,
    skippedReason: null,
    error: null,
  };

  /** Scripted policy API: GET / PUT / POST …/policy/sync with call logging. */
  function stubPolicyFetch(
    opts: {
      saveBoardSync?: Record<string, unknown>;
      syncResult?: Record<string, unknown>;
    } = {}
  ) {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url}`);
      if (url.endsWith("/attendly/policy/sync") && method === "POST") {
        return jsonResponse({
          boardSync: opts.syncResult ?? PUBLISHED_SYNC,
        });
      }
      if (url.endsWith("/attendly/policy") && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          ok: true,
          policy: body,
          version: 4,
          fingerprint: "cafebabe",
          changed: true,
          timezone: "UTC",
          boardSync: opts.saveBoardSync ?? PUBLISHED_SYNC,
        });
      }
      if (url.endsWith("/attendly/policy") && method === "GET") {
        return jsonResponse({
          policy: TEST_POLICY,
          version: 3,
          fingerprint: "deadbeef",
          timezone: "UTC",
          history: [],
          boardSync: {
            assigned: true,
            online: true,
            pendingConfigSync: false,
            lastPublishedAt: "2026-12-01T10:00:00Z",
          },
        });
      }
      return jsonResponse({});
    }) as typeof fetch;
    return calls;
  }

  async function openEditor(canManage = true) {
    const { AttendlyPolicyEditor } = await import("./AttendlyPolicyEditor");
    render(<AttendlyPolicyEditor projectId="proj-1" canManage={canManage} />);
    await waitFor(() =>
      expect(screen.getByTestId("attendly-policy-editor")).toBeInTheDocument()
    );
    return AttendlyPolicyEditor;
  }

  it("shows the saved-policy summary and Edit control until the user opens the form", async () => {
    stubPolicyFetch();
    await openEditor();

    expect(screen.getByTestId("attendly-policy-edit")).toBeInTheDocument();
    // Read-first: the saved rules are always visible, the form never is.
    expect(screen.getByTestId("attendly-policy-summary")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-summary")).toHaveTextContent(
      "Check-in & check-out"
    );
    expect(screen.getByTestId("attendly-policy-board-state")).toHaveTextContent(
      /reader online/i
    );
    expect(screen.queryByTestId("attendly-policy-fields")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attendly-policy-save")).not.toBeInTheDocument();
    // No policy *field* is rendered permanently on the Settings page.
    expect(screen.queryByText("Check-in opens")).not.toBeInTheDocument();
    expect(screen.queryByText("Working days")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Minimum time between scans (minutes)")
    ).not.toBeInTheDocument();
  });

  it("expands main + advanced fields on Edit, hides removed knobs, and Cancel collapses without saving", async () => {
    const calls = stubPolicyFetch();
    const user = userEvent.setup();
    await openEditor();

    await user.click(screen.getByTestId("attendly-policy-edit"));
    expect(screen.getByTestId("attendly-policy-fields")).toBeInTheDocument();
    // Main section: mode, timezone, windows, grace, working-day enforcement.
    expect(screen.getByText("Check-in opens")).toBeInTheDocument();
    expect(screen.getByText("Workspace timezone")).toBeInTheDocument();
    expect(screen.getByText("Late grace (minutes)")).toBeInTheDocument();
    expect(screen.getByTestId("policy-allow-late")).toBeInTheDocument();
    expect(screen.getByTestId("policy-enforce-working-days")).toBeInTheDocument();
    // Day selector only appears once enforcement is enabled.
    expect(screen.queryByText("Working days")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("policy-enforce-working-days"));
    expect(screen.getByText("Working days")).toBeInTheDocument();
    expect(screen.getByTestId("policy-day-1")).toBeInTheDocument();
    // Advanced section starts collapsed and holds the rarely-tuned knobs.
    expect(screen.queryByTestId("attendly-policy-advanced-fields")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("attendly-policy-advanced-toggle"));
    expect(screen.getByTestId("attendly-policy-advanced-fields")).toBeInTheDocument();
    expect(screen.getByText("Early checkout grace (minutes)")).toBeInTheDocument();
    expect(screen.getByText("Duplicate scan window (seconds)")).toBeInTheDocument();
    expect(screen.getByTestId("policy-allow-after-hours")).toBeInTheDocument();
    // Removed from the UI (still stored + enforced server-side).
    expect(
      screen.queryByText("Minimum time between scans (minutes)")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Rejected scan handling")).not.toBeInTheDocument();
    expect(screen.queryByText("Repeat check-in")).not.toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-save")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-cancel")).toBeInTheDocument();
    // The real reader state is shown while editing.
    expect(screen.getByTestId("attendly-policy-board-state")).toHaveTextContent(
      /reader online/i
    );

    await user.click(screen.getByTestId("attendly-policy-cancel"));
    expect(screen.queryByTestId("attendly-policy-fields")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.startsWith("PUT"))).toHaveLength(0);
  });

  it("saves, collapses to a summary, and shows the reader's sync status", async () => {
    const calls = stubPolicyFetch();
    const user = userEvent.setup();
    await openEditor();

    await user.click(screen.getByTestId("attendly-policy-edit"));
    await user.click(screen.getByTestId("attendly-policy-save"));

    await waitFor(() =>
      expect(screen.getByTestId("attendly-policy-summary")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("attendly-policy-fields")).not.toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-summary")).toHaveTextContent("v4");
    expect(screen.getByTestId("attendly-policy-summary")).toHaveTextContent(
      "Check-in & check-out"
    );
    const sync = await screen.findByTestId("attendly-policy-sync");
    expect(sync).toHaveAttribute("data-state", "published");
    expect(calls.filter((c) => c.startsWith("PUT"))).toHaveLength(1);
  });

  it("warns when the reader sync fails and retry re-pushes successfully", async () => {
    const calls = stubPolicyFetch({
      saveBoardSync: {
        assigned: true,
        attempted: true,
        published: false,
        queuedForReconnect: false,
        skippedReason: null,
        error: "MQTT publish failed",
      },
      syncResult: PUBLISHED_SYNC,
    });
    const user = userEvent.setup();
    await openEditor();

    await user.click(screen.getByTestId("attendly-policy-edit"));
    await user.click(screen.getByTestId("attendly-policy-save"));

    const failed = await screen.findByTestId("attendly-policy-sync");
    expect(failed).toHaveAttribute("data-state", "error");
    expect(failed).toHaveTextContent(/reader sync failed: mqtt publish failed/i);
    expect(screen.getByTestId("attendly-policy-sync-retry")).toBeInTheDocument();

    await user.click(screen.getByTestId("attendly-policy-sync-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("attendly-policy-sync")).toHaveAttribute(
        "data-state",
        "published"
      )
    );
    expect(
      calls.some((c) => c.startsWith("POST") && c.includes("/attendly/policy/sync"))
    ).toBe(true);
  });
});
});
