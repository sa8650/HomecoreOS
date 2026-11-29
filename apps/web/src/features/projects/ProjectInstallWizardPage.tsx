import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
   RiAlertLine,
  RiArrowLeftLine,
  RiArrowRightLine,
  RiBluetoothConnectLine,
  RiCheckLine,
  RiCheckboxCircleLine,
  RiFileCopyLine,
  RiHardDrive2Line,
  RiInformationLine,
  RiLoader4Line,
  RiPlayCircleLine,
  RiRefreshLine,
  RiShieldCheckLine,
  RiToolsLine,
  RiUsbLine,
  RiWifiLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  type AttendlyDisplayType,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import {
  BleClientError,
  HomecoreBleClient,
  isWebBluetoothSupported,
} from "@/lib/ble-provisioning";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import { UsbFlashWizard, type UsbFlashWizardHandle } from "@/components/firmware/UsbFlashWizard";
import { StatusAlert } from "@/components/shared/AppUi";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "cn";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import type {
  ProjectDetailResponse,
  TemplateCatalogSummary,
  TemplateEvaluatedBoard,
} from "./types";

const WIZARD_STEPS = [
  { step: 1, title: "Components", subtitle: "Hardware checklist" },
  { step: 2, title: "ESP32 Board", subtitle: "Select board model" },
  { step: 3, title: "Wiring & Pins", subtitle: "Pinout schematic" },
  { step: 4, title: "Assembly", subtitle: "Step-by-step build" },
  { step: 5, title: "Firmware", subtitle: "HomecoreOS-Access" },
  { step: 6, title: "Wi-Fi & Pair", subtitle: "BLE or SoftAP" },
  { step: 7, title: "Verify & Launch", subtitle: "Hardware test" },
] as const;

export interface ProjectInstallWizardPageProps {
  projectId: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}

