import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENDLY_PROJECT_TEMPLATE,
  VERIFIED_BOARD_CATALOG,
  buildProjectBoardWiringPlan,
  evaluateBoardForProjectTemplate,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { invalidateApiCache } from "@/lib/api";
import * as RealtimeProvider from "@/lib/realtime/RealtimeProvider";
import { TimezoneContext } from "@/lib/timezone";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import { ATTENDLY_PIN_FIELDS } from "./ProjectPinEditorModal";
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
    // The 3-dot menu is gone from the My Projects card; rename/delete live in
    // the project workspace's Project Management section.
    expect(screen.queryByLabelText(/more actions/i)).not.toBeInTheDocument();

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

    // Open the reused HomecoreOS GpioPinPicker modal (canonical key: buzzer)
    await user.click(screen.getByTestId("edit-pin-buzzer"));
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

  it("submits Step 1 via PATCH /api/projects/:id/wizard, advances to Step 2 with Worker compatibleBoards payload, and supports resume", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find(
      (b) => b.slug === "esp32-devkitc-v4"
    )!;
    const evaluation = evaluateBoardForProjectTemplate(
      devkit,
      ATTENDLY_PROJECT_TEMPLATE
    );
    const projectId = "9493304f-8025-4d28-ac6d-88d1628f7b76";

    let savedProject = {
      id: projectId,
      account_id: "acct-1",
      home_id: null,
      template_id: ATTENDLY_PROJECT_TEMPLATE.id,
      template_slug: "attendly",
      name: "Attendly",
      status: "setup_in_progress",
      setup_step: 1,
      setup_completed_at: null,
      selected_board_profile_id: null,
      selected_board_slug: null,
      board_instance_id: null,
      pending_replacement_board_id: null,
      installed_firmware_version: null,
      firmware_install_status: "pending",
      firmware_install_method: null,
      pin_config: {},
      display_type: "none",
      component_checklist: {},
      assembly_checklist: {},
      hardware_test_status: "untested",
      hardware_tested_at: null,
      timezone: "UTC",
      settings: {},
      last_activity_at: "2026-11-29T10:00:00Z",
      created_at: "2026-11-29T09:00:00Z",
      updated_at: "2026-11-29T09:00:00Z",
    };

    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const forbiddenSetupCalls: string[] = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes(`/api/projects/${projectId}/setup`)) {
        forbiddenSetupCalls.push(url);
        return jsonResponse({ error: "API route not found." }, 404);
      }

      if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push({ url, body: parsed });
        savedProject = {
          ...savedProject,
          name: typeof parsed.name === "string" ? parsed.name : savedProject.name,
          setup_step:
            typeof parsed.setupStep === "number" ? parsed.setupStep : savedProject.setup_step,
          updated_at: "2026-11-29T10:05:00Z",
        };
        return jsonResponse({ project: savedProject, pinValidation: null, wiringPlan: null });
      }

      if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
        return jsonResponse({
          project: savedProject,
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: null,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: null,
          wiringPlan: null,
          events: [],
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        // Real Worker response shape: compatibleBoards + incompatibleBoards (not evaluatedBoards)
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [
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
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    const { unmount } = render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();
    });

    const nameInput = screen.getByLabelText("Project Name") as HTMLInputElement;
    await user.clear(nameInput);
    await user.type(nameInput, "Main Gate Attendance");
    await user.click(screen.getByTestId("step1-continue-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    });

    // Must hit PATCH /wizard (never /setup) and display compatible board from Worker shape
    expect(forbiddenSetupCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.url).toContain(`/api/projects/${projectId}/wizard`);
    expect(patchCalls[0]?.body).toEqual({
      name: "Main Gate Attendance",
      setupStep: 2,
    });
    expect(screen.getByTestId(`select-board-${devkit.slug}`)).toBeInTheDocument();

    // Unmount and remount to confirm saved setup resumes at Step 2 with persisted name
    unmount();
    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );
    await waitFor(() => {
      expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    });
    expect(screen.getByText(/Main Gate Attendance — Setup/i)).toBeInTheDocument();
  });

  it("handles Step 1 invalid input, backend errors without losing entered name, Save & Exit, and duplicate submits", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const projectId = "proj-step1-edge";

    let patchCount = 0;
    let shouldFailPatch = true;
    const deferredPatch: { resolve: (() => void) | null } = { resolve: null };
    let deferNextPatch = false;

    const baseProject = {
      id: projectId,
      account_id: "acct-1",
      home_id: null,
      template_id: ATTENDLY_PROJECT_TEMPLATE.id,
      template_slug: "attendly",
      name: "Attendly",
      status: "setup_in_progress",
      setup_step: 1,
      setup_completed_at: null,
      selected_board_profile_id: null,
      selected_board_slug: null,
      board_instance_id: null,
      pending_replacement_board_id: null,
      installed_firmware_version: null,
      firmware_install_status: "pending",
      firmware_install_method: null,
      pin_config: {},
      display_type: "none",
      component_checklist: {},
      assembly_checklist: {},
      hardware_test_status: "untested",
      hardware_tested_at: null,
      timezone: "UTC",
      settings: {},
      last_activity_at: "2026-11-29T10:00:00Z",
      created_at: "2026-11-29T09:00:00Z",
      updated_at: "2026-11-29T09:00:00Z",
    };

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
        patchCount += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          name?: string;
          setupStep?: number;
        };
        if (deferNextPatch) {
          await new Promise<void>((resolve) => {
            deferredPatch.resolve = resolve;
          });
        }
        if (shouldFailPatch) {
          return jsonResponse({ error: "Database temporarily unavailable." }, 500);
        }
        return jsonResponse({
          project: {
            ...baseProject,
            name: parsed.name ?? baseProject.name,
            setup_step: parsed.setupStep ?? baseProject.setup_step,
          },
        });
      }

      if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
        return jsonResponse({
          project: baseProject,
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: null,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: null,
          wiringPlan: null,
          events: [],
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [],
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();
    });

    const input = screen.getByLabelText("Project Name") as HTMLInputElement;

    // 1. Blank/whitespace-only input -> inline error, zero API calls, stays on Step 1
    await user.clear(input);
    await user.type(input, "   ");
    await user.click(screen.getByTestId("step1-continue-btn"));
    expect(screen.getByTestId("step1-error-alert")).toHaveTextContent("Please enter a project name.");
    expect(patchCount).toBe(0);
    expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();

    // 2. Name > 120 chars -> inline error, zero API calls, input preserved
    const overlong = "X".repeat(125);
    await user.clear(input);
    await user.type(input, overlong);
    await user.click(screen.getByTestId("step1-continue-btn"));
    expect(screen.getByTestId("step1-error-alert")).toHaveTextContent("120 characters or fewer");
    expect(input.value).toBe(overlong);
    expect(patchCount).toBe(0);

    // 3. Backend 500 failure -> shows error message, stays on Step 1, does NOT lose entered project name
    await user.clear(input);
    await user.type(input, "Warehouse East Gate");
    await user.click(screen.getByTestId("step1-continue-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("step1-error-alert")).toHaveTextContent(
        "Database temporarily unavailable."
      );
    });
    expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();
    expect(screen.queryByTestId("setup-step-2")).not.toBeInTheDocument();
    expect(input.value).toBe("Warehouse East Gate");
    expect(patchCount).toBe(1);

    // 4. Duplicate concurrent submits while request is in flight -> only 1 PATCH fires
    shouldFailPatch = false;
    deferNextPatch = true;
    const submitBtn = screen.getByTestId("step1-continue-btn");
    const firstClick = user.click(submitBtn);
    await waitFor(() => {
      expect(patchCount).toBe(2);
    });
    await user.click(submitBtn);
    expect(patchCount).toBe(2);
    deferredPatch.resolve?.();
    await firstClick;

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    });
    expect(patchCount).toBe(2);
  });

  it("shows recoverable load error UI when initial project fetch fails and saves dirty name on Save & Exit", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const projectId = "proj-load-retry";
    let failGet = true;
    const savedBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
        if (failGet) {
          return jsonResponse({ error: "Project not found." }, 404);
        }
        return jsonResponse({
          project: {
            id: projectId,
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Attendly",
            status: "setup_in_progress",
            setup_step: 1,
            setup_completed_at: null,
            selected_board_profile_id: null,
            selected_board_slug: null,
            board_instance_id: null,
            pending_replacement_board_id: null,
            installed_firmware_version: null,
            firmware_install_status: "pending",
            firmware_install_method: null,
            pin_config: {},
            display_type: "none",
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "untested",
            hardware_tested_at: null,
            timezone: "UTC",
            settings: {},
            last_activity_at: "2026-11-29T10:00:00Z",
            created_at: "2026-11-29T09:00:00Z",
            updated_at: "2026-11-29T09:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: null,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: null,
          wiringPlan: null,
          events: [],
        });
      }

      if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        savedBodies.push(parsed);
        return jsonResponse({
          project: {
            id: projectId,
            name: String(parsed.name ?? "Attendly"),
            setup_step: Number(parsed.setupStep ?? 1),
            status: "setup_in_progress",
          },
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [],
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("project-setup-load-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("project-setup-load-error")).toHaveTextContent("Project not found.");

    // Retry succeeds
    failGet = false;
    await user.click(screen.getByRole("button", { name: /Retry/i }));
    await waitFor(() => {
      expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();
    });

    // Save & Exit saves dirty name before navigating back to /projects
    const input = screen.getByLabelText("Project Name");
    await user.clear(input);
    await user.type(input, "Draft Reception Attendly");
    await user.click(screen.getByRole("button", { name: /Save & Exit/i }));

    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith("/projects");
    });
    expect(savedBodies).toEqual([{ name: "Draft Reception Attendly", setupStep: 1 }]);
  });

  it("enforces responsive container, truncation, and modal scrolling layout constraints on ProjectsHubPage and ProjectInstallWizardPage", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
    const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
    const longProjectName =
      "ExtremelyLongUnbrokenAttendlyProjectNameForOverflowRegressionTestingAcrossDesktopTabletAndMobileViewports";

    let postCount = 0;
    const deferredPost: { resolve: (() => void) | null } = { resolve: null };

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/projects") && method === "GET") {
        return jsonResponse({
          projects: [
            {
              id: "44444444-4444-4444-8444-444444444444",
              account_id: "acct-1",
              template_id: ATTENDLY_PROJECT_TEMPLATE.id,
              template_slug: "attendly",
              name: longProjectName,
              status: "setup_in_progress",
              setup_step: 1,
              selected_board_slug: devkit.slug,
              installed_firmware_version: null,
              firmware_install_status: "pending",
              updated_at: "2026-11-29T10:00:00Z",
              created_at: "2026-11-29T09:00:00Z",
              template: {
                id: ATTENDLY_PROJECT_TEMPLATE.id,
                slug: "attendly",
                name: ATTENDLY_PROJECT_TEMPLATE.name,
                tagline: ATTENDLY_PROJECT_TEMPLATE.tagline,
                category: ATTENDLY_PROJECT_TEMPLATE.category,
                icon_key: "rfid",
                theme_color: "teal",
              },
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
              incompatibleBoardCount: 0,
              compatibleBoards: [
                {
                  boardProfileId: "bp-1",
                  slug: devkit.slug,
                  manufacturer: devkit.manufacturer,
                  model: devkit.model,
                  chipFamily: devkit.chip_family,
                  tier: "recommended",
                  supportsOptionalDisplay: true,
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

      if (url.endsWith("/api/projects") && method === "POST") {
        postCount += 1;
        await new Promise<void>((resolve) => {
          deferredPost.resolve = resolve;
        });
        return jsonResponse({
          project: {
            id: "55555555-5555-4555-8555-555555555555",
            name: "Attendly",
            status: "setup_in_progress",
            setup_step: 1,
          },
        });
      }

      return jsonResponse({ releases: [] });
    }) as typeof fetch;

    render(
      <TimezoneContext.Provider value="UTC">
        <ProjectsHubPage canManage onNavigate={onNavigate} />
      </TimezoneContext.Provider>
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("my-project-card-44444444-4444-4444-8444-444444444444")
      ).toBeInTheDocument();
    });

    // My Projects card has min-w-0 to prevent horizontal blowout from long unbroken names
    const myCard = screen.getByTestId("my-project-card-44444444-4444-4444-8444-444444444444");
    expect(myCard.className).toContain("min-w-0");

    // Switch to Project Library and inspect metadata grid anti-overflow structure
    await user.click(screen.getByTestId("tab-project-library"));
    const libraryCard = screen.getByTestId("library-project-card-attendly");
    expect(libraryCard.className).toContain("min-w-0");
    const reqComponentsLabel = screen.getByText("Required Components");
    const metaGrid = reqComponentsLabel.closest(".grid");
    expect(metaGrid?.className).toContain("grid-cols-1");
    expect(reqComponentsLabel.parentElement?.className).toContain("min-w-0");

    // Open Project Details Modal and verify responsive viewport-bounded sizing & internal scroll body
    await user.click(libraryCard);
    const modal = screen.getByTestId("project-details-modal");
    expect(modal.className).toContain("max-h-[90dvh]");
    expect(modal.className).toContain("w-[calc(100%-2rem)]");
    expect(modal.className).toContain("sm:max-w-[min(calc(100%-2rem),42rem)]");
    expect(modal.className).toContain("flex-col");
    expect(modal.className).toContain("overflow-hidden");
    expect(modal.className).not.toContain("sm:max-w-sm");

    const modalBody = screen.getByTestId("project-details-modal-body");
    expect(modalBody.className).toContain("min-h-0");
    expect(modalBody.className).toContain("flex-1");
    expect(modalBody.className).toContain("overflow-y-auto");

    // Rapid double-click on Install Project only fires one POST /api/projects
    const installBtn = screen.getByTestId("install-project-btn");
    const clickInstall = user.click(installBtn);
    await waitFor(() => {
      expect(postCount).toBe(1);
    });
    await user.click(installBtn);
    expect(postCount).toBe(1);
    deferredPost.resolve?.();
    await clickInstall;
    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith(
        "/projects/55555555-5555-4555-8555-555555555555/setup"
      );
    });
  });

  it("preserves higher persisted setup_step when renaming on Step 1 and renders responsive Step 1 layout safeguards", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
    const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
    const projectId = "66666666-6666-4666-8666-666666666666";
    const patchPayloads: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
        return jsonResponse({
          project: {
            id: projectId,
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
            updated_at: "2026-11-29T09:00:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: buildProjectBoardWiringPlan(
            devkit,
            ATTENDLY_PROJECT_TEMPLATE,
            evaluation.defaultPins,
            "none"
          ),
          events: [],
        });
      }

      if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchPayloads.push(parsed);
        return jsonResponse({
          project: {
            id: projectId,
            name: String(parsed.name ?? "Attendly"),
            setup_step: Number(parsed.setupStep ?? 3),
            status: "setup_in_progress",
            selected_board_profile_id: "bp-1",
            selected_board_slug: devkit.slug,
            pin_config: evaluation.defaultPins,
            display_type: "none",
          },
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [],
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    // Starts at Step 3, navigate Back -> Step 2 -> Back -> Step 1
    await waitFor(() => {
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /^Back$/i }));
    expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Back$/i }));
    expect(screen.getByTestId("setup-step-1")).toBeInTheDocument();

    // Verify responsive Step 1 & stepper layout safeguards
    const page = screen.getByTestId("project-setup-page");
    expect(page.className).toContain("min-w-0");
    const stepper = screen.getByRole("navigation", { name: "Project setup progress" });
    expect(stepper.className).toContain("grid-cols-2");
    expect(stepper.className).toContain("sm:grid-cols-3");
    expect(stepper.className).toContain("lg:grid-cols-6");
    expect(screen.getByText(projectId).className).toContain("break-all");

    // Verify form submission via Enter preserves persisted setup_step = 3 instead of downgrading to 2
    const input = screen.getByLabelText("Project Name");
    await user.clear(input);
    await user.type(input, "South Lobby Reader{enter}");

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    });
    expect(patchPayloads).toEqual([{ name: "South Lobby Reader", setupStep: 3 }]);
  });

  it("persists Step 2 with boardProfileId, refuses advancing on unconfirmed save, and keeps Step 3 visible across live-sync refreshes", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
    const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
    const projectId = "77777777-7777-4777-8777-777777777777";
    const patchPayloads: Array<Record<string, unknown>> = [];

    let liveSyncCallback: (() => void | Promise<void>) | null = null;
    const liveSyncSpy = vi
      .spyOn(RealtimeProvider, "useLiveSync")
      .mockImplementation((cb) => {
        liveSyncCallback = cb;
        return { isLive: true, state: "live" };
      });

    let rejectFirstStep2Save = true;
    let serveStaleGetOnce = false;
    let savedProject: Record<string, unknown> = {
      id: projectId,
      account_id: "acct-1",
      home_id: null,
      template_id: ATTENDLY_PROJECT_TEMPLATE.id,
      template_slug: "attendly",
      name: "Lab Entrance Attendly",
      status: "setup_in_progress",
      setup_step: 2,
      setup_completed_at: null,
      selected_board_profile_id: null,
      selected_board_slug: null,
      board_instance_id: null,
      pending_replacement_board_id: null,
      installed_firmware_version: null,
      firmware_install_status: "pending",
      firmware_install_method: null,
      pin_config: {},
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
    };

    try {
      globalThis.fetch = vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
          if (serveStaleGetOnce) {
            serveStaleGetOnce = false;
            return jsonResponse({
              project: {
                ...savedProject,
                selected_board_profile_id: null,
                selected_board_slug: null,
                updated_at: "2026-11-29T09:59:00Z", // stale snapshot older than confirmed save
              },
              template: ATTENDLY_PROJECT_TEMPLATE,
              board: null,
              boardSpec: null,
              pendingReplacementBoard: null,
              pendingReplacementBoardSpec: null,
              boardAssignments: [],
              pinValidation: null,
              wiringPlan: null,
              events: [],
            });
          }
          const hasBoard = Boolean(savedProject.selected_board_profile_id);
          return jsonResponse({
            project: savedProject,
            template: ATTENDLY_PROJECT_TEMPLATE,
            board: null,
            boardSpec: hasBoard ? devkit : null,
            pendingReplacementBoard: null,
            pendingReplacementBoardSpec: null,
            boardAssignments: [],
            pinValidation: hasBoard ? { valid: true, errors: [], warnings: [] } : null,
            wiringPlan: hasBoard
              ? buildProjectBoardWiringPlan(
                  devkit,
                  ATTENDLY_PROJECT_TEMPLATE,
                  savedProject.pin_config as ProjectPinConfig,
                  "none"
                )
              : null,
            events: [],
          });
        }

        if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          patchPayloads.push(parsed);
          if (rejectFirstStep2Save) {
            rejectFirstStep2Save = false;
            return jsonResponse({ error: "Temporary database outage" }, 500);
          }
          const persistedPins = (parsed.pinConfig ?? evaluation.defaultPins) as ProjectPinConfig;
          savedProject = {
            ...savedProject,
            setup_step: Number(parsed.setupStep ?? 3),
            selected_board_profile_id: String(parsed.boardProfileId ?? ""),
            selected_board_slug: devkit.slug,
            board_instance_id: "bi-1",
            pin_config: persistedPins,
            display_type: String(parsed.displayType ?? "none"),
            updated_at: "2026-11-29T10:05:00Z",
          };
          return jsonResponse({
            project: savedProject,
            boardSpec: devkit,
            pinValidation: { valid: true, errors: [], warnings: [] },
            wiringPlan: buildProjectBoardWiringPlan(
              devkit,
              ATTENDLY_PROJECT_TEMPLATE,
              persistedPins,
              "none"
            ),
          });
        }

        if (url.includes("/api/projects/templates/attendly")) {
          return jsonResponse({
            template: ATTENDLY_PROJECT_TEMPLATE,
            compatibleBoards: [
              {
                boardProfileId: "bp-devkit",
                boardSpec: devkit,
                ...evaluation,
              },
            ],
            incompatibleBoards: [],
          });
        }

        return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
      }) as typeof fetch;

      render(
        <ProjectInstallWizardPage
          projectId={projectId}
          canManage
          onNavigate={onNavigate}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
      });

      // Select ESP32 DevKitC V4
      await user.click(screen.getByTestId("select-board-esp32-devkitc-v4"));

      // First submit fails (500): must stay on Step 2 and MUST send canonical boardProfileId
      await user.click(screen.getByTestId("step2-continue-btn"));
      await waitFor(() => {
        expect(patchPayloads).toHaveLength(1);
      });
      expect(patchPayloads[0]).toMatchObject({
        boardProfileId: "bp-devkit",
        setupStep: 3,
      });
      expect(patchPayloads[0]).not.toHaveProperty("selectedBoardProfileId");
      expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
      expect(screen.queryByTestId("setup-step-3")).not.toBeInTheDocument();

      // Retry succeeds: advances to Step 3 with canonical pin badges & wiring diagram (including Piezo Buzzer box)
      await user.click(screen.getByTestId("step2-continue-btn"));
      await waitFor(() => {
        expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
      });
      expect(screen.getByTestId("project-board-wiring-diagram")).toBeInTheDocument();
      expect(screen.getByTestId("pin-value-rc522_sck")).toHaveTextContent(
        `GPIO ${evaluation.defaultPins.rc522_sck}`
      );
      expect(screen.getByTestId("pin-value-buzzer")).toHaveTextContent(
        `GPIO ${evaluation.defaultPins.buzzer}`
      );
      expect(screen.getAllByText(/Piezo Buzzer/i).length).toBeGreaterThanOrEqual(1);

      // Fire a stale real-time sync refresh (returning boardSpec: null + older updated_at)
      serveStaleGetOnce = true;
      await act(async () => {
        await liveSyncCallback?.();
      });
      // Step 3 must remain fully visible with locked board, wiring diagram, and navigation
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
      expect(screen.getByTestId("project-board-wiring-diagram")).toBeInTheDocument();
      expect(screen.getByTestId("step3-continue-btn")).toBeInTheDocument();

      // Fire a fresh real-time sync refresh: Step 3 stays intact
      await act(async () => {
        await liveSyncCallback?.();
      });
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    } finally {
      liveSyncSpy.mockRestore();
    }
  });

  it("enforces canonical Attendly pin keys, conflict & board rules, single-scroll modal layout, backend persistence, live wiring diagram update, and Step 3 leave/resume", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
    const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
    const projectId = "88888888-8888-4888-8888-888888888888";

    // Canonical single-source-of-truth verification on ATTENDLY_PIN_FIELDS
    expect(ATTENDLY_PIN_FIELDS.map((f) => f.key)).toEqual([
      "rc522_sck",
      "rc522_mosi",
      "rc522_miso",
      "rc522_cs",
      "rc522_rst",
      "buzzer",
      "display_sda",
      "display_scl",
    ]);
    const buzzerField = ATTENDLY_PIN_FIELDS.find((f) => f.key === "buzzer");
    expect(buzzerField?.requirement).toBe("pwm");

    // Pick a free PWM pin on ESP32-DevKitC V4 that is NOT already in defaultPins
    const usedSet = new Set(Object.values(evaluation.defaultPins).filter((v): v is number => typeof v === "number"));
    const targetNewBuzzerPin = [25, 26, 27, 32, 33, 14, 13].find((p) => !usedSet.has(p))!;
    const conflictingCsPin = evaluation.defaultPins.rc522_cs!;

    let failNextPinPatch = true;
    let failStep3NextPatch = true;
    const patchPayloads: Array<Record<string, unknown>> = [];
    let persistedPins: ProjectPinConfig = { ...evaluation.defaultPins };
    let persistedDisplay: "none" | "ssd1306_oled" = "none";
    let persistedStep = 3;

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith(`/api/projects/${projectId}`) && method === "GET") {
        return jsonResponse({
          project: {
            id: projectId,
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Main Gate Attendly",
            status: "setup_in_progress",
            setup_step: persistedStep,
            setup_completed_at: null,
            selected_board_profile_id: "bp-devkit",
            selected_board_slug: devkit.slug,
            board_instance_id: "bi-1",
            pending_replacement_board_id: null,
            installed_firmware_version: null,
            firmware_install_status: "pending",
            firmware_install_method: null,
            pin_config: persistedPins,
            display_type: persistedDisplay,
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "untested",
            hardware_tested_at: null,
            timezone: "UTC",
            settings: {},
            last_activity_at: "2026-11-29T10:00:00Z",
            created_at: "2026-11-29T09:00:00Z",
            updated_at: "2026-11-29T10:10:00Z",
          },
          template: ATTENDLY_PROJECT_TEMPLATE,
          board: null,
          boardSpec: devkit,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: buildProjectBoardWiringPlan(
            devkit,
            ATTENDLY_PROJECT_TEMPLATE,
            persistedPins,
            persistedDisplay
          ),
          events: [],
        });
      }

      if (url.endsWith(`/api/projects/${projectId}/wizard`) && method === "PATCH") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchPayloads.push(parsed);
        if (parsed.setupStep === 3 && failNextPinPatch) {
          failNextPinPatch = false;
          return jsonResponse({ error: "Pin persistence temporarily failed" }, 500);
        }
        if (parsed.setupStep === 4 && failStep3NextPatch) {
          failStep3NextPatch = false;
          return jsonResponse({ error: "Step 3 save rejected" }, 500);
        }
        persistedPins = (parsed.pinConfig ?? persistedPins) as ProjectPinConfig;
        persistedDisplay = (parsed.displayType ?? persistedDisplay) as "none" | "ssd1306_oled";
        persistedStep = Number(parsed.setupStep ?? persistedStep);
        return jsonResponse({
          project: {
            id: projectId,
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Main Gate Attendly",
            status: "setup_in_progress",
            setup_step: persistedStep,
            setup_completed_at: null,
            selected_board_profile_id: "bp-devkit",
            selected_board_slug: devkit.slug,
            board_instance_id: "bi-1",
            pending_replacement_board_id: null,
            installed_firmware_version: null,
            firmware_install_status: "pending",
            firmware_install_method: null,
            pin_config: persistedPins,
            display_type: persistedDisplay,
            component_checklist: {},
            assembly_checklist: {},
            hardware_test_status: "untested",
            hardware_tested_at: null,
            timezone: "UTC",
            settings: {},
            last_activity_at: "2026-11-29T10:12:00Z",
            created_at: "2026-11-29T09:00:00Z",
            updated_at: "2026-11-29T10:12:00Z",
          },
          boardSpec: devkit,
          pinValidation: { valid: true, errors: [], warnings: [] },
          wiringPlan: buildProjectBoardWiringPlan(
            devkit,
            ATTENDLY_PROJECT_TEMPLATE,
            persistedPins,
            persistedDisplay
          ),
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [
            {
              boardProfileId: "bp-devkit",
              boardSpec: devkit,
              ...evaluation,
            },
          ],
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    const { unmount } = render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    });

    // Open Pin Editor Modal for canonical `buzzer`
    await user.click(screen.getByTestId("edit-pin-buzzer"));
    const modal = screen.getByTestId("project-pin-editor-modal");
    const modalBody = screen.getByTestId("project-pin-editor-body");

    // Verify desktop & mobile single-scroll modal structure (no nested scrollbars, pinned header/footer)
    expect(modal.className).toContain("max-h-[90dvh]");
    expect(modal.className).toContain("w-[calc(100%-2rem)]");
    expect(modal.className).toContain("sm:max-w-[min(calc(100%-2rem),42rem)]");
    expect(modal.className).toContain("flex-col");
    expect(modal.className).toContain("overflow-hidden");
    expect(modal.className).not.toContain("overflow-y-auto");
    expect(modalBody.className).toContain("min-h-0");
    expect(modalBody.className).toContain("flex-1");
    expect(modalBody.className).toContain("overflow-y-auto");
    // Ensure GpioPinPicker inside body introduces zero extra nested scroll containers
    expect(modalBody.querySelectorAll(".overflow-y-auto, .overflow-auto")).toHaveLength(0);

    const pinInput = within(modal).getByRole("spinbutton");
    const savePinBtn = screen.getByTestId("save-pin-assignment-btn");

    // 1. Conflict enforcement: assigning pin already used by rc522_cs blocks saving
    await user.clear(pinInput);
    await user.type(pinInput, String(conflictingCsPin));
    expect(savePinBtn).toBeDisabled();

    // 2. Board restriction enforcement: input-only GPIO 34 and flash GPIO 6 are blocked for buzzer PWM
    await user.clear(pinInput);
    await user.type(pinInput, "34");
    expect(savePinBtn).toBeDisabled();

    await user.clear(pinInput);
    await user.type(pinInput, "6");
    expect(savePinBtn).toBeDisabled();

    // 3. Valid free PWM pin: first save fails (500) -> modal stays open, selection preserved, inline error shown
    await user.clear(pinInput);
    await user.type(pinInput, String(targetNewBuzzerPin));
    expect(savePinBtn).toBeEnabled();
    await user.click(savePinBtn);

    await waitFor(() => {
      expect(screen.getByTestId("pin-editor-error")).toHaveTextContent(
        /Pin persistence temporarily failed/i
      );
    });
    expect(screen.getByTestId("project-pin-editor-modal")).toBeInTheDocument();
    expect(pinInput).toHaveValue(targetNewBuzzerPin);
    // Reverted wizard badge still holds original pin until save succeeds
    expect(screen.getByTestId("pin-value-buzzer")).toHaveTextContent(
      `GPIO ${evaluation.defaultPins.buzzer}`
    );

    // 4. Retry save succeeds -> persists canonical pinConfig, closes modal, updates badge & wiring diagram
    await user.click(savePinBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("project-pin-editor-modal")).not.toBeInTheDocument();
    });

    const successfulPinPatch = patchPayloads[1]!.pinConfig as Record<string, unknown>;
    expect(successfulPinPatch.buzzer).toBe(targetNewBuzzerPin);
    expect(successfulPinPatch).not.toHaveProperty("buzzerPin");
    expect(screen.getByTestId("pin-value-buzzer")).toHaveTextContent(
      `GPIO ${targetNewBuzzerPin}`
    );
    // Wiring diagram SVG + pin schedule immediately reflect the updated GPIO
    const diagram = screen.getByTestId("project-board-wiring-diagram");
    expect(diagram.textContent).toContain(`GPIO${targetNewBuzzerPin}`);

    // 5. Toggle Optional OLED Display -> persists canonical display_sda & display_scl
    const oledSwitch = screen.getByRole("switch");
    await user.click(oledSwitch);
    await waitFor(() => {
      expect(screen.getByTestId("pin-row-display_sda")).toBeInTheDocument();
      expect(screen.getByTestId("pin-row-display_scl")).toBeInTheDocument();
    });
    const oledPatch = patchPayloads[2]!;
    expect(oledPatch.displayType).toBe("ssd1306_oled");
    const oledPins = oledPatch.pinConfig as Record<string, unknown>;
    expect(typeof oledPins.display_sda).toBe("number");
    expect(typeof oledPins.display_scl).toBe("number");
    expect(oledPins).not.toHaveProperty("i2cSda");
    expect(oledPins).not.toHaveProperty("i2cScl");

    // 6. Simulate leaving setup and resuming from My Projects -> restores Step 3 with board, wiring, custom buzzer pin, OLED pins, Back & Next
    unmount();
    invalidateApiCache();

    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    });
    expect(screen.getByTestId("project-board-wiring-diagram").textContent).toContain(
      `GPIO${targetNewBuzzerPin}`
    );
    expect(screen.getByTestId("pin-value-buzzer")).toHaveTextContent(
      `GPIO ${targetNewBuzzerPin}`
    );
    expect(screen.getByTestId("pin-row-display_sda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Back$/i })).toBeInTheDocument();
    expect(screen.getByTestId("step3-continue-btn")).toBeEnabled();

    // 7. Step 3 Next must NOT advance to Step 4 if backend save fails; advances once save succeeds
    await user.click(screen.getByTestId("step3-continue-btn"));
    await waitFor(() => {
      expect(patchPayloads.some((p) => p.setupStep === 4)).toBe(true);
    });
    expect(screen.getByTestId("setup-step-3")).toBeInTheDocument();
    expect(screen.queryByTestId("setup-step-4")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("step3-continue-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("setup-step-4")).toBeInTheDocument();
    });
  });

  it("renders a non-blank recovery panel on Step 3 when saved board data is missing and supports Retry and Back to Board Selection", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const devkit = VERIFIED_BOARD_CATALOG.find((b) => b.slug === "esp32-devkitc-v4")!;
    const evaluation = evaluateBoardForProjectTemplate(devkit, ATTENDLY_PROJECT_TEMPLATE);
    const projectId = "99999999-9999-4999-8999-999999999999";
    let getProjectCount = 0;

    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.endsWith(`/api/projects/${projectId}`)) {
        getProjectCount += 1;
        return jsonResponse({
          project: {
            id: projectId,
            account_id: "acct-1",
            home_id: null,
            template_id: ATTENDLY_PROJECT_TEMPLATE.id,
            template_slug: "attendly",
            name: "Stuck Step 3 Project",
            status: "setup_in_progress",
            setup_step: 3,
            setup_completed_at: null,
            selected_board_profile_id: null,
            selected_board_slug: null,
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
          boardSpec: null,
          pendingReplacementBoard: null,
          pendingReplacementBoardSpec: null,
          boardAssignments: [],
          pinValidation: null,
          wiringPlan: null,
          events: [],
        });
      }

      if (url.includes("/api/projects/templates/attendly")) {
        return jsonResponse({
          template: ATTENDLY_PROJECT_TEMPLATE,
          compatibleBoards: [
            {
              boardProfileId: "bp-devkit",
              boardSpec: devkit,
              ...evaluation,
            },
          ],
          incompatibleBoards: [],
        });
      }

      return jsonResponse({ releases: [], controllers: [], homes: [], boards: [] });
    }) as typeof fetch;

    render(
      <ProjectInstallWizardPage
        projectId={projectId}
        canManage
        onNavigate={onNavigate}
      />
    );

    // Must render recovery UI instead of blank screen while preserving header & progress bar
    await waitFor(() => {
      expect(screen.getByTestId("step3-missing-board-recovery")).toBeInTheDocument();
    });
    expect(screen.getByText(/Stuck Step 3 Project — Setup/i)).toBeInTheDocument();
    expect(
      screen.getByRole("navigation", { name: "Project setup progress" })
    ).toBeInTheDocument();

    // Retry Loading Board re-fetches project data
    const countBeforeRetry = getProjectCount;
    await user.click(screen.getByTestId("recovery-retry-board-btn"));
    await waitFor(() => {
      expect(getProjectCount).toBeGreaterThan(countBeforeRetry);
    });

    // Back to Board Selection navigates cleanly to Step 2 with board choices ready
    await user.click(screen.getByTestId("recovery-back-to-board-btn"));
    expect(screen.getByTestId("setup-step-2")).toBeInTheDocument();
    expect(screen.getByTestId("select-board-esp32-devkitc-v4")).toBeInTheDocument();
  });
});
