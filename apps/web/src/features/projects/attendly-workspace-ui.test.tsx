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
    expect(screen.getByText("v3")).toBeInTheDocument();
    expect(screen.getByTestId("attendly-policy-save")).toBeInTheDocument();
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
            enforceWorkingDays: false,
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

    // Only Monday is a working day; remove it.
    await user.click(screen.getByTestId("policy-day-1"));

    await waitFor(() =>
      expect(screen.getByText(/at least one working day/i)).toBeInTheDocument()
    );
    expect(screen.getByTestId("attendly-policy-save")).toBeDisabled();
  });

  it("is read-only for a user who cannot manage the project", async () => {
    const { AttendlyPolicyEditor } = await import("./AttendlyPolicyEditor");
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
    // The save control must not be offered at all.
    expect(screen.queryByTestId("attendly-policy-save")).not.toBeInTheDocument();
  });
});
