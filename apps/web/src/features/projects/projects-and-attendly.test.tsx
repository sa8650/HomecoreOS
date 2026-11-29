import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENDLY_PROJECT_TEMPLATE,
  VERIFIED_BOARD_CATALOG,
  buildProjectBoardWiringPlan,
  evaluateBoardForProjectTemplate,
} from "@homecoreos/shared";
import { invalidateApiCache } from "@/lib/api";
import { TimezoneContext } from "@/lib/timezone";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import { ProjectsHubPage } from "./ProjectsHubPage";
import { ProjectInstallWizardPage } from "./ProjectInstallWizardPage";
import { AttendlyWorkspacePage } from "./AttendlyWorkspacePage";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Projects Hub, 7-Step Hardware Wizard, Wiring Diagram & Attendly UI", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
  });

  it("renders ProjectBoardWiringDiagram with BoardVectorSvg, 3.3V RC522 safety warning, and exact pin schedule", () => {
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evaluation = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const plan = buildProjectBoardWiringPlan(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE,
      evaluation.defaultPinsWithDisplay,
      "ssd1306_oled"
    );

    render(<ProjectBoardWiringDiagram boardSpec={devkit} wiringPlan={plan} />);

    expect(
      screen.getByTestId("project-board-wiring-diagram")
    ).toBeInTheDocument();
    expect(screen.getByText(/CRITICAL VOLTAGE RULE/i)).toBeInTheDocument();
    expect(screen.getByText(/Conflict-Free Pinout/i)).toBeInTheDocument();
    expect(screen.getAllByText(/MFRC522 RFID Reader/i).length).toBeGreaterThan(
      0
    );
    expect(
      screen.getByText(/Exact Pin-to-Pin Wiring Schedule/i)
    ).toBeInTheDocument();
  });

  it("renders ProjectsHubPage with installed projects, setup drafts, and quick-start project creation", async () => {
    const user = userEvent.setup();
    const navigatedPaths: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/projects") && method === "GET") {
        return jsonResponse({
          projects: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              account_id: "acc-1",
              home_id: null,
              template_id: ATTENDLY_PROJECT_TEMPLATE.id,
              template_slug: "attendly",
              name: "HQ Lobby Attendly",
              status: "active",
              setup_step: 7,
              setup_completed_at: "2026-11-28T08:00:00Z",
              selected_board_profile_id: "bp-1",
              selected_board_slug: "esp32-devkitc-v4",
              board_instance_id: "bi-1",
              pending_replacement_board_id: null,
              installed_firmware_version: "1.0.0",
              firmware_install_status: "installed",
              firmware_install_method: "web_serial",
              pin_config: {},
              display_type: "none",
              component_checklist: {},
              assembly_checklist: {},
              hardware_test_status: "passed",
              hardware_tested_at: "2026-11-28T08:00:00Z",
              timezone: "UTC",
              settings: {
                workStartTime: "09:00",
                workEndTime: "18:00",
                lateGraceMinutes: 15,
                earlyDepartureGraceMinutes: 15,
                minCheckoutIntervalMinutes: 5,
                attendanceMode: "check_in_out",
                scanDebounceSeconds: 4,
                allowDuplicateCheckIn: false,
                locationLabel: "Ground Reception",
              },
              last_activity_at: "2026-11-28T09:00:00Z",
              created_at: "2026-11-28T08:00:00Z",
              updated_at: "2026-11-28T09:00:00Z",
              template: ATTENDLY_PROJECT_TEMPLATE,
              board: {
                id: "bi-1",
                name: "HQ Reader",
                board_model: "ESP32-DevKitC V4",
                board_profile_id: "bp-1",
                chip_variant: "ESP32-WROOM-32E",
                status: "online",
                pairing_status: "paired",
                wifi_connected: true,
                mqtt_connected: true,
                wifi_rssi: -52,
                firmware_version: "1.0.0",
                reported_firmware_family: "homecoreos-access",
                last_communication_at: "2026-11-28T09:00:00Z",
                last_heartbeat_at: "2026-11-28T09:00:00Z",
              },
              metrics: {
                activeEmployees: 12,
                activeCards: 12,
                presentToday: 10,
                lateToday: 2,
                checkedOutToday: 1,
                absentToday: 2,
                localDate: "2026-11-28",
              },
            },
          ],
        });
      }

      if (url.endsWith("/api/projects/templates") && method === "GET") {
        return jsonResponse({
          templates: [
            {
              ...ATTENDLY_PROJECT_TEMPLATE,
              compatibleBoardCount: 20,
              compatibleBoards: [],
              incompatibleBoards: [],
            },
          ],
        });
      }

      if (url.endsWith("/api/projects") && method === "POST") {
        return jsonResponse(
          {
            project: {
              id: "22222222-2222-4222-8222-222222222222",
              name: "Factory Floor Attendly",
            },
          },
          201
        );
      }

      return jsonResponse({ error: `Unhandled ${method} ${url}` }, 404);
    }) as typeof fetch;

    render(
      <TimezoneContext.Provider value="UTC">
        <ProjectsHubPage
          canManage={true}
          onNavigate={(p) => navigatedPaths.push(p)}
        />
      </TimezoneContext.Provider>
    );

    await waitFor(() => {
      expect(screen.getByText("HQ Lobby Attendly")).toBeInTheDocument();
    });

    expect(screen.getByText("Board Online")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Install Attendly/i })
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Install Attendly/i }));
    const nameInput = await screen.findByLabelText(/Project Name/i);
    await user.clear(nameInput);
    await user.type(nameInput, "Factory Floor Attendly");
    await user.click(
      screen.getByRole("button", { name: /Launch 7-Step Setup Wizard/i })
    );

    await waitFor(() => {
      expect(navigatedPaths).toContain(
        "/projects/22222222-2222-4222-8222-222222222222/setup"
      );
    });
  });

  it("renders ProjectInstallWizardPage at Step 3 with live pin schematic and queries ?firmwareFamily=homecoreos-access on Step 5", async () => {
    const user = userEvent.setup();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evalDevkit = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const plan = buildProjectBoardWiringPlan(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE,
      evalDevkit.defaultPins,
      "none"
    );

    const requestedUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      requestedUrls.push(`${method} ${url}`);

      if (
        url.endsWith("/api/projects/33333333-3333-4333-8333-333333333333") &&
        method === "GET"
      ) {
        return jsonResponse({
          project: {
            id: "33333333-3333-4333-8333-333333333333",
            account_id: "acc-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Lab Attendly",
            status: "setup_in_progress",
            setup_step: 5,
            setup_completed_at: null,
            selected_board_profile_id: "bp-devkit",
            selected_board_slug: "esp32-devkitc-v4",
            board_instance_id: "bi-devkit",
            pending_replacement_board_id: null,
            installed_firmware_version: null,
            firmware_install_status: "pending",
            firmware_install_method: null,
            pin_config: evalDevkit.defaultPins,
            display_type: "none",
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "untested",
            hardware_tested_at: null,
            timezone: "UTC",
            settings: {
              workStartTime: "09:00",
              workEndTime: "18:00",
              lateGraceMinutes: 15,
              earlyDepartureGraceMinutes: 15,
              minCheckoutIntervalMinutes: 5,
              attendanceMode: "check_in_out",
              scanDebounceSeconds: 4,
              allowDuplicateCheckIn: false,
            },
            last_activity_at: "2026-11-28T09:00:00Z",
            created_at: "2026-11-28T08:00:00Z",
            updated_at: "2026-11-28T09:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: {
            id: "bi-devkit",
            name: "Lab Reader",
            board_model: "ESP32-DevKitC V4",
            board_profile_id: "bp-devkit",
            chip_variant: "ESP32-WROOM-32E",
            status: "pending",
            pairing_status: "pending",
            wifi_connected: false,
            mqtt_connected: false,
            wifi_rssi: null,
            firmware_version: null,
            reported_firmware_family: null,
            last_communication_at: null,
            last_heartbeat_at: null,
          },
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: plan,
          events: [],
        });
      }

      if (url.endsWith("/api/projects/templates/attendly") && method === "GET") {
        return jsonResponse({
          template: {
            ...ATTENDLY_PROJECT_TEMPLATE,
            compatibleBoardCount: 1,
            compatibleBoards: [],
            incompatibleBoards: [],
          },
          compatibleBoards: [
            {
              boardProfileId: "bp-devkit",
              ...evalDevkit,
            },
          ],
          incompatibleBoards: [],
        });
      }

      if (url.includes("/api/firmware/releases")) {
        return jsonResponse({ releases: [] });
      }
      if (url.endsWith("/api/boards")) {
        return jsonResponse({ boards: [] });
      }
      if (url.endsWith("/api/board-profiles/custom")) {
        return jsonResponse({ boards: [] });
      }

      return jsonResponse({});
    }) as typeof fetch;

    render(
      <TimezoneContext.Provider value="UTC">
        <ProjectInstallWizardPage
          projectId="33333333-3333-4333-8333-333333333333"
          canManage={true}
          onNavigate={() => {}}
        />
      </TimezoneContext.Provider>
    );

    // Step 5 loads UsbFlashWizard locked to firmwareFamily=homecoreos-access
    await waitFor(() => {
      expect(
        requestedUrls.some((u) =>
          u.includes("/api/firmware/releases?firmwareFamily=homecoreos-access")
        )
      ).toBe(true);
    });

    // Jump back to Step 3 to inspect interactive wiring diagram
    await user.click(screen.getByRole("button", { name: /Wiring & Pins/i }));
    await waitFor(() => {
      expect(
        screen.getByTestId("project-board-wiring-diagram")
      ).toBeInTheDocument();
    });
  });

  it("renders AttendlyWorkspacePage 8 tabs, adds an employee, and launches live ESP32 card enrollment", async () => {
    const user = userEvent.setup();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evalDevkit = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const plan = buildProjectBoardWiringPlan(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE,
      evalDevkit.defaultPins,
      "none"
    );

    let enrollmentStarted = false;
    let employeeCreated = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (
        url.endsWith("/api/projects/44444444-4444-4444-8444-444444444444") &&
        method === "GET"
      ) {
        return jsonResponse({
          project: {
            id: "44444444-4444-4444-8444-444444444444",
            account_id: "acc-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Engineering Attendly",
            status: "active",
            setup_step: 7,
            setup_completed_at: "2026-11-28T08:00:00Z",
            selected_board_profile_id: "bp-devkit",
            selected_board_slug: "esp32-devkitc-v4",
            board_instance_id: "bi-devkit",
            pending_replacement_board_id: null,
            installed_firmware_version: "1.0.0",
            firmware_install_status: "installed",
            firmware_install_method: "web_serial",
            pin_config: evalDevkit.defaultPins,
            display_type: "none",
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "passed",
            hardware_tested_at: "2026-11-28T08:00:00Z",
            timezone: "UTC",
            settings: {
              workStartTime: "09:00",
              workEndTime: "18:00",
              lateGraceMinutes: 15,
              earlyDepartureGraceMinutes: 15,
              minCheckoutIntervalMinutes: 5,
              attendanceMode: "check_in_out",
              scanDebounceSeconds: 4,
              allowDuplicateCheckIn: false,
              locationLabel: "Floor 3",
            },
            last_activity_at: "2026-11-28T09:00:00Z",
            created_at: "2026-11-28T08:00:00Z",
            updated_at: "2026-11-28T09:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: {
            id: "bi-devkit",
            name: "Floor 3 Reader",
            board_model: "ESP32-DevKitC V4",
            board_profile_id: "bp-devkit",
            chip_variant: "ESP32-WROOM-32E",
            status: "online",
            pairing_status: "paired",
            wifi_connected: true,
            mqtt_connected: true,
            wifi_rssi: -49,
            firmware_version: "1.0.0",
            reported_firmware_family: "homecoreos-access",
            last_communication_at: "2026-11-28T09:05:00Z",
            last_heartbeat_at: "2026-11-28T09:05:00Z",
          },
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: plan,
          events: [],
        });
      }

      if (url.endsWith("/attendly/overview") && method === "GET") {
        return jsonResponse({
          localDate: "2026-11-28",
          localTime: "09:15",
          timezone: "UTC",
          kpis: {
            totalActiveEmployees: 1,
            presentCount: 1,
            currentlyInCount: 1,
            lateCount: 0,
            checkedOutCount: 0,
            absentCount: 0,
            activeCardsCount: 1,
            employeesWithoutCardCount: 0,
          },
          board: null,
          activeEnrollment: null,
          departmentBreakdown: [],
          recentScans: [
            {
              id: "scan-1",
              event_id: "ev-1",
              card_uid: "04A1B2C3",
              event_type: "check_in",
              accepted: true,
              rejection_reason: null,
              server_received_at: "2026-11-28T08:58:00Z",
              employee_id: "emp-1",
              employeeName: "Tariq Hasan",
              employeeCode: "EMP-001",
              department: "R&D",
            },
          ],
          todayRoster: [
            {
              employeeId: "emp-1",
              employeeCode: "EMP-001",
              fullName: "Tariq Hasan",
              department: "R&D",
              roleTitle: "Hardware Lead",
              cardUid: "04A1B2C3",
              status: "present",
              firstCheckInAt: "2026-11-28T08:58:00Z",
              lastCheckOutAt: null,
              lateMinutes: 0,
              workedMinutes: 17,
            },
          ],
        });
      }

      if (url.endsWith("/attendly/employees") && method === "GET") {
        return jsonResponse({
          employees: [
            {
              id: "emp-1",
              employee_code: "EMP-001",
              full_name: "Tariq Hasan",
              department: "R&D",
              designation: "Hardware Lead",
              email: "tariq@company.com",
              phone: null,
              status: "active",
              notes: null,
              created_at: "2026-11-28T08:00:00Z",
              activeCard: {
                id: "card-1",
                card_uid: "04A1B2C3",
                card_label: "Primary Badge",
                status: "active",
                last_scanned_at: "2026-11-28T08:58:00Z",
              },
            },
          ],
        });
      }

      if (url.endsWith("/attendly/employees") && method === "POST") {
        employeeCreated = true;
        return jsonResponse({ employee: { id: "emp-2" } }, 201);
      }

      if (url.endsWith("/attendly/cards") && method === "GET") {
        return jsonResponse({
          cards: [
            {
              id: "card-1",
              employee_id: "emp-1",
              card_uid: "04A1B2C3",
              card_label: "Primary Badge",
              card_tech: "mifare_classic_uid",
              status: "active",
              last_scanned_at: "2026-11-28T08:58:00Z",
              created_at: "2026-11-28T08:00:00Z",
              employee: {
                id: "emp-1",
                full_name: "Tariq Hasan",
                employee_code: "EMP-001",
                department: "R&D",
                status: "active",
              },
            },
          ],
        });
      }

      if (url.includes("/attendly/records") && method === "GET") {
        return jsonResponse({ records: [] });
      }

      if (url.includes("/attendly/scans") && method === "GET") {
        return jsonResponse({ scans: [] });
      }

      if (url.endsWith("/attendly/enrollments") && method === "POST") {
        enrollmentStarted = true;
        return jsonResponse(
          {
            enrollment: {
              id: "enr-1",
              employee_id: "emp-1",
              board_instance_id: "bi-devkit",
              status: "awaiting_scan",
              scanned_card_uid: null,
              registered_card_id: null,
              error_message: null,
              expires_at: "2026-11-28T10:00:00Z",
              completed_at: null,
            },
          },
          201
        );
      }

      if (url.includes("/attendly/enrollments/enr-1")) {
        return jsonResponse({
          enrollment: {
            id: "enr-1",
            employee_id: "emp-1",
            board_instance_id: "bi-devkit",
            status: "awaiting_scan",
            scanned_card_uid: null,
            registered_card_id: null,
            error_message: null,
            expires_at: "2026-11-28T10:00:00Z",
            completed_at: null,
          },
        });
      }

      return jsonResponse({});
    }) as typeof fetch;

    render(
      <TimezoneContext.Provider value="UTC">
        <AttendlyWorkspacePage
          projectId="44444444-4444-4444-8444-444444444444"
          canManage={true}
          onNavigate={() => {}}
        />
      </TimezoneContext.Provider>
    );

    await waitFor(() => {
      expect(screen.getByText("Engineering Attendly")).toBeInTheDocument();
    });

    expect(screen.getByText("ESP32 Reader Online")).toBeInTheDocument();
    expect(screen.getAllByText("Tariq Hasan").length).toBeGreaterThan(0);

    // Switch to Employees tab and add an employee
    await user.click(screen.getByRole("tab", { name: /Employees/i }));
    await user.click(screen.getByRole("button", { name: /Add Employee/i }));
    const fullNameInput = await screen.findByPlaceholderText("Ayesha Rahman");
    await user.type(fullNameInput, "Nadia Islam");
    await user.click(screen.getByRole("button", { name: /Save Employee/i }));

    await waitFor(() => {
      expect(employeeCreated).toBe(true);
    });

    // Launch live ESP32 card enrollment modal
    await user.click(
      screen.getByRole("button", { name: /Tap Card to Enroll/i })
    );
    await user.click(
      await screen.findByRole("button", { name: /Arm ESP32 Reader/i })
    );

    await waitFor(() => {
      expect(enrollmentStarted).toBe(true);
      expect(
        screen.getByText(/Waiting for Card Tap on ESP32 Reader/i)
      ).toBeInTheDocument();
    });
  });
});
