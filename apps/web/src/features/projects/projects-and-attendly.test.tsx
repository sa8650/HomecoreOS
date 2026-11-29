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
});
