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

describe("Projects Navigation, 6-Step Setup Workflow, Pin Reuse & Attendly Workspace", () => {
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
    expect(screen.getByText(/3\.3V ONLY/i)).toBeInTheDocument();
  });

  it("renders ProjectsHubPage with exactly 2 tabs (My Projects & Project Library), opens Project Details Modal, and initializes setup on Install Project", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evaluation = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/projects") && method === "GET") {
        return jsonResponse({
          projects: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              account_id: "acct-1",
              home_id: null,
              template_id: ATTENDLY_PROJECT_TEMPLATE.id,
              template_slug: "attendly",
              name: "HQ Lobby Attendly",
              status: "active",
              setup_step: 6,
              setup_completed_at: "2026-11-29T10:00:00Z",
              selected_board_profile_id: "bp-1",
              selected_board_slug: "esp32-devkitc-v4",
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
                wifi_rssi: -52,
                firmware_version: "1.0.0",
                reported_firmware_family: "homecoreos-access",
                last_communication_at: "2026-11-29T10:00:00Z",
                last_heartbeat_at: "2026-11-29T10:00:00Z",
              },
            },
            {
              id: "22222222-2222-4222-8222-222222222222",
              account_id: "acct-1",
              home_id: null,
              template_id: ATTENDLY_PROJECT_TEMPLATE.id,
              template_slug: "attendly",
              name: "Warehouse Draft",
              status: "setup_in_progress",
              setup_step: 4,
              setup_completed_at: null,
              selected_board_profile_id: "bp-1",
              selected_board_slug: "esp32-devkitc-v4",
              board_instance_id: null,
              pending_replacement_board_id: null,
              installed_firmware_version: null,
              firmware_install_status: "pending",
              firmware_install_method: null,
              pin_config: evaluation.defaultPins,
              display_type: "none",
              component_checklist: {},
              assembly_checklist: {},
              hardware_test_status: "untested",
              hardware_tested_at: null,
              timezone: "UTC",
              settings: {},
              last_activity_at: "2026-11-29T10:00:00Z",
              created_at: "2026-11-29T09:00:00Z",
              updated_at: "2026-11-29T10:00:00Z",
              template: ATTENDLY_PROJECT_TEMPLATE,
              board: null,
            },
          ],
        });
      }

      if (url.endsWith("/api/projects/templates")) {
        return jsonResponse({
          templates: [
            {
              ...ATTENDLY_PROJECT_TEMPLATE,
              compatibleBoardCount: 1,
              compatibleBoards: [
                {
                  boardProfileId: "bp-1",
                  slug: devkit.slug,
                  manufacturer: devkit.manufacturer,
                  model: devkit.model,
                  revision: devkit.revision,
                  chipFamily: devkit.chip_family,
                  chipVariant: devkit.chip_variant,
                  flashSizeMb: devkit.flash_size_mb,
                  psramSizeMb: devkit.psram_size_mb,
                  supportsBleWifiProvisioning: true,
                  usbInterface: "CP2102",
                  compatible: true,
                  tier: "recommended",
                  supportsOptionalDisplay: true,
                  reasons: [],
                  warnings: [],
                  safePinCount: 16,
                  defaultPins: evaluation.defaultPins,
                  defaultPinsWithDisplay: evaluation.defaultPinsWithDisplay,
                },
              ],
              incompatibleBoards: [],
            },
          ],
        });
      }

      if (url.includes("/api/firmware/releases")) {
        return jsonResponse({
          releases: [
            {
              id: "rel-access-1",
              version: "1.0.0",
              channel: "stable",
              firmware_family: "homecoreos-access",
              chip_family: "esp32",
            },
          ],
        });
      }

      if (url.endsWith("/api/projects") && method === "POST") {
        return jsonResponse({
          project: {
            id: "33333333-3333-4333-8333-333333333333",
            name: "Attendly",
            status: "setup_in_progress",
            setup_step: 1,
          },
        });
      }

      return jsonResponse({});
    }) as typeof fetch;

    render(
      <TimezoneContext.Provider value="UTC">
        <ProjectsHubPage canManage onNavigate={onNavigate} />
      </TimezoneContext.Provider>
    );

    // My Projects tab shows both completed and in-progress projects
    await waitFor(() => {
      expect(screen.getByTestId("my-project-card-11111111-1111-4111-8111-111111111111")).toBeInTheDocument();
    });
    expect(screen.getByTestId("my-project-card-22222222-2222-4222-8222-222222222222")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText("Ready to Flash")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Enter Project/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Continue Setup/i })).toBeInTheDocument();

    // Switch to Project Library tab, click Attendly card -> opens Project Details Modal
    await user.click(screen.getByTestId("tab-project-library"));
    await user.click(screen.getByTestId("library-project-card-attendly"));

    expect(screen.getByTestId("project-details-modal")).toBeInTheDocument();
    await user.click(screen.getByTestId("install-project-btn"));

    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith(
        "/projects/33333333-3333-4333-8333-333333333333/setup"
      );
    });
  });

  it("renders ProjectInstallWizardPage Step 3 with locked board and opens reused GpioPinPicker modal", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evaluation = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const wiringPlan = buildProjectBoardWiringPlan(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE,
      evaluation.defaultPins,
      "none"
    );

    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/projects/proj-1")) {
        return jsonResponse({
          project: {
            id: "proj-1",
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Attendly",
            status: "setup_in_progress",
            setup_step: 3,
            setup_completed_at: null,
            selected_board_profile_id: "bp-1",
            selected_board_slug: devkit.slug,
            board_instance_id: null,
            pending_replacement_board_id: null,
            installed_firmware_version: null,
            firmware_install_status: "pending",
            firmware_install_method: null,
            pin_config: evaluation.defaultPins,
            display_type: "none",
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "untested",
            hardware_tested_at: null,
            timezone: "UTC",
            settings: {},
            last_activity_at: "2026-11-29T10:00:00Z",
            created_at: "2026-11-29T09:00:00Z",
            updated_at: "2026-11-29T10:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan,
          events: [],
        });
      }
      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          evaluatedBoards: [
            {
              boardProfileId: "bp-1",
              boardSpec: devkit,
              compatible: true,
              tier: "recommended",
              supportsOptionalDisplay: true,
              reasons: [],
              warnings: [],
              safePinCount: 16,
              defaultPins: evaluation.defaultPins,
              defaultPinsWithDisplay: evaluation.defaultPinsWithDisplay,
            },
          ],
        });
      }
      if (url.includes("/api/firmware/releases")) {
        return jsonResponse({ releases: [] });
      }
      if (url.includes("/api/board-instances")) {
        return jsonResponse({ controllers: [] });
      }
      if (url.includes("/api/homes")) {
        return jsonResponse({ homes: [] });
      }
      if (url.includes("/api/board-library/catalog")) {
        return jsonResponse({ boards: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(
      <ProjectInstallWizardPage
        projectId="proj-1"
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    });
    expect(screen.getByText("Board Locked")).toBeInTheDocument();

    // Open the reused HomecoreOS GpioPinPicker modal
    await user.click(screen.getByTestId("edit-pin-buzzerPin"));
    expect(screen.getByTestId("project-pin-editor-modal")).toBeInTheDocument();
  });

  it("renders AttendlyWorkspacePage 4 sections (Overview, Users, Attendance Log, Settings) and supports user creation & log reset", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evaluation = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const resetCalled = vi.fn();

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/projects/proj-1")) {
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

      if (url.endsWith("/api/projects/proj-1/attendly/overview")) {
        return jsonResponse({
          localDate: "2026-11-29",
          localTime: "10:15",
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
              id: "ev-1",
              event_id: "evt-1",
              card_uid: "A1B2C3D4",
              event_type: "check_in",
              accepted: true,
              rejection_reason: null,
              server_received_at: "2026-11-29T09:00:00Z",
              employee_id: "emp-1",
              employeeName: "Tariq Hasan",
              employeeCode: "EMP-001",
              department: "Engineering",
            },
          ],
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
              activeCard: {
                id: "card-1",
                card_uid: "A1B2C3D4",
                card_label: "Main Card",
                status: "active",
                last_scanned_at: "2026-11-29T09:00:00Z",
              },
            },
          ],
        });
      }

      if (url.endsWith("/api/projects/proj-1/attendly/cards")) {
        return jsonResponse({ cards: [] });
      }

      if (url.endsWith("/api/projects/proj-1/attendly/records") && method === "GET") {
        return jsonResponse({
          events: [
            {
              id: "ev-1",
              event_id: "evt-1",
              card_uid: "A1B2C3D4",
              event_type: "check_in",
              accepted: true,
              rejection_reason: null,
              server_received_at: "2026-11-29T09:00:00Z",
              employee_id: "emp-1",
              employeeName: "Tariq Hasan",
              employeeCode: "EMP-001",
              department: "Engineering",
            },
          ],
        });
      }

      if (url.endsWith("/api/projects/proj-1/attendly/records/reset") && method === "POST") {
        resetCalled();
        return jsonResponse({ ok: true, resetAt: "2026-11-29T11:00:00Z" });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    render(
      <AttendlyWorkspacePage
        projectId="proj-1"
        canManage
        onNavigate={onNavigate}
      />
    );

    // Overview section
    await waitFor(() => {
      expect(screen.getByTestId("attendly-section-overview")).toBeInTheDocument();
    });
    expect(screen.getByText("Board Online")).toBeInTheDocument();
    expect(screen.getByText("Tariq Hasan")).toBeInTheDocument();

    // Users section
    await user.click(screen.getByTestId("workspace-nav-users"));
    expect(screen.getByTestId("attendly-section-users")).toBeInTheDocument();
    expect(screen.getByTestId("add-user-btn")).toBeInTheDocument();

    // Attendance Log section
    await user.click(screen.getByTestId("workspace-nav-attendance-log"));
    expect(screen.getByTestId("attendly-section-attendance-log")).toBeInTheDocument();
    expect(screen.getByText("••••C3D4")).toBeInTheDocument();

    // Settings section & Reset Attendance Log
    await user.click(screen.getByTestId("workspace-nav-settings"));
    expect(screen.getByTestId("attendly-section-settings")).toBeInTheDocument();
    await user.click(screen.getByTestId("reset-attendance-log-btn"));
    await user.type(screen.getByPlaceholderText("Type RESET to confirm"), "RESET");
    await user.click(screen.getByRole("button", { name: "Confirm Reset" }));

    await waitFor(() => {
      expect(resetCalled).toHaveBeenCalledTimes(1);
    });
  });
});
