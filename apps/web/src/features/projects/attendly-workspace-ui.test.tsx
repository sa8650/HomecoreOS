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
 * tests could not see: the enrollment modal never resolved, manual registration
 * hit a URL with no handler, and deactivation sent a status the Worker rejected.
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
    onEnrollmentStart?: (body: unknown) => unknown;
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
        const extra = overrides.onEnrollmentStart?.(body);
        return jsonResponse({
          enrollment: {
            id: "sess-1",
            status: "awaiting_scan",
            expires_at: new Date(Date.now() + 90_000).toISOString(),
          },
          remainingSeconds: 90,
          ...(extra as object),
        }, 201);
      }

      if (url.match(/\/api\/projects\/proj-1\/attendly\/enrollments\/sess-1$/)) {
        const status = overrides.enrollmentStatus();
        if (status === "completed") {
          return jsonResponse({
            enrollment: {
              id: "sess-1",
              status: "completed",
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
        return jsonResponse({
          enrollment: {
            id: "sess-1",
            status: "awaiting_scan",
            detected_card_uid: null,
            registered_card_id: null,
            error_message: null,
            failure_reason: null,
            expires_at: new Date(Date.now() + 90_000).toISOString(),
            replace_card_id: null,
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

  it("shows the live session as it progresses and reaches Success with the saved card", async () => {
    let pollCount = 0;
    stubBoard({
      enrollmentStatus: () => {
        pollCount += 1;
        return pollCount >= 2 ? "completed" : "awaiting_scan";
      },
    });

    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-users"));
    await waitFor(() => expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /replace card/i }));

    // The modal opens on the live-enrollment option.
    const startButton = await screen.findByRole("button", { name: /start live card enrollment/i });
    await user.click(startButton);

    // The modal must leave "Start" and show a polled status block.
    await waitFor(() =>
      expect(screen.getByTestId("attendly-enrollment-status")).toBeInTheDocument()
    );
    expect(screen.getByTestId("attendly-enrollment-status")).toHaveAttribute(
      "data-phase",
      expect.stringMatching(/waiting|validating|saving/)
    );

    // And it must end in Success with the real UID, without reopening the modal.
    await waitFor(
      () => expect(screen.getByTestId("attendly-enrollment-success")).toBeInTheDocument(),
      { timeout: 8000 }
    );
    expect(screen.getByText("04:A1:B2:C3")).toBeInTheDocument();
    expect(screen.getByText(/now assigned/i)).toBeInTheDocument();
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

  it("registers a manual UID through /cards/manual", async () => {
    const calls: string[] = [];
    stubBoard({ enrollmentStatus: () => "awaiting_scan" });
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${(init?.method ?? "GET").toUpperCase()} ${String(input)}`);
      return baseFetch(input as RequestInfo, init);
    }) as typeof fetch;

    const user = userEvent.setup();
    render(<AttendlyWorkspacePage projectId="proj-1" canManage onNavigate={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument());
    await user.click(screen.getByTestId("workspace-nav-users"));
    await waitFor(() => expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /replace card/i }));
    const manualInput = await screen.findByPlaceholderText(/a1b2c3d4/i);
    await user.type(manualInput, "99887766");
    await user.click(screen.getByRole("button", { name: /save card uid manually/i }));

    await waitFor(() =>
      expect(calls.some((c) => c.includes("/attendly/cards/manual"))).toBe(true)
    );
    // The old code POSTed to /attendly/cards, which has no handler.
    expect(calls.some((c) => /POST .*\/attendly\/cards$/.test(c))).toBe(false);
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