export function ProjectInstallWizardPage({
  projectId,
  canManage,
  onNavigate,
}: ProjectInstallWizardPageProps) {
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [templateBoards, setTemplateBoards] = useState<{
    compatibleBoards: TemplateEvaluatedBoard[];
    incompatibleBoards: TemplateEvaluatedBoard[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Editable wizard fields
  const [activeStep, setActiveStep] = useState<number>(1);
  const [projectName, setProjectName] = useState("");
  const [locationLabel, setLocationLabel] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [displayType, setDisplayType] = useState<AttendlyDisplayType>("none");
  const [componentChecklist, setComponentChecklist] = useState<
    Record<string, boolean | "pending" | "available" | "purchased">
  >({});
  const [assemblyChecklist, setAssemblyChecklist] = useState<
    Record<string, boolean | "pending" | "available" | "purchased">
  >({});
  const [draftPins, setDraftPins] = useState<ProjectPinConfig>({});

  // Step 5 USB Flash ref
  const usbFlashRef = useRef<UsbFlashWizardHandle | null>(null);
  const [cliFirmwareVersion, setCliFirmwareVersion] = useState("1.0.0");

  // Step 6 Pairing & BLE state
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingExpiresAt, setPairingExpiresAt] = useState<string | null>(null);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [bleWifiSsid, setBleWifiSsid] = useState("");
  const [bleWifiPass, setBleWifiPass] = useState("");
  const [bleBusy, setBleBusy] = useState(false);
  const [bleStatusText, setBleStatusText] = useState<string | null>(null);
  const bleClientRef = useRef<HomecoreBleClient | null>(null);

  // Step 7 Hardware test state
  const [testingHardware, setTestingHardware] = useState(false);

  const initializedRef = useRef(false);

  const loadWizardData = useCallback(async () => {
    try {
      const res = await apiFetch<ProjectDetailResponse>(
        `/api/projects/${projectId}`
      );
      setDetail(res);

      if (!initializedRef.current) {
        initializedRef.current = true;
        setActiveStep(Math.min(7, Math.max(1, res.project.setup_step || 1)));
        setProjectName(res.project.name);
        setLocationLabel(res.project.settings?.locationLabel ?? "");
        setTimezone(res.project.timezone || "UTC");
        setDisplayType(res.project.display_type || "none");
        setComponentChecklist(res.project.component_checklist || {});
        setAssemblyChecklist(res.project.assembly_checklist || {});
        setDraftPins(res.project.pin_config || {});
      } else {
        setDraftPins((prev) =>
          Object.keys(prev).length > 0 ? prev : res.project.pin_config || {}
        );
      }

      if (!templateBoards) {
        const tplRes = await apiFetch<{
          template: TemplateCatalogSummary;
          compatibleBoards: TemplateEvaluatedBoard[];
          incompatibleBoards: TemplateEvaluatedBoard[];
        }>(`/api/projects/templates/${res.project.template_slug}`);
        setTemplateBoards({
          compatibleBoards: tplRes.compatibleBoards,
          incompatibleBoards: tplRes.incompatibleBoards,
        });
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not load installation wizard."
      );
    } finally {
      setLoading(false);
    }
  }, [projectId, templateBoards]);

  useEffect(() => {
    void loadWizardData();
    return () => {
      bleClientRef.current?.disconnect();
    };
  }, [loadWizardData]);

  useLiveSync(loadWizardData, {
    kinds: ["project", "board"],
    fallbackMs: activeStep >= 6 ? 4_000 : 30_000,
  });

  // Compute live wiring plan for Step 3
  const liveWiringPlan = useMemo(() => {
    if (!detail?.boardSpec || !detail.template) return detail?.wiringPlan ?? null;
    return buildProjectBoardWiringPlan(
      detail.boardSpec,
      detail.template,
      draftPins,
      displayType
    );
  }, [detail, displayType, draftPins]);

  async function persistProgress(nextStep: number, extraBody?: Record<string, unknown>) {
    if (!canManage) {
      setActiveStep(nextStep);
      return true;
    }
    setSaving(true);
    try {
      const res = await apiFetch<{ project: ProjectDetailResponse["project"] }>(
        `/api/projects/${projectId}/wizard`,
        {
          method: "PATCH",
          body: JSON.stringify({
            setupStep: Math.max(detail?.project.setup_step ?? 1, nextStep),
            ...extraBody,
          }),
        }
      );
      setDetail((prev) => (prev ? { ...prev, project: res.project } : prev));
      setActiveStep(nextStep);
      invalidateApiCache("/api/projects");
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save progress.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleSelectBoard(boardEntry: TemplateEvaluatedBoard) {
    if (!canManage) return;
    setSaving(true);
    try {
      await apiFetch(`/api/projects/${projectId}/wizard`, {
        method: "PATCH",
        body: JSON.stringify({
          boardProfileId: boardEntry.boardProfileId,
          displayType,
        }),
      });
      invalidateApiCache("/api/projects");
      const refreshed = await apiFetch<ProjectDetailResponse>(
        `/api/projects/${projectId}`
      );
      setDetail(refreshed);
      setDraftPins(refreshed.project.pin_config || {});
      toast.success(
        `Selected ${boardEntry.boardSpec.manufacturer} ${boardEntry.boardSpec.model} with conflict-free pin defaults.`
      );
      setActiveStep(3);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not select board.");
    } finally {
      setSaving(false);
    }
  }

  function handleResetRecommendedPins() {
    if (!detail?.boardSpec || !templateBoards) return;
    const matched = templateBoards.compatibleBoards.find(
      (b) => b.boardSpec.slug === detail.boardSpec?.slug
    );
    if (!matched) return;
    const recommended =
      displayType !== "none" ? matched.defaultPinsWithDisplay : matched.defaultPins;
    setDraftPins(recommended);
    toast.info("Restored recommended conflict-free pin mapping for this board.");
  }

  async function handleSaveStep3Pins() {
    if (liveWiringPlan && !liveWiringPlan.valid) {
      toast.error("Resolve all GPIO pin conflicts before continuing.");
      return;
    }
    const ok = await persistProgress(4, {
      displayType,
      pinConfig: draftPins,
    });
    if (ok) {
      await loadWizardData();
    }
  }

  async function handleMarkFirmwareInstalled(
    version: string,
    method: "web_serial" | "cli_preinstalled"
  ) {
    setSaving(true);
    try {
      await apiFetch(`/api/projects/${projectId}/wizard`, {
        method: "PATCH",
        body: JSON.stringify({
          firmwareInstallStatus: "installed",
          installedFirmwareVersion: version,
          firmwareInstallMethod:
            method === "web_serial" ? "usb_webserial" : "preinstalled",
        }),
      });
      invalidateApiCache("/api/projects");
      await loadWizardData();
      toast.success(`Recorded HomecoreOS-Access v${version} installation.`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update firmware status."
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleGeneratePairingCode(): Promise<string | null> {
    setGeneratingCode(true);
    try {
      const res = await apiFetch<{
        code: string;
        expiresAt: string;
      }>(`/api/projects/${projectId}/pairing-code`, {
        method: "POST",
      });
      setPairingCode(res.code);
      setPairingExpiresAt(res.expiresAt);
      return res.code;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not generate pairing code."
      );
      return null;
    } finally {
      setGeneratingCode(false);
    }
  }

  async function handleBleProvisionAndPair() {
    if (!bleWifiSsid.trim()) {
      toast.error("Enter your 2.4 GHz Wi-Fi network SSID first.");
      return;
    }
    const support = isWebBluetoothSupported();
    if (!support.supported) {
      toast.error(
        support.reason ||
          "Web Bluetooth is unavailable in this browser. Use the Wi-Fi portal (192.168.4.1) instead."
      );
      return;
    }

    setBleBusy(true);
    setBleStatusText("Requesting 6-digit project pairing code...");
    const client = new HomecoreBleClient();
    bleClientRef.current = client;

    try {
      const code = pairingCode || (await handleGeneratePairingCode());
      if (!code) throw new Error("Pairing code could not be issued.");

      setBleStatusText("Select your HomecoreOS-Access ESP32 board in the Bluetooth prompt...");
      await client.connectAndAuthenticate({ candidatePins: [] });

      setBleStatusText("Sending encrypted Wi-Fi & pairing credentials over BLE...");
      await client.sendEncryptedCommand({
        action: "provision_wifi",
        ssid: bleWifiSsid.trim(),
        password: bleWifiPass,
        backend_url: window.location.origin,
        pair_code: code,
      });

      setBleStatusText(
        "Credentials sent! Waiting for board to join Wi-Fi and pair with HomecoreOS..."
      );
      toast.success(
        "Wi-Fi & pairing code sent over Bluetooth LE. Waiting for board connection..."
      );

      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const refreshed = await apiFetch<ProjectDetailResponse>(
          `/api/projects/${projectId}`
        );
        setDetail(refreshed);
        if (refreshed.board?.pairing_status === "paired") {
          setBleStatusText("Paired and authenticated with HomecoreOS!");
          toast.success("Board paired and connected!");
          break;
        }
      }
    } catch (err) {
      const msg =
        err instanceof BleClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Bluetooth provisioning failed.";
      setBleStatusText(null);
      toast.error(msg);
    } finally {
      client.disconnect();
      bleClientRef.current = null;
      setBleBusy(false);
    }
  }

  async function handleRunHardwareTest() {
    setTestingHardware(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        dispatchedOverMqtt: boolean;
        hardwareTestStatus: string;
      }>(`/api/projects/${projectId}/hardware-test`, {
        method: "POST",
      });
      toast.info(
        res.dispatchedOverMqtt
          ? "Hardware self-test dispatched to the ESP32 reader over MQTT."
          : "Hardware self-test queued; the board will run it when it reconnects."
      );
      await loadWizardData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Hardware test failed.");
    } finally {
      setTestingHardware(false);
    }
  }

  async function handleCompleteSetup() {
    setSaving(true);
    try {
      await apiFetch(`/api/projects/${projectId}/complete-setup`, {
        method: "POST",
      });
      invalidateApiCache("/api/projects");
      toast.success("Attendly hardware terminal is active! Opening workspace...");
      onNavigate(`/projects/${projectId}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not complete setup.");
    } finally {
      setSaving(false);
    }
  }

  if (loading || !detail) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-xs text-muted-foreground">
        <RiLoader4Line className="size-4 animate-spin" />
        Loading hardware setup wizard...
      </div>
    );
  }

  const { project, template, board, boardSpec } = detail;
  const requiredSignalRoles = template.pinRoles.filter(
    (req) => req.required || (displayType !== "none" && req.enabledWhenDisplay)
  );

  // Available digital GPIOs on selected board for pin dropdowns
  const selectableBoardGpios = (boardSpec?.gpio_definitions ?? []).filter(
    (g) => !g.restrictions.reserved && !g.restrictions.flash_psram_conflict
  );

  return (
    <div className="space-y-6 pb-14" data-testid="project-install-wizard-page">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => onNavigate("/projects")}>
            <RiArrowLeftLine className="mr-1.5 size-4" />
            Save & Exit to Projects
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold text-foreground">{project.name}</h1>
              <Badge variant="info" size="sm">
                {template.name} Setup
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Dedicated ESP32 Hardware Installation · Progress saves automatically at each step
            </p>
          </div>
        </div>

        {project.status === "active" && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onNavigate(`/projects/${project.id}`)}
          >
            Open Attendly Workspace
          </Button>
        )}
      </div>

      {/* 7-Step Horizontal Stepper Rail */}
      <nav
        aria-label="Project setup progress"
        className="grid grid-cols-2 gap-2 rounded-2xl border border-border bg-card p-3 sm:grid-cols-4 lg:grid-cols-7"
      >
        {WIZARD_STEPS.map((s) => {
          const isCurrent = activeStep === s.step;
          const isCompleted = s.step < activeStep || s.step < project.setup_step;
          const canJump = s.step <= Math.max(activeStep, project.setup_step);

          return (
            <button
              key={s.step}
              type="button"
              disabled={!canJump}
              onClick={() => canJump && setActiveStep(s.step)}
              className={cn(
                "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
                isCurrent
                  ? "border-teal-500/60 bg-teal-500/10 text-foreground"
                  : isCompleted
                    ? "border-border bg-muted/30 text-foreground hover:bg-muted/50"
                    : "border-transparent bg-transparent text-muted-foreground opacity-60"
              )}
            >
              <span
                className={cn(
                  "flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                  isCurrent
                    ? "bg-teal-600 text-white"
                    : isCompleted
                      ? "bg-emerald-600 text-white"
                      : "bg-muted text-muted-foreground"
                )}
              >
                {isCompleted && !isCurrent ? (
                  <RiCheckLine className="size-3.5" />
                ) : (
                  s.step
                )}
              </span>
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">{s.title}</div>
                <div className="truncate text-[10px] text-muted-foreground">
                  {s.subtitle}
                </div>
              </div>
            </button>
          );
        })}
      </nav>

      {/* =====================================================================
          STEP 1: COMPONENTS CHECKLIST & TERMINAL IDENTITY
         ===================================================================== */}
      {activeStep === 1 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Step 1 — Terminal Details & Hardware Components Checklist
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Confirm your terminal name, optional status screen, and verify you have the required 3.3V RFID & audio components on your bench.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Project / Terminal Name
              </label>
              <Input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="Main Office Attendly"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Entrance / Location Label
              </label>
              <Input
                value={locationLabel}
                onChange={(e) => setLocationLabel(e.target.value)}
                placeholder="Front Lobby Reception"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                External I2C Status Display
              </label>
              <select
                value={displayType}
                onChange={(e) =>
                  setDisplayType(e.target.value as AttendlyDisplayType)
                }
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs text-foreground"
              >
                <option value="none">None (Buzzer + Web Live Feed)</option>
                <option value="ssd1306_oled">
                  0.96&quot; SSD1306 I2C OLED (128x64, 3.3V)
                </option>
                <option value="hd44780_i2c">
                  16x2 HD44780 Character LCD (PCF8574 I2C)
                </option>
              </select>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-semibold text-foreground">
              Hardware Bill of Materials Checklist
            </div>
            <div className="divide-y divide-border rounded-xl border border-border">
              {template.components.map((comp) => {
                const state = componentChecklist[comp.id];
                const isReady = state === true || state === "available";
                return (
                  <div
                    key={comp.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-3.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {comp.name}
                        </span>
                        <Badge
                          variant={comp.required ? "default" : "outline"}
                          size="sm"
                        >
                          {comp.required ? "Required" : "Optional"} · {comp.quantityLabel}
                        </Badge>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {comp.operatingVoltage} · {comp.interfaceLabel}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {comp.purpose}
                      </p>
                      {comp.notes && (
                        <p className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                          {comp.notes}
                        </p>
                      )}
                    </div>

                    <Button
                      size="sm"
                      variant={isReady ? "default" : "outline"}
                      onClick={() =>
                        setComponentChecklist((prev) => ({
                          ...prev,
                          [comp.id]: isReady ? "pending" : "available",
                        }))
                      }
                    >
                      {isReady ? (
                        <>
                          <RiCheckLine className="mr-1 size-3.5" />
                          On Bench
                        </>
                      ) : (
                        "Mark On Hand"
                      )}
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end border-t border-border pt-4">
            <Button
              disabled={saving || !projectName.trim()}
              onClick={() =>
                void persistProgress(2, {
                  name: projectName.trim(),
                  timezone,
                  displayType,
                  componentChecklist,
                  settings: {
                    locationLabel: locationLabel.trim(),
                  },
                })
              }
            >
              Continue to ESP32 Board Selection
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* =====================================================================
          STEP 2: COMPATIBLE ESP32 BOARD SELECTION
         ===================================================================== */}
      {activeStep === 2 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Step 2 — Select Your Dedicated ESP32 Board
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Select the exact ESP32 model you are dedicating to {project.name}. HomecoreOS automatically computes safe, conflict-free SPI, Buzzer, and I2C pins for that board.
              </p>
            </div>
            {board && (
              <Badge variant="success" size="sm">
                Current: {board.board_model}
              </Badge>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {(templateBoards?.compatibleBoards ?? []).map((b) => {
              const isSelected =
                project.selected_board_slug === b.boardSpec.slug;
              return (
                <div
                  key={b.boardProfileId}
                  className={cn(
                    "flex flex-col justify-between rounded-xl border p-4 transition-colors",
                    isSelected
                      ? "border-teal-500 bg-teal-500/5"
                      : "border-border bg-muted/15 hover:border-foreground/25"
                  )}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-foreground">
                          {b.boardSpec.manufacturer} {b.boardSpec.model}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {b.boardSpec.chip_variant} · {b.boardSpec.flash_size_mb}MB Flash
                          {b.boardSpec.psram_size_mb > 0
                            ? ` · ${b.boardSpec.psram_size_mb}MB PSRAM`
                            : ""}
                        </div>
                      </div>
                      <Badge
                        variant={b.tier === "recommended" ? "success" : "info"}
                        size="sm"
                      >
                        {b.tier === "recommended" ? "Recommended" : "Compatible"}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                      <span>{b.safePinCount} safe GPIOs</span>
                      <span>·</span>
                      <span>
                        {b.boardSpec.supports_ble_wifi_provisioning
                          ? "BLE + Wi-Fi Setup"
                          : "Wi-Fi SoftAP Setup"}
                      </span>
                    </div>

                    {displayType !== "none" && !b.supportsOptionalDisplay && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">
                        Compact header count: supports RC522 + Buzzer without external I2C display.
                      </div>
                    )}
                  </div>

                  <Button
                    size="sm"
                    variant={isSelected ? "default" : "outline"}
                    className="mt-4 w-full"
                    disabled={saving}
                    onClick={() => void handleSelectBoard(b)}
                  >
                    {isSelected
                      ? "Selected — Continue to Wiring"
                      : `Select ${b.boardSpec.model}`}
                  </Button>
                </div>
              );
            })}
          </div>

          {(templateBoards?.incompatibleBoards?.length ?? 0) > 0 && (
            <div className="rounded-xl border border-border bg-muted/30 p-4 text-xs">
              <div className="flex items-center gap-2 font-semibold text-foreground">
                <RiAlertLine className="size-4 text-amber-500" />
                Incompatible Catalog Boards (Excluded Automatically)
              </div>
              <div className="mt-2 space-y-1 text-muted-foreground">
                {templateBoards?.incompatibleBoards.map((ib) => (
                  <div key={ib.boardProfileId}>
                    <strong className="text-foreground">
                      {ib.boardSpec.manufacturer} {ib.boardSpec.model}:
                    </strong>{" "}
                    {ib.reasons.join(" ")}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button variant="outline" onClick={() => setActiveStep(1)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            {boardSpec && (
              <Button onClick={() => setActiveStep(3)}>
                Continue to Pin Mapping & Diagram
                <RiArrowRightLine className="ml-1.5 size-4" />
              </Button>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          STEP 3: BOARD-SPECIFIC PIN MAPPING & WIRING DIAGRAM
         ===================================================================== */}
      {activeStep === 3 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          {!boardSpec || !liveWiringPlan ? (
            <StatusAlert tone="warning" title="Select an ESP32 board first">
              Return to Step 2 and select your ESP32 board model to generate its pinout diagram.
            </StatusAlert>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-foreground">
                    Step 3 — Exact Pin Mapping & Wiring Schematic ({boardSpec.manufacturer}{" "}
                    {boardSpec.model})
                  </h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Recommended conflict-free pins are pre-selected below. Customize any GPIO if your jumper layout requires it — HomecoreOS validates every pin against strapping, flash, USB, and input-only constraints in real time.
                  </p>
                </div>

                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleResetRecommendedPins}
                >
                  <RiRefreshLine className="mr-1.5 size-3.5" />
                  Reset to Recommended Defaults
                </Button>
              </div>

              {/* GPIO Role Selector Grid */}
              <div className="grid gap-3 rounded-xl border border-border bg-muted/20 p-4 sm:grid-cols-2 lg:grid-cols-4">
                {requiredSignalRoles.map((req) => {
                  const currentVal = draftPins[req.role];
                  return (
                    <div key={req.role} className="space-y-1">
                      <label className="flex items-center justify-between text-xs font-semibold text-foreground">
                        <span>
                          {req.componentName} · {req.terminalLabel}
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {(req.busGroup ?? "gpio").toUpperCase()}
                        </span>
                      </label>
                      <select
                        value={currentVal ?? ""}
                        onChange={(e) => {
                          const parsed = Number(e.target.value);
                          setDraftPins((prev) => ({
                            ...prev,
                            [req.role]: Number.isFinite(parsed) ? parsed : null,
                          }));
                        }}
                        className="h-9 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground"
                      >
                        {selectableBoardGpios
                          .filter((g) =>
                            req.direction === "input"
                              ? g.capabilities.digital_in
                              : g.capabilities.digital_out
                          )
                          .map((g) => (
                            <option key={g.pin} value={g.pin}>
                              {g.board_pin_name || g.label} (GPIO{g.pin})
                              {g.restrictions.strapping_pin ? " — Strapping" : ""}
                            </option>
                          ))}
                      </select>
                      <p className="text-[11px] text-muted-foreground">
                        {req.signalLabel} · {req.description}
                      </p>
                    </div>
                  );
                })}
              </div>

              {/* Live Interactive Board Vector Schematic + Connection Schedule */}
              <ProjectBoardWiringDiagram
                boardSpec={boardSpec}
                wiringPlan={liveWiringPlan}
              />

              <div className="flex items-center justify-between border-t border-border pt-4">
                <Button variant="outline" onClick={() => setActiveStep(2)}>
                  <RiArrowLeftLine className="mr-1.5 size-4" />
                  Change Board
                </Button>
                <Button
                  disabled={saving || !liveWiringPlan.valid}
                  onClick={() => void handleSaveStep3Pins()}
                >
                  Save Pinout & Continue to Assembly
                  <RiArrowRightLine className="ml-1.5 size-4" />
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {/* =====================================================================
          STEP 4: HARDWARE ASSEMBLY GUIDE
         ===================================================================== */}
      {activeStep === 4 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Step 4 — Guided Hardware Assembly & Pre-Power Safety Check
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Keep your USB cable unplugged from your computer while wiring jumper leads. Check off each stage as you complete it.
            </p>
          </div>

          <div className="space-y-3">
            {template.assemblySteps.map((stepItem) => {
              const checked =
                assemblyChecklist[stepItem.id] === true ||
                assemblyChecklist[stepItem.id] === "available";
              return (
                <div
                  key={stepItem.id}
                  className={cn(
                    "rounded-xl border p-4 transition-colors",
                    checked
                      ? "border-emerald-500/40 bg-emerald-500/5"
                      : "border-border bg-muted/15"
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" size="sm">
                          Stage {stepItem.stepNumber}
                        </Badge>
                        <h3 className="text-sm font-semibold text-foreground">
                          {stepItem.title}
                        </h3>
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {stepItem.summary}
                      </p>
                      {stepItem.details.length > 0 && (
                        <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                          {stepItem.details.map((d, di) => (
                            <li key={di}>{d}</li>
                          ))}
                        </ul>
                      )}
                      {stepItem.safetyWarning && (
                        <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                          <RiAlertLine className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span>{stepItem.safetyWarning}</span>
                        </div>
                      )}
                    </div>

                    <Button
                      size="sm"
                      variant={checked ? "default" : "outline"}
                      onClick={() =>
                        setAssemblyChecklist((prev) => ({
                          ...prev,
                          [stepItem.id]: !checked,
                        }))
                      }
                    >
                      {checked ? (
                        <>
                          <RiCheckLine className="mr-1 size-3.5" />
                          Verified
                        </>
                      ) : (
                        "Mark Verified"
                      )}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button variant="outline" onClick={() => setActiveStep(3)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back to Wiring Diagram
            </Button>
            <Button
              disabled={saving}
              onClick={() =>
                void persistProgress(5, {
                  assemblyChecklist,
                })
              }
            >
              Continue to HomecoreOS-Access Firmware
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* =====================================================================
          STEP 5: DEDICATED PROJECT FIRMWARE INSTALLATION (HomecoreOS-Access)
         ===================================================================== */}
      {activeStep === 5 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  Step 5 — Install Dedicated{" "}
                  <code className="font-mono">HomecoreOS-Access</code> Firmware
                </h2>
                {project.firmware_install_status === "installed" && (
                  <Badge variant="success" size="sm">
                    Installed (v{project.installed_firmware_version ?? "1.0.0"})
                  </Badge>
                )}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                This step installs the dedicated <strong>HomecoreOS-Access</strong> RFID terminal firmware (<code className="font-mono">firmware/access/</code>) directly over USB Web Serial. Standard smart-home relay firmware is strictly isolated and never offered here.
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-muted/15 p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-foreground">
              <RiUsbLine className="size-4 text-teal-600 dark:text-teal-400" />
              Method A — Flash Directly from Browser over USB Cable (Recommended)
            </div>
            <UsbFlashWizard
              ref={usbFlashRef}
              canManage={canManage}
              firmwareFamily="homecoreos-access"
              initialBoardSlug={boardSpec?.slug}
              boardInstanceId={project.board_instance_id ?? undefined}
              projectId={projectId}
              onFlashCompleted={(info) => {
                void handleMarkFirmwareInstalled(info.version, "web_serial");
              }}
              onContinueToSetup={() => {
                void persistProgress(6);
              }}
              onBack={() => setActiveStep(4)}
            />
          </div>

          <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <RiHardDrive2Line className="size-4 text-muted-foreground" />
                  Method B — Board Pre-Flashed via ESP-IDF CLI (<code className="font-mono">idf.py -C firmware/access flash</code>)
                </div>
                <p className="text-xs text-muted-foreground">
                  Already built and flashed <code className="font-mono">HomecoreOS-Access</code> from source over USB? Confirm the version to proceed to Wi-Fi & pairing.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  value={cliFirmwareVersion}
                  onChange={(e) => setCliFirmwareVersion(e.target.value)}
                  className="h-8 w-24 font-mono text-xs"
                  placeholder="1.0.0"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={async () => {
                    await handleMarkFirmwareInstalled(
                      cliFirmwareVersion.trim() || "1.0.0",
                      "cli_preinstalled"
                    );
                  }}
                >
                  Confirm Pre-Flashed
                </Button>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button variant="outline" onClick={() => setActiveStep(4)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back to Assembly
            </Button>
            <Button
              disabled={saving}
              onClick={() => void persistProgress(6)}
            >
              Continue to Wi-Fi & Pairing
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* =====================================================================
          STEP 6: WI-FI / BLE PROVISIONING & ACCOUNT PAIRING
         ===================================================================== */}
      {activeStep === 6 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Step 6 — Connect Board to 2.4 GHz Wi-Fi & Pair with {project.name}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Pair your flashed <code className="font-mono">HomecoreOS-Access</code> board over Bluetooth LE or the local Wi-Fi Setup Portal so it receives its EMQX TLS credentials and pin configuration.
              </p>
            </div>
            <Badge
              variant={board?.pairing_status === "paired" ? "success" : "warning"}
              size="sm"
            >
              {board?.pairing_status === "paired"
                ? "Board Paired"
                : "Awaiting Pairing"}
            </Badge>
          </div>

          {board?.pairing_status === "paired" && (
            <StatusAlert tone="success" title="ESP32 Terminal Paired & Linked!">
              <strong>{board.board_model}</strong> is paired to{" "}
              <strong>{project.name}</strong> (reported firmware family:{" "}
              <code className="font-mono">
                {board.reported_firmware_family ?? "homecoreos-access"}
              </code>
              ). Proceed to Step 7 to run the live hardware self-test.
            </StatusAlert>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            {/* Option 1: Web Bluetooth */}
            <div className="space-y-4 rounded-xl border border-border bg-muted/15 p-5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <RiBluetoothConnectLine className="size-4 text-sky-500" />
                Option 1 — Wireless Bluetooth LE Provisioning (Fastest)
              </div>
              <p className="text-xs text-muted-foreground">
                Sends your 2.4 GHz Wi-Fi credentials and 6-digit pairing code directly to the board over encrypted BLE Security-1.
              </p>

              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    2.4 GHz Wi-Fi Network Name (SSID)
                  </label>
                  <Input
                    value={bleWifiSsid}
                    onChange={(e) => setBleWifiSsid(e.target.value)}
                    placeholder="Office-WiFi-2.4G"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    Wi-Fi Password
                  </label>
                  <Input
                    type="password"
                    value={bleWifiPass}
                    onChange={(e) => setBleWifiPass(e.target.value)}
                    placeholder="Wi-Fi password"
                  />
                </div>
                {bleStatusText && (
                  <div className="rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                    {bleStatusText}
                  </div>
                )}
                <Button
                  className="w-full"
                  disabled={bleBusy || !canManage}
                  onClick={() => void handleBleProvisionAndPair()}
                >
                  {bleBusy ? (
                    <>
                      <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                      Provisioning over BLE...
                    </>
                  ) : (
                    <>
                      <RiBluetoothConnectLine className="mr-1.5 size-4" />
                      Connect & Pair via Bluetooth LE
                    </>
                  )}
                </Button>
              </div>
            </div>

            {/* Option 2: 6-Digit Pairing Code + SoftAP 192.168.4.1 */}
            <div className="space-y-4 rounded-xl border border-border bg-muted/15 p-5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <RiWifiLine className="size-4 text-teal-500" />
                Option 2 — 6-Digit Pairing Code & Local Wi-Fi Portal (192.168.4.1)
              </div>
              <p className="text-xs text-muted-foreground">
                Works on every browser and on boards without Bluetooth. Connect to the board&apos;s{" "}
                <code className="font-mono">HomecoreOS-Setup-XXXX</code> Wi-Fi hotspot, open{" "}
                <code className="font-mono">http://192.168.4.1</code>, and enter the 6-digit pairing code below.
              </p>

              <div className="rounded-xl border border-border bg-background p-4 text-center">
                {pairingCode ? (
                  <div className="space-y-2">
                    <div className="font-mono text-3xl font-bold tracking-[0.25em] text-foreground">
                      {pairingCode}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      Valid until{" "}
                      {pairingExpiresAt
                        ? new Date(pairingExpiresAt).toLocaleTimeString()
                        : "15 minutes"}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard?.writeText(pairingCode);
                        toast.success("Copied 6-digit pairing code.");
                      }}
                    >
                      <RiFileCopyLine className="mr-1.5 size-3.5" />
                      Copy Code
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    disabled={generatingCode || !canManage}
                    onClick={() => void handleGeneratePairingCode()}
                  >
                    {generatingCode ? (
                      <>
                        <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                        Issuing Code...
                      </>
                    ) : (
                      "Generate 6-Digit Pairing Code"
                    )}
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button variant="outline" onClick={() => setActiveStep(5)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back to Firmware
            </Button>
            <Button
              disabled={saving}
              onClick={() => void persistProgress(7)}
            >
              Continue to Hardware Verification
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* =====================================================================
          STEP 7: HARDWARE CONNECTIVITY & FIRST TEST
         ===================================================================== */}
      {activeStep === 7 && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Step 7 — Verify Live Hardware & Launch {project.name}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Confirm your ESP32 board is online, trigger a live hardware diagnostic (RC522 SPI version check + buzzer chirp + display test), and launch your Attendly workspace.
            </p>
          </div>

          {/* Live Board Status Strip */}
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="text-[11px] text-muted-foreground">ESP32 Board</div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {board?.board_model ?? "Not selected"}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="text-[11px] text-muted-foreground">Pairing Status</div>
              <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <RiShieldCheckLine
                  className={cn(
                    "size-4",
                    board?.pairing_status === "paired"
                      ? "text-emerald-500"
                      : "text-amber-500"
                  )}
                />
                {board?.pairing_status ?? "pending"}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="text-[11px] text-muted-foreground">
                Cloud MQTT TLS Link
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {board?.status === "online" ? "Online & Synced" : "Waiting for Online"}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="text-[11px] text-muted-foreground">
                Hardware Self-Test
              </div>
              <div className="mt-1 text-xs font-semibold text-foreground">
                {project.hardware_test_status.toUpperCase()}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/15 p-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <RiToolsLine className="size-4 text-teal-500" />
                Live Peripheral Self-Test (RC522 + Buzzer + Display)
              </div>
              <p className="text-xs text-muted-foreground">
                Publishes a diagnostic command over MQTT so your ESP32 reads the MFRC522 silicon version register, chirps the piezo buzzer, and displays a test banner.
              </p>
            </div>
            <Button
              variant="outline"
              disabled={testingHardware || !project.board_instance_id}
              onClick={() => void handleRunHardwareTest()}
            >
              {testingHardware ? (
                <>
                  <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                  Running Test...
                </>
              ) : (
                <>
                  <RiPlayCircleLine className="mr-1.5 size-4" />
                  Run Hardware Self-Test
                </>
              )}
            </Button>
          </div>

          <div className="rounded-xl border border-border bg-muted/15 p-4 text-xs text-muted-foreground">
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <RiInformationLine className="size-4 text-sky-500" />
              Quick Hardware Troubleshooting
            </div>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                <strong>RC522 not detected (`0x00` or `0xFF`):</strong> Verify{" "}
                <code className="font-mono">3.3V</code> and{" "}
                <code className="font-mono">GND</code> first, then check{" "}
                <code className="font-mono">SDA(SS)</code>,{" "}
                <code className="font-mono">SCK</code>,{" "}
                <code className="font-mono">MOSI</code>,{" "}
                <code className="font-mono">MISO</code>, and{" "}
                <code className="font-mono">RST</code> against Step 3.
              </li>
              <li>
                <strong>Card tap does not beep:</strong> Ensure you are using a{" "}
                <strong>13.56 MHz</strong> MIFARE / NTAG card (125 kHz EM4100 cards use a different frequency and will not respond).
              </li>
            </ul>
          </div>

          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button variant="outline" onClick={() => setActiveStep(6)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back to Pairing
            </Button>
            <Button
              disabled={saving || !project.board_instance_id}
              onClick={() => void handleCompleteSetup()}
            >
              <RiCheckboxCircleLine className="mr-1.5 size-4" />
              {saving
                ? "Activating..."
                : "Activate & Open Attendly Workspace"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
