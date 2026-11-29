import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  RiArrowLeftLine,
  RiArrowRightLine,
  RiCheckLine,
  RiCheckboxCircleLine,
  RiEditLine,
  RiHardDrive2Line,
  RiLoader4Line,
  RiLock2Line,
  RiRefreshLine,
  RiShieldCheckLine,
  RiUsbLine,
  RiWifiLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  chipFamilyLabel,
  evaluateReleaseCompatibilityForBoard,
  normalizeProjectPinConfig,
  resolveDefaultProjectPinMap,
  validateProjectPinAssignments,
  type AttendlyDisplayType,
  type BoardProfileSpec,
  type ProjectBoardWiringPlan,
  type ProjectPinConfig,
  type ProjectPinValidationIssue,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import { BoardVectorSvg } from "@/components/boards/BoardVectorSvg";
import { ControllerSetupModal } from "@/components/controllers/ControllerSetupModal";
import { StatusAlert } from "@/components/shared/AppUi";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/reui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "cn";
import type { BoardProfileItem, ControllerItem, FirmwareReleaseItem, HomeItem } from "@/features/types";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import {
  ATTENDLY_PIN_FIELDS,
  ProjectPinEditorModal,
  type ProjectPinFieldKey,
  type ProjectPinFieldMeta,
} from "./ProjectPinEditorModal";
import type {
  ProjectDetailResponse,
  TemplateCatalogSummary,
  TemplateEvaluatedBoard,
} from "./types";

export interface ProjectInstallWizardPageProps {
  projectId: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}

const SETUP_STEPS = [
  { step: 1, title: "Name Project", shortTitle: "Name" },
  { step: 2, title: "Select Board", shortTitle: "Board" },
  { step: 3, title: "Wiring & Pins", shortTitle: "Wiring" },
  { step: 4, title: "Firmware Config", shortTitle: "Firmware" },
  { step: 5, title: "USB Flashing", shortTitle: "Flash" },
  { step: 6, title: "Board Setup", shortTitle: "Connect" },
] as const;

export function ProjectInstallWizardPage({
  projectId,
  canManage,
  onNavigate,
}: ProjectInstallWizardPageProps) {
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [evaluatedBoards, setEvaluatedBoards] = useState<TemplateEvaluatedBoard[]>([]);
  const [accessReleases, setAccessReleases] = useState<FirmwareReleaseItem[]>([]);
  const [controllers, setControllers] = useState<ControllerItem[]>([]);
  const [homes, setHomes] = useState<HomeItem[]>([]);
  const [catalogBoards, setCatalogBoards] = useState<BoardProfileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  // Current wizard step (1..6, or 7 = Finish screen)
  const [step, setStep] = useState<number>(1);
  const initializedProjectIdRef = useRef<string | null>(null);
  const projectNameDirtyRef = useRef(false);
  const boardSelectionDirtyRef = useRef(false);
  const pinConfigDirtyRef = useRef(false);
  const displayTypeDirtyRef = useRef(false);
  const editingPinModalOpenRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastConfirmedUpdatedAtRef = useRef<string | null>(null);

  // Step 1: Name
  const [projectName, setProjectName] = useState("Attendly");
  const [step1Error, setStep1Error] = useState<string | null>(null);

  useEffect(() => {
    initializedProjectIdRef.current = null;
    projectNameDirtyRef.current = false;
    boardSelectionDirtyRef.current = false;
    pinConfigDirtyRef.current = false;
    displayTypeDirtyRef.current = false;
    lastConfirmedUpdatedAtRef.current = null;
    loadSeqRef.current += 1;
    setStep1Error(null);
    setLoadError(null);
    setLoading(true);
  }, [projectId]);

  // Step 2: Board selection & lock
  const [selectedBoardProfileId, setSelectedBoardProfileId] = useState<string>("");
  const [pendingBoardChange, setPendingBoardChange] = useState<TemplateEvaluatedBoard | null>(
    null
  );

  // Step 3: Wiring & pins
  const [pinConfig, setPinConfig] = useState<ProjectPinConfig>({});
  const [displayType, setDisplayType] = useState<AttendlyDisplayType>("none");
  const [editingPinField, setEditingPinField] = useState<ProjectPinFieldMeta | null>(null);

  useEffect(() => {
    editingPinModalOpenRef.current = Boolean(editingPinField);
  }, [editingPinField]);

  // Step 4: Firmware config
  const [selectedReleaseId, setSelectedReleaseId] = useState<string>("");
  const [eraseAll, setEraseAll] = useState<boolean>(false);

  // Step 5 & 6: Reused HomecoreOS modals
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [setupModalInitialView, setSetupModalInitialView] = useState<"flash" | "setup">("flash");
  const [flashVerifiedVersion, setFlashVerifiedVersion] = useState<string | null>(null);
  const [bindingBoardId, setBindingBoardId] = useState<string>("");
  const [binding, setBinding] = useState(false);
  const [completing, setCompleting] = useState(false);

  const loadWizardData = useCallback(
    async (options?: { background?: boolean }) => {
      if (options?.background && (savingRef.current || editingPinModalOpenRef.current)) {
        return;
      }
      const reqSeq = ++loadSeqRef.current;
      try {
        if (!options?.background) {
          setLoadError(null);
        }
        const [det, fwRes, ctrlRes, homeRes, catRes] = await Promise.all([
          apiFetch<ProjectDetailResponse>(`/api/projects/${projectId}`),
          apiFetch<{ releases: FirmwareReleaseItem[] }>("/api/firmware/releases").catch(() => ({
            releases: [] as FirmwareReleaseItem[],
          })),
          apiFetch<{ controllers: ControllerItem[] }>("/api/board-instances").catch(() => ({
            controllers: [] as ControllerItem[],
          })),
          apiFetch<{ homes: HomeItem[] }>("/api/homes").catch(() => ({
            homes: [] as HomeItem[],
          })),
          apiFetch<{ boards: BoardProfileItem[] }>("/api/board-library/catalog").catch(() => ({
            boards: [] as BoardProfileItem[],
          })),
        ]);

        // Discard response if a newer load or confirmed PATCH superseded it.
        if (reqSeq !== loadSeqRef.current) return;

        // Ignore stale real-time snapshots older than our latest confirmed save.
        if (
          options?.background &&
          lastConfirmedUpdatedAtRef.current &&
          det.project.updated_at &&
          det.project.updated_at < lastConfirmedUpdatedAtRef.current
        ) {
          return;
        }

        const tplSlug = det.project.template_slug || det.template?.slug || "attendly";
        const tplRes = await apiFetch<{
          template: TemplateCatalogSummary;
          evaluatedBoards?: TemplateEvaluatedBoard[];
          compatibleBoards?: TemplateEvaluatedBoard[];
          incompatibleBoards?: TemplateEvaluatedBoard[];
        }>(`/api/projects/templates/${tplSlug}`).catch(() => null);

        if (reqSeq !== loadSeqRef.current) return;

        const normalizedBoards = tplRes
          ? (tplRes.evaluatedBoards ?? [
              ...(tplRes.compatibleBoards ?? []),
              ...(tplRes.incompatibleBoards ?? []),
            ])
          : null;

        if (normalizedBoards) {
          setEvaluatedBoards(normalizedBoards);
        }

        const matchedEvalBoard = normalizedBoards
          ? (normalizedBoards.find(
              (b) =>
                (det.project.selected_board_profile_id &&
                  b.boardProfileId === det.project.selected_board_profile_id) ||
                (det.project.selected_board_slug &&
                  b.boardSpec.slug === det.project.selected_board_slug)
            ) ?? null)
          : null;

        const resolvedBoardSpec = det.boardSpec ?? matchedEvalBoard?.boardSpec ?? null;
        const normalizedPins = normalizeProjectPinConfig(
          det.project.pin_config,
          det.template
        );
        const serverDisplay: AttendlyDisplayType = det.project.display_type ?? "none";

        if (det.project.updated_at) {
          if (
            !lastConfirmedUpdatedAtRef.current ||
            det.project.updated_at >= lastConfirmedUpdatedAtRef.current
          ) {
            lastConfirmedUpdatedAtRef.current = det.project.updated_at;
          }
        }

        setDetail((prev) => ({
          ...det,
          project: {
            ...det.project,
            pin_config: normalizedPins,
          },
          boardSpec: resolvedBoardSpec ?? prev?.boardSpec ?? null,
        }));

        const isInitialProjectLoad = initializedProjectIdRef.current !== projectId;
        if (isInitialProjectLoad || !projectNameDirtyRef.current) {
          setProjectName(det.project.name || "Attendly");
          projectNameDirtyRef.current = false;
        }

        if (isInitialProjectLoad || !boardSelectionDirtyRef.current) {
          const nextBoardId =
            det.project.selected_board_profile_id ?? matchedEvalBoard?.boardProfileId ?? "";
          if (isInitialProjectLoad || nextBoardId) {
            setSelectedBoardProfileId(nextBoardId);
            boardSelectionDirtyRef.current = false;
          }
        }

        if (isInitialProjectLoad || !displayTypeDirtyRef.current) {
          setDisplayType(serverDisplay);
          displayTypeDirtyRef.current = false;
        }

        if (isInitialProjectLoad || !pinConfigDirtyRef.current) {
          const hasAnyAssignedPin = Object.values(normalizedPins).some(
            (v) => typeof v === "number"
          );
          if (hasAnyAssignedPin || !resolvedBoardSpec) {
            setPinConfig(normalizedPins);
          } else {
            setPinConfig(
              resolveDefaultProjectPinMap(resolvedBoardSpec, det.template, {
                includeOptionalDisplay: serverDisplay !== "none",
              })
            );
          }
          pinConfigDirtyRef.current = false;
        }

        if (det.project.installed_firmware_version) {
          setFlashVerifiedVersion(det.project.installed_firmware_version);
        }

        if (isInitialProjectLoad) {
          if (det.project.status !== "setup_in_progress") {
            setStep(7);
          } else {
            setStep(Math.min(Math.max(det.project.setup_step || 1, 1), 6));
          }
          initializedProjectIdRef.current = projectId;
        }

        setAccessReleases(
          (fwRes.releases ?? []).filter((r) => r.firmware_family === "homecoreos-access")
        );
        setControllers(ctrlRes.controllers ?? []);
        setHomes(homeRes.homes ?? []);
        setCatalogBoards(catRes.boards ?? []);
      } catch (err) {
        if (reqSeq !== loadSeqRef.current) return;
        const message = err instanceof Error ? err.message : "Failed to load project setup.";
        if (!options?.background) {
          setLoadError(message);
          toast.error(message);
        }
      } finally {
        if (reqSeq === loadSeqRef.current && !options?.background) {
          setLoading(false);
        }
      }
    },
    [projectId]
  );

  useEffect(() => {
    void loadWizardData();
  }, [loadWizardData]);

  const handleLiveSync = useCallback(() => {
    void loadWizardData({ background: true });
  }, [loadWizardData]);

  useLiveSync(handleLiveSync, { kinds: ["project", "board"] });

  const compatibleBoards = useMemo(
    () => evaluatedBoards.filter((b) => b.compatible),
    [evaluatedBoards]
  );

  const selectedEvaluatedBoard = useMemo(
    () =>
      evaluatedBoards.find((b) => b.boardProfileId === selectedBoardProfileId) ??
      (detail?.project.selected_board_profile_id
        ? evaluatedBoards.find(
            (b) => b.boardProfileId === detail.project.selected_board_profile_id
          )
        : undefined) ??
      (detail?.project.selected_board_slug
        ? evaluatedBoards.find(
            (b) => b.boardSpec.slug === detail.project.selected_board_slug
          )
        : undefined) ??
      null,
    [
      evaluatedBoards,
      selectedBoardProfileId,
      detail?.project.selected_board_profile_id,
      detail?.project.selected_board_slug,
    ]
  );

  const activeBoardSpec: BoardProfileSpec | null = useMemo(() => {
    if (step === 2 && selectedEvaluatedBoard) {
      return selectedEvaluatedBoard.boardSpec;
    }
    return detail?.boardSpec ?? selectedEvaluatedBoard?.boardSpec ?? null;
  }, [detail?.boardSpec, selectedEvaluatedBoard, step]);

  // Board selection is locked once the user has saved a board and moved to Step 3+
  const isBoardLocked = Boolean(
    detail?.project.selected_board_profile_id && (detail.project.setup_step ?? 1) >= 3
  );

  // Live pin validation & wiring plan using shared HomecoreOS authority
  const pinValidation = useMemo(() => {
    if (!activeBoardSpec || !detail?.template) return null;
    return validateProjectPinAssignments(
      activeBoardSpec,
      detail.template,
      pinConfig,
      displayType
    );
  }, [activeBoardSpec, detail?.template, displayType, pinConfig]);

  const wiringPlan = useMemo(() => {
    if (!activeBoardSpec || !detail?.template) return null;
    return buildProjectBoardWiringPlan(
      activeBoardSpec,
      detail.template,
      pinConfig,
      displayType
    );
  }, [activeBoardSpec, detail?.template, displayType, pinConfig]);

  // Compatible HomecoreOS-Access firmware releases for the chosen board
  const compatibleReleases = useMemo(() => {
    if (!activeBoardSpec) return accessReleases;
    return accessReleases.filter((rel) => {
      const check = evaluateReleaseCompatibilityForBoard({
        release: rel,
        board: activeBoardSpec,
      });
      return check.compatible;
    });
  }, [accessReleases, activeBoardSpec]);

  useEffect(() => {
    if (!selectedReleaseId && compatibleReleases.length > 0) {
      setSelectedReleaseId(compatibleReleases[0]!.id);
    }
  }, [compatibleReleases, selectedReleaseId]);

  const selectedRelease = useMemo(
    () => compatibleReleases.find((r) => r.id === selectedReleaseId) ?? compatibleReleases[0] ?? null,
    [compatibleReleases, selectedReleaseId]
  );

  // Save helpers
  async function saveSetupProgress(
    patch: Record<string, unknown>,
    nextStep?: number,
    options?: {
      navigateToStep?: number | null;
      onError?: (message: string) => void;
      expectedBoardSpec?: BoardProfileSpec | null;
      requireBoardProfileId?: string;
      rethrow?: boolean;
    }
  ) {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    try {
      const payload = nextStep !== undefined ? { ...patch, setupStep: nextStep } : patch;
      const res = await apiFetch<{
        project?: ProjectDetailResponse["project"];
        boardSpec?: BoardProfileSpec | null;
        pinValidation?: {
          valid: boolean;
          errors: ProjectPinValidationIssue[];
          warnings: ProjectPinValidationIssue[];
        } | null;
        wiringPlan?: ProjectBoardWiringPlan | null;
      }>(`/api/projects/${projectId}/wizard`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      if (!res?.project?.id) {
        throw new Error("Server did not return updated project details.");
      }
      if (
        options?.requireBoardProfileId &&
        res.project.selected_board_profile_id !== options.requireBoardProfileId
      ) {
        throw new Error(
          "Selected ESP32 board could not be confirmed on the server. Please try again."
        );
      }

      // Supersede any in-flight GET so stale responses cannot overwrite this confirmed save.
      loadSeqRef.current += 1;
      if (res.project.updated_at) {
        lastConfirmedUpdatedAtRef.current = res.project.updated_at;
      }

      const normalizedSavedPins = normalizeProjectPinConfig(
        res.project.pin_config,
        detail?.template
      );
      const savedProject: ProjectDetailResponse["project"] = {
        ...res.project,
        pin_config: normalizedSavedPins,
      };

      invalidateApiCache("/api/projects");
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              project: savedProject,
              boardSpec: res.boardSpec ?? options?.expectedBoardSpec ?? prev.boardSpec,
              pinValidation: res.pinValidation ?? prev.pinValidation,
              wiringPlan: res.wiringPlan ?? prev.wiringPlan,
            }
          : prev
      );

      if (patch.name !== undefined) {
        setProjectName(savedProject.name);
        projectNameDirtyRef.current = false;
      }
      if (patch.boardProfileId !== undefined) {
        setSelectedBoardProfileId(savedProject.selected_board_profile_id ?? "");
        boardSelectionDirtyRef.current = false;
      }
      if (patch.pinConfig !== undefined || patch.boardProfileId !== undefined) {
        setPinConfig(normalizedSavedPins);
        pinConfigDirtyRef.current = false;
      }
      if (patch.displayType !== undefined) {
        setDisplayType(savedProject.display_type ?? "none");
        displayTypeDirtyRef.current = false;
      }

      const targetStep =
        options?.navigateToStep !== undefined ? options.navigateToStep : nextStep;
      if (targetStep !== undefined && targetStep !== null) {
        setStep(targetStep);
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save setup progress.";
      options?.onError?.(message);
      toast.error(message);
      if (options?.rethrow) {
        throw err instanceof Error ? err : new Error(message);
      }
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function validateStep1ProjectName(rawName: string): { trimmed: string; error: string | null } {
    const trimmed = rawName.trim();
    if (!trimmed) {
      return { trimmed, error: "Please enter a project name." };
    }
    if (trimmed.length > 120) {
      return { trimmed, error: "Project name must be 120 characters or fewer." };
    }
    return { trimmed, error: null };
  }

  async function handleStep1Next(event?: FormEvent) {
    event?.preventDefault();
    if (!canManage) {
      const msg = "You do not have permission to update project setup.";
      setStep1Error(msg);
      toast.error(msg);
      return;
    }
    const { trimmed, error } = validateStep1ProjectName(projectName);
    if (error) {
      setStep1Error(error);
      toast.error(error);
      return;
    }
    setStep1Error(null);
    const persistedStep = Math.max(detail?.project.setup_step ?? 1, 2);
    await saveSetupProgress({ name: trimmed }, persistedStep, {
      navigateToStep: 2,
      onError: (msg) => setStep1Error(msg),
    });
  }

  async function handleStep1SaveAndExit() {
    if (!canManage) {
      onNavigate("/projects");
      return;
    }
    const currentSavedName = detail?.project.name ?? "";
    const trimmed = projectName.trim();
    if (!projectNameDirtyRef.current && trimmed === currentSavedName) {
      onNavigate("/projects");
      return;
    }
    const { error } = validateStep1ProjectName(projectName);
    if (error) {
      setStep1Error(error);
      toast.error(error);
      return;
    }
    setStep1Error(null);
    const persistedStep = Math.max(detail?.project.setup_step ?? 1, 1);
    const saved = await saveSetupProgress({ name: trimmed }, persistedStep, {
      navigateToStep: null,
      onError: (msg) => setStep1Error(msg),
    });
    if (saved) {
      onNavigate("/projects");
    }
  }

  function handleSelectBoard(board: TemplateEvaluatedBoard) {
    if (isBoardLocked && board.boardProfileId !== selectedBoardProfileId) {
      setPendingBoardChange(board);
      return;
    }
    const keepingSavedBoard =
      board.boardProfileId === detail?.project.selected_board_profile_id &&
      Object.values(normalizeProjectPinConfig(pinConfig, detail?.template)).some(
        (v) => typeof v === "number"
      );
    setSelectedBoardProfileId(board.boardProfileId);
    boardSelectionDirtyRef.current =
      board.boardProfileId !== (detail?.project.selected_board_profile_id ?? "");
    if (!keepingSavedBoard) {
      setPinConfig(
        normalizeProjectPinConfig(
          displayType !== "none" && board.supportsOptionalDisplay
            ? board.defaultPinsWithDisplay
            : board.defaultPins,
          detail?.template
        )
      );
    }
  }

  async function confirmBoardResetAndChange() {
    if (!pendingBoardChange) return;
    const nextBoard = pendingBoardChange;
    setPendingBoardChange(null);
    const nextPins = normalizeProjectPinConfig(nextBoard.defaultPins, detail?.template);
    const saved = await saveSetupProgress(
      {
        boardProfileId: nextBoard.boardProfileId,
        displayType: "none",
        pinConfig: nextPins,
      },
      2,
      {
        navigateToStep: 2,
        expectedBoardSpec: nextBoard.boardSpec,
        requireBoardProfileId: nextBoard.boardProfileId,
      }
    );
    if (saved) {
      toast.info("Board changed and wiring configuration reset to safe defaults.");
    }
  }

  async function handleStep2Next() {
    if (!selectedEvaluatedBoard) {
      toast.error("Select a compatible ESP32 board to continue.");
      return;
    }
    const normalizedCurrent = normalizeProjectPinConfig(pinConfig, detail?.template);
    const keepingSavedBoard =
      selectedEvaluatedBoard.boardProfileId === detail?.project.selected_board_profile_id;
    const hasCurrentRequiredPins = (detail?.template.pinRoles ?? [])
      .filter((r) => r.required)
      .every((r) => typeof normalizedCurrent[r.role] === "number");

    const nextPins =
      keepingSavedBoard && hasCurrentRequiredPins
        ? normalizedCurrent
        : normalizeProjectPinConfig(
            displayType !== "none" && selectedEvaluatedBoard.supportsOptionalDisplay
              ? selectedEvaluatedBoard.defaultPinsWithDisplay
              : selectedEvaluatedBoard.defaultPins,
            detail?.template
          );

    const persistedStep = Math.max(detail?.project.setup_step ?? 2, 3);
    await saveSetupProgress(
      {
        boardProfileId: selectedEvaluatedBoard.boardProfileId,
        pinConfig: nextPins,
        displayType,
      },
      persistedStep,
      {
        navigateToStep: 3,
        expectedBoardSpec: selectedEvaluatedBoard.boardSpec,
        requireBoardProfileId: selectedEvaluatedBoard.boardProfileId,
      }
    );
  }

  async function handlePinFieldSave(
    fieldKey: ProjectPinFieldKey,
    pin: number | null
  ): Promise<boolean> {
    if (!activeBoardSpec || !detail?.template) {
      throw new Error("Board specification is unavailable. Reload or re-select your board.");
    }
    const previousPins = pinConfig;
    const nextPins = normalizeProjectPinConfig(
      {
        ...pinConfig,
        [fieldKey]: pin,
      },
      detail.template
    );

    const check = validateProjectPinAssignments(
      activeBoardSpec,
      detail.template,
      nextPins,
      displayType
    );
    const fieldError = check.errors.find((e) => e.role === fieldKey);
    if (fieldError) {
      throw new Error(fieldError.message);
    }

    // Update wiring diagram and validation immediately, then persist to backend.
    pinConfigDirtyRef.current = true;
    setPinConfig(nextPins);

    const resolvedBoardProfileId =
      detail.project.selected_board_profile_id ??
      selectedEvaluatedBoard?.boardProfileId ??
      (selectedBoardProfileId || undefined);

    try {
      const persistedStep = Math.max(detail.project.setup_step ?? 3, 3);
      const saved = await saveSetupProgress(
        {
          ...(resolvedBoardProfileId ? { boardProfileId: resolvedBoardProfileId } : {}),
          pinConfig: nextPins,
          displayType,
        },
        persistedStep,
        {
          navigateToStep: null,
          expectedBoardSpec: activeBoardSpec,
          rethrow: true,
        }
      );
      if (saved) {
        toast.success("Pin assignment saved.");
      }
      return saved;
    } catch (err) {
      // Revert local wizard state while keeping the modal open with the user's choice.
      setPinConfig(previousPins);
      pinConfigDirtyRef.current = false;
      throw err;
    }
  }

  async function handleToggleOptionalDisplay(checked: boolean) {
    if (!activeBoardSpec || !detail?.template) return;
    const previousDisplay = displayType;
    const previousPins = pinConfig;
    const nextDisplay: AttendlyDisplayType = checked ? "ssd1306_oled" : "none";
    const normalizedCurrent = normalizeProjectPinConfig(pinConfig, detail.template);

    let nextPins: ProjectPinConfig;
    if (checked) {
      const fallbackDefaults =
        selectedEvaluatedBoard?.defaultPinsWithDisplay ??
        resolveDefaultProjectPinMap(activeBoardSpec, detail.template, {
          includeOptionalDisplay: true,
        });
      nextPins = normalizeProjectPinConfig(
        {
          ...normalizedCurrent,
          display_sda: normalizedCurrent.display_sda ?? fallbackDefaults.display_sda ?? null,
          display_scl: normalizedCurrent.display_scl ?? fallbackDefaults.display_scl ?? null,
        },
        detail.template
      );
    } else {
      nextPins = normalizeProjectPinConfig(
        {
          ...normalizedCurrent,
          display_sda: null,
          display_scl: null,
        },
        detail.template
      );
    }

    displayTypeDirtyRef.current = true;
    pinConfigDirtyRef.current = true;
    setDisplayType(nextDisplay);
    setPinConfig(nextPins);

    const persistedStep = Math.max(detail.project.setup_step ?? 3, 3);
    const saved = await saveSetupProgress(
      {
        pinConfig: nextPins,
        displayType: nextDisplay,
      },
      persistedStep,
      {
        navigateToStep: null,
        expectedBoardSpec: activeBoardSpec,
      }
    );
    if (!saved) {
      setDisplayType(previousDisplay);
      setPinConfig(previousPins);
      displayTypeDirtyRef.current = false;
      pinConfigDirtyRef.current = false;
    }
  }

  async function handleStep3Next() {
    if (!activeBoardSpec) {
      toast.error("Select a compatible ESP32 board before continuing.");
      return;
    }
    if (!pinValidation?.valid) {
      toast.error("Resolve all pin validation errors before continuing.");
      return;
    }
    const normalizedPins = normalizeProjectPinConfig(pinConfig, detail?.template);
    const persistedStep = Math.max(detail?.project.setup_step ?? 3, 4);
    await saveSetupProgress(
      {
        pinConfig: normalizedPins,
        displayType,
      },
      persistedStep,
      {
        navigateToStep: 4,
        expectedBoardSpec: activeBoardSpec,
      }
    );
  }

  async function handleStep4Next() {
    if (!activeBoardSpec || !pinValidation?.valid) {
      toast.error("Board and pin configuration must be valid before flashing.");
      return;
    }
    await saveSetupProgress(
      {
        installedFirmwareVersion: selectedRelease?.version ?? detail?.project.installed_firmware_version ?? null,
      },
      5
    );
  }

  async function handleBindExistingBoard() {
    if (!bindingBoardId) return;
    setBinding(true);
    try {
      await apiFetch(`/api/projects/${projectId}/bind-board`, {
        method: "POST",
        body: JSON.stringify({ boardInstanceId: bindingBoardId }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Board linked to project. Verifying backend communication...");
      await loadWizardData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not bind board.");
    } finally {
      setBinding(false);
    }
  }

  // Step 6 verification gates
  const assignedBoard = detail?.board ?? null;
  const isBoardAuthenticated = Boolean(
    assignedBoard && assignedBoard.pairing_status === "paired"
  );
  const isBoardAssigned = Boolean(assignedBoard && detail?.project.board_instance_id === assignedBoard.id);
  const isWifiConnected = Boolean(assignedBoard?.wifi_connected);
  const isMqttConnected = Boolean(assignedBoard?.mqtt_connected);
  const isBackendVerified = Boolean(
    assignedBoard &&
      (assignedBoard.status === "online" || Boolean(assignedBoard.last_communication_at))
  );
  const allConnectionChecksPassed =
    isBoardAuthenticated &&
    isBoardAssigned &&
    isWifiConnected &&
    isMqttConnected &&
    isBackendVerified;

  const isFlashVerified = Boolean(
    flashVerifiedVersion || detail?.project.firmware_install_status === "installed"
  );

  async function handleCompleteSetup() {
    setCompleting(true);
    try {
      await apiFetch(`/api/projects/${projectId}/complete-setup`, {
        method: "POST",
      });
      invalidateApiCache("/api/projects");
      toast.success("Project installation completed!");
      setStep(7);
      await loadWizardData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not complete installation.");
    } finally {
      setCompleting(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-card py-16 text-xs text-muted-foreground">
        <RiLoader4Line className="size-4 animate-spin" />
        Loading project setup...
      </div>
    );
  }

  if (!detail) {
    return (
      <div
        className="mx-auto w-full min-w-0 max-w-2xl space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-6"
        data-testid="project-setup-load-error"
      >
        <StatusAlert tone="danger">
          {loadError || "Could not load this project setup."}
        </StatusAlert>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" size="sm" onClick={() => onNavigate("/projects")}>
            <RiArrowLeftLine className="mr-1.5 size-4" />
            Back to My Projects
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setLoading(true);
              void loadWizardData();
            }}
          >
            <RiRefreshLine className="mr-1.5 size-4" />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl space-y-6 pb-12" data-testid="project-setup-page">
      {/* Top Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-3 sm:flex-nowrap sm:items-center">
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => onNavigate("/projects")}
          >
            <RiArrowLeftLine className="mr-1.5 size-4" />
            My Projects
          </Button>
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-lg font-semibold leading-snug text-foreground">
              {detail.project.name} — Setup
            </h1>
            <p className="break-words text-xs text-muted-foreground">
              {detail.template.name} · Dedicated firmware:{" "}
              <span className="font-medium text-foreground">HomecoreOS-Access</span>
            </p>
          </div>
        </div>
        <Badge variant="outline" size="sm" className="w-fit shrink-0 font-mono text-[11px]">
          ID: {detail.project.id.slice(0, 8)}
        </Badge>
      </div>

      {/* Progress Stepper (Steps 1-6) */}
      {step <= 6 && (
        <nav
          aria-label="Project setup progress"
          className="grid grid-cols-2 gap-2 rounded-2xl border border-border bg-card p-3 sm:grid-cols-3 lg:grid-cols-6"
        >
          {SETUP_STEPS.map((s) => {
            const isCurrent = step === s.step;
            const isDone = step > s.step;
            return (
              <div
                key={s.step}
                aria-current={isCurrent ? "step" : undefined}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-xl px-2.5 py-2 text-xs transition-colors",
                  isCurrent
                    ? "bg-teal-500/15 font-semibold text-teal-700 dark:text-teal-300"
                    : isDone
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                      : "text-muted-foreground"
                )}
              >
                <span
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold",
                    isCurrent
                      ? "bg-teal-600 text-white"
                      : isDone
                        ? "bg-emerald-600 text-white"
                        : "bg-muted text-muted-foreground"
                  )}
                >
                  {isDone ? <RiCheckLine className="size-3.5" /> : s.step}
                </span>
                <span className="min-w-0 truncate">{s.shortTitle}</span>
              </div>
            );
          })}
        </nav>
      )}

      {/* STEP 1: Name Project */}
      {step === 1 && (
        <section
          className="w-full min-w-0 rounded-2xl border border-border bg-card p-4 sm:p-6"
          data-testid="setup-step-1"
        >
          <form onSubmit={(e) => void handleStep1Next(e)} className="min-w-0 space-y-5" noValidate>
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                Step 1 — Name Project
              </h2>
              <p className="break-words text-xs leading-relaxed text-muted-foreground">
                {detail.template.name}: {detail.template.shortDescription}
              </p>
            </div>

            {step1Error && (
              <div role="alert" data-testid="step1-error-alert" className="min-w-0">
                <StatusAlert tone="danger">{step1Error}</StatusAlert>
              </div>
            )}

            <div className="w-full min-w-0 max-w-md space-y-2">
              <label htmlFor="setup-project-name" className="block text-xs font-medium text-foreground">
                Project Name
              </label>
              <Input
                id="setup-project-name"
                value={projectName}
                onChange={(e) => {
                  setProjectName(e.target.value);
                  projectNameDirtyRef.current = true;
                  if (step1Error) setStep1Error(null);
                }}
                aria-invalid={Boolean(step1Error)}
                disabled={saving || !canManage}
                placeholder="Attendly"
                className="w-full min-w-0"
              />
              <p className="break-words text-[11px] leading-relaxed text-muted-foreground">
                Permanent Project ID:{" "}
                <span className="break-all font-mono text-foreground">{detail.project.id}</span>.
                Your setup progress is saved automatically so you can return later from My Projects.
              </p>
            </div>

            <div className="flex flex-col-reverse gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                disabled={saving}
                onClick={() => void handleStep1SaveAndExit()}
              >
                Save &amp; Exit
              </Button>
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={!canManage || saving}
                data-testid="step1-continue-btn"
              >
                {saving ? (
                  <>
                    <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    Next: Select Board
                    <RiArrowRightLine className="ml-1.5 size-4" />
                  </>
                )}
              </Button>
            </div>
          </form>
        </section>
      )}

      {/* STEP 2: Select Board */}
      {step === 2 && (
        <section
          className="w-full min-w-0 space-y-5 rounded-2xl border border-border bg-card p-4 sm:p-6"
          data-testid="setup-step-2"
        >
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                Step 2 — Select Board
              </h2>
              <p className="break-words text-xs leading-relaxed text-muted-foreground">
                Choose a compatible ESP32 board from the HomecoreOS Board Library. Once you move to
                Wiring &amp; Pins, this board selection is locked.
              </p>
            </div>
            {isBoardLocked && (
              <Badge variant="warning" size="sm" className="max-w-full shrink-0">
                <RiLock2Line className="mr-1 size-3.5 shrink-0" />
                <span className="truncate">Board Locked (Changing resets wiring)</span>
              </Badge>
            )}
          </div>

          {compatibleBoards.length === 0 ? (
            <StatusAlert tone="warning" title="Compatible boards unavailable">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span>
                  Could not load compatible ESP32 boards from the HomecoreOS Board Library.
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void loadWizardData()}
                >
                  <RiRefreshLine className="mr-1.5 size-3.5" />
                  Retry
                </Button>
              </div>
            </StatusAlert>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {compatibleBoards.map((board) => {
                const selected = board.boardProfileId === selectedBoardProfileId;
                return (
                  <button
                    key={board.boardProfileId}
                    type="button"
                    data-testid={`select-board-${board.boardSpec.slug}`}
                    onClick={() => handleSelectBoard(board)}
                    className={cn(
                      "flex min-w-0 w-full flex-col justify-between rounded-xl border p-4 text-left transition-all",
                      selected
                        ? "border-teal-500 bg-teal-500/5 ring-1 ring-teal-500/40"
                        : "border-border bg-background hover:border-foreground/30"
                    )}
                  >
                    <div className="min-w-0 w-full space-y-3">
                      <div className="flex h-28 w-full items-center justify-center overflow-hidden rounded-lg bg-muted/30 p-2">
                        <BoardVectorSvg
                          board={board.boardSpec as unknown as BoardProfileItem}
                          className="h-full max-h-24 w-auto max-w-full"
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 break-words text-sm font-semibold text-foreground">
                            {board.boardSpec.manufacturer} {board.boardSpec.model}
                          </span>
                          {board.tier === "recommended" && (
                            <Badge variant="success" size="sm" className="shrink-0">
                              Recommended
                            </Badge>
                          )}
                        </div>
                        <p className="mt-0.5 break-words text-[11px] text-muted-foreground">
                          {chipFamilyLabel(board.boardSpec.chip_family)} · {board.boardSpec.flash_size_mb}MB
                          Flash · {board.safePinCount} safe GPIOs
                        </p>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-col-reverse gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() => setStep(1)}
            >
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            <Button
              className="w-full sm:w-auto"
              disabled={!canManage || saving || !selectedEvaluatedBoard}
              data-testid="step2-continue-btn"
              onClick={() => void handleStep2Next()}
            >
              {saving ? "Saving..." : "Lock Board & Configure Wiring"}
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* Missing Board Recovery Panel (Steps 3-6) — prevents blank pages if board data is missing */}
      {step >= 3 && step <= 6 && !activeBoardSpec && (
        <section
          className="w-full min-w-0 space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-6"
          data-testid="step3-missing-board-recovery"
        >
          <div className="min-w-0 space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              {step === 3
                ? "Step 3 — Wiring and Pin Setup"
                : `Step ${step} — Board Configuration Unavailable`}
            </h2>
            <p className="break-words text-xs leading-relaxed text-muted-foreground">
              We could not restore the ESP32 board specification for this project. Retry loading the
              saved board data or return to Step 2 to select and save a compatible ESP32 board.
            </p>
          </div>

          <StatusAlert tone="warning" title="Saved board configuration unavailable">
            {detail.project.selected_board_profile_id
              ? "The saved ESP32 board profile could not be loaded right now. Try reloading, or return to Board Selection to pick a compatible board."
              : "No ESP32 board has been saved for this project yet. Return to Board Selection to choose and save a compatible board before configuring wiring."}
          </StatusAlert>

          <div className="flex flex-col-reverse gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <Button
              type="button"
              variant="outline"
              className="w-full sm:w-auto"
              data-testid="recovery-back-to-board-btn"
              onClick={() => setStep(2)}
            >
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back to Board Selection
            </Button>
            <Button
              type="button"
              className="w-full sm:w-auto"
              data-testid="recovery-retry-board-btn"
              onClick={() => void loadWizardData()}
            >
              <RiRefreshLine className="mr-1.5 size-4" />
              Retry Loading Board
            </Button>
          </div>
        </section>
      )}

      {/* STEP 3: Wiring and Pin Setup */}
      {step === 3 && activeBoardSpec && (
        <section
          className="w-full min-w-0 space-y-5 rounded-2xl border border-border bg-card p-4 sm:p-6"
          data-testid="setup-step-3"
        >
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                Step 3 — Wiring and Pin Setup
              </h2>
              <p className="break-words text-xs leading-relaxed text-muted-foreground">
                Locked board:{" "}
                <span className="font-semibold text-foreground">
                  {activeBoardSpec.manufacturer} {activeBoardSpec.model}
                </span>
                . Click any pin below to open the HomecoreOS pin-management modal.
              </p>
            </div>
            <Badge variant="outline" size="sm" className="shrink-0">
              <RiLock2Line className="mr-1 size-3.5" />
              Board Locked
            </Badge>
          </div>

          {/* Board SVG & Visual Wiring Diagram */}
          {wiringPlan && (
            <ProjectBoardWiringDiagram
              boardSpec={activeBoardSpec}
              wiringPlan={wiringPlan}
            />
          )}

          {/* Pin Validation Status */}
          {pinValidation && !pinValidation.valid && (
            <StatusAlert tone="danger" title="Resolve pin conflicts before continuing">
              <ul className="list-disc pl-4 text-xs">
                {pinValidation.errors.map((err, idx) => (
                  <li key={idx}>{err.message}</li>
                ))}
              </ul>
            </StatusAlert>
          )}

          {/* Component Pin Assignments Table */}
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Component GPIO Assignments
              </h3>
              {(selectedEvaluatedBoard?.supportsOptionalDisplay || displayType !== "none") && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">Optional OLED Display</span>
                  <Switch
                    checked={displayType !== "none"}
                    disabled={!canManage || saving}
                    onCheckedChange={(checked) => void handleToggleOptionalDisplay(checked)}
                  />
                </div>
              )}
            </div>

            <div className="divide-y divide-border/70 rounded-xl border border-border">
              {ATTENDLY_PIN_FIELDS.filter(
                (f) => !f.optional || displayType !== "none"
              ).map((field) => {
                const assigned = pinConfig[field.key];
                return (
                  <div
                    key={field.key}
                    data-testid={`pin-row-${field.key}`}
                    className="flex min-w-0 flex-col gap-2 px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <div className="break-words font-medium text-foreground">{field.label}</div>
                      <div className="break-words text-[11px] text-muted-foreground">
                        {field.componentName}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center justify-between gap-2 sm:justify-end">
                      <Badge
                        variant="outline"
                        size="sm"
                        className="font-mono"
                        data-testid={`pin-value-${field.key}`}
                      >
                        {assigned !== null && assigned !== undefined ? `GPIO ${assigned}` : "Unassigned"}
                      </Badge>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!canManage}
                        data-testid={`edit-pin-${field.key}`}
                        onClick={() => setEditingPinField(field)}
                      >
                        <RiEditLine className="mr-1 size-3.5" />
                        Change Pin
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col-reverse gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <Button
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() => setStep(2)}
            >
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            <Button
              className="w-full sm:w-auto"
              disabled={!canManage || saving || !pinValidation?.valid}
              data-testid="step3-continue-btn"
              onClick={() => void handleStep3Next()}
            >
              {saving ? "Saving..." : "Next: Firmware Configuration"}
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* STEP 4: Firmware Configuration */}
      {step === 4 && activeBoardSpec && (
        <section
          className="space-y-5 rounded-2xl border border-border bg-card p-6"
          data-testid="setup-step-4"
        >
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              Step 4 — Firmware Configuration
            </h2>
            <p className="text-xs text-muted-foreground">
              Dedicated project firmware:{" "}
              <span className="font-semibold text-foreground">HomecoreOS-Access</span>. The target
              board is locked to your Step 2 selection.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-xs space-y-1.5">
              <div className="text-muted-foreground">Selected Board (Locked)</div>
              <div className="text-sm font-semibold text-foreground">
                {activeBoardSpec.manufacturer} {activeBoardSpec.model}
              </div>
              <div className="text-muted-foreground">
                Target Chip: {chipFamilyLabel(activeBoardSpec.chip_family)} ({activeBoardSpec.chip_variant})
              </div>
            </div>

            <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-xs space-y-1.5">
              <div className="text-muted-foreground">Dedicated Firmware Family</div>
              <div className="flex items-center gap-2">
                <RiHardDrive2Line className="size-4 text-teal-600 dark:text-teal-400" />
                <span className="text-sm font-semibold text-foreground">HomecoreOS-Access</span>
              </div>
              <div className="text-muted-foreground">
                Pin configuration validated ({pinValidation?.valid ? "Valid" : "Needs review"})
              </div>
            </div>
          </div>

          <div className="max-w-md space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="access-firmware-version" className="text-xs font-medium text-foreground">
                Compatible HomecoreOS-Access Version
              </label>
              <Select
                value={selectedRelease?.id ?? "__none__"}
                onValueChange={(v) => setSelectedReleaseId(v === "__none__" ? "" : v)}
                disabled={compatibleReleases.length === 0}
              >
                <SelectTrigger id="access-firmware-version">
                  <SelectValue placeholder="Select HomecoreOS-Access version" />
                </SelectTrigger>
                <SelectContent>
                  {compatibleReleases.length === 0 ? (
                    <SelectItem value="__none__">No published HomecoreOS-Access release yet</SelectItem>
                  ) : (
                    compatibleReleases.map((rel) => (
                      <SelectItem key={rel.id} value={rel.id}>
                        HomecoreOS-Access v{rel.version} ({rel.channel})
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-border px-4 py-3">
              <div>
                <div className="text-xs font-medium text-foreground">
                  Erase flash before writing
                </div>
                <div className="text-[11px] text-muted-foreground">
                  Recommended when switching a board from standard HomecoreOS to HomecoreOS-Access.
                </div>
              </div>
              <Switch checked={eraseAll} onCheckedChange={setEraseAll} />
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-border/70 pt-4">
            <Button variant="outline" onClick={() => setStep(3)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            <Button disabled={!canManage || saving} onClick={() => void handleStep4Next()}>
              {saving ? "Saving..." : "Next: USB Firmware Flashing"}
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* STEP 5: USB Firmware Flashing */}
      {step === 5 && activeBoardSpec && (
        <section
          className="space-y-5 rounded-2xl border border-border bg-card p-6"
          data-testid="setup-step-5"
        >
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              Step 5 — USB Firmware Flashing
            </h2>
            <p className="text-xs text-muted-foreground">
              Flash <span className="font-semibold text-foreground">HomecoreOS-Access</span> onto{" "}
              <span className="font-semibold text-foreground">
                {activeBoardSpec.manufacturer} {activeBoardSpec.model}
              </span>{" "}
              using the standard HomecoreOS six-step USB flasher.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border/70 bg-muted/30 p-4">
            <div className="space-y-1 text-xs">
              <div className="font-semibold text-foreground">
                Target: {activeBoardSpec.manufacturer} {activeBoardSpec.model}
              </div>
              <div className="text-muted-foreground">
                Firmware: HomecoreOS-Access{" "}
                {selectedRelease ? `v${selectedRelease.version}` : "(auto-selected in flasher)"} ·{" "}
                {eraseAll ? "Full chip erase enabled" : "Standard write"}
              </div>
            </div>
            <Button
              data-testid="open-usb-flasher-btn"
              onClick={() => {
                setSetupModalInitialView("flash");
                setSetupModalOpen(true);
              }}
            >
              <RiUsbLine className="mr-1.5 size-4" />
              {isFlashVerified ? "Re-flash via USB" : "Open USB Firmware Flasher"}
            </Button>
          </div>

          {isFlashVerified ? (
            <StatusAlert tone="success" title="Firmware flashed and verified">
              HomecoreOS-Access {flashVerifiedVersion ? `v${flashVerifiedVersion}` : ""} is
              installed on your board. Continue to Step 6 to connect the board over BLE or Wi-Fi.
            </StatusAlert>
          ) : (
            <StatusAlert tone="info" title="USB flash verification required">
              Connect your ESP32 board over USB, click &ldquo;Open USB Firmware Flasher&rdquo;,
              select its serial port, and complete the six-step flashing flow before continuing.
            </StatusAlert>
          )}

          <div className="flex items-center justify-between border-t border-border/70 pt-4">
            <Button variant="outline" onClick={() => setStep(4)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            <Button
              disabled={!isFlashVerified}
              onClick={() => void saveSetupProgress({}, 6)}
            >
              Next: Board Setup &amp; Connection
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* STEP 6: Board Setup and Connection */}
      {step === 6 && activeBoardSpec && (
        <section
          className="space-y-5 rounded-2xl border border-border bg-card p-6"
          data-testid="setup-step-6"
        >
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              Step 6 — Board Setup and Connection
            </h2>
            <p className="text-xs text-muted-foreground">
              Use the HomecoreOS BLE or Wi-Fi setup flow to provision your HomecoreOS-Access board,
              then verify authentication, Wi-Fi, MQTT, and backend communication.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              data-testid="open-board-setup-btn"
              onClick={() => {
                setSetupModalInitialView("setup");
                setSetupModalOpen(true);
              }}
            >
              <RiWifiLine className="mr-1.5 size-4" />
              Open BLE / Wi-Fi Board Setup
            </Button>
            <Button variant="outline" size="sm" onClick={() => void loadWizardData()}>
              <RiRefreshLine className="mr-1.5 size-3.5" />
              Refresh Verification
            </Button>
          </div>

          {/* Link already-provisioned board if needed */}
          {!isBoardAssigned && controllers.length > 0 && (
            <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border/70 bg-muted/30 p-4">
              <div className="min-w-[220px] flex-1 space-y-1">
                <label className="text-xs font-medium text-foreground">
                  Or assign an already-paired board to this project
                </label>
                <Select value={bindingBoardId || "__none__"} onValueChange={(v) => setBindingBoardId(v === "__none__" ? "" : v)}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select paired board" />
                  </SelectTrigger>
                  <SelectContent>
                    {controllers.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name} ({c.board_model})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={!bindingBoardId || binding}
                onClick={() => void handleBindExistingBoard()}
              >
                {binding ? "Linking..." : "Assign Board"}
              </Button>
            </div>
          )}

          {/* Verification Checklist */}
          <div className="divide-y divide-border/70 rounded-xl border border-border">
            {[
              { label: "Board authenticated", ok: isBoardAuthenticated },
              { label: "Board assigned to this project", ok: isBoardAssigned },
              { label: "Wi-Fi connection verified", ok: isWifiConnected },
              { label: "MQTT broker connection verified", ok: isMqttConnected },
              { label: "Backend project communication verified", ok: isBackendVerified },
            ].map((item) => (
              <div key={item.label} className="flex items-center justify-between px-4 py-2.5 text-xs">
                <span className="text-foreground">{item.label}</span>
                <Badge variant={item.ok ? "success" : "outline"} size="sm">
                  {item.ok ? "Verified" : "Waiting"}
                </Badge>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between border-t border-border/70 pt-4">
            <Button variant="outline" onClick={() => setStep(5)}>
              <RiArrowLeftLine className="mr-1.5 size-4" />
              Back
            </Button>
            <Button
              disabled={!canManage || completing || !allConnectionChecksPassed}
              onClick={() => void handleCompleteSetup()}
              data-testid="finish-setup-btn"
            >
              {completing ? "Finalizing..." : "Complete Installation"}
              <RiCheckboxCircleLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* FINISH SCREEN */}
      {step === 7 && (
        <section
          className="space-y-6 rounded-2xl border border-emerald-500/30 bg-card p-8 text-center"
          data-testid="setup-finish-screen"
        >
          <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
            <RiShieldCheckLine className="size-8" />
          </div>
          <div className="space-y-1">
            <h2 className="text-xl font-semibold text-foreground">
              Installation Complete
            </h2>
            <p className="text-xs text-muted-foreground">
              {detail.project.name} is ready for live RFID attendance tracking.
            </p>
          </div>

          <div className="mx-auto grid max-w-lg gap-3 rounded-xl border border-border/70 bg-muted/30 p-4 text-left text-xs sm:grid-cols-2">
            <div>
              <div className="text-muted-foreground">Project Name</div>
              <div className="font-semibold text-foreground">{detail.project.name}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Selected Board</div>
              <div className="font-semibold text-foreground">
                {activeBoardSpec
                  ? `${activeBoardSpec.manufacturer} ${activeBoardSpec.model}`
                  : detail.board?.board_model ?? "Assigned Board"}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">Installed Firmware</div>
              <div className="font-mono font-semibold text-foreground">
                HomecoreOS-Access{" "}
                {detail.board?.firmware_version ??
                  detail.project.installed_firmware_version ??
                  "latest"}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">Connection Status</div>
              <Badge variant={detail.board?.status === "online" ? "success" : "info"} size="sm">
                {detail.board?.status === "online" ? "Online & Verified" : "Configured"}
              </Badge>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3">
            <Button variant="outline" onClick={() => onNavigate("/projects")}>
              Finish (My Projects)
            </Button>
            <Button onClick={() => onNavigate(`/projects/${detail.project.id}`)}>
              Open Project
              <RiArrowRightLine className="ml-1.5 size-4" />
            </Button>
          </div>
        </section>
      )}

      {/* Reused HomecoreOS Pin-Management Modal */}
      {activeBoardSpec && (
        <ProjectPinEditorModal
          open={Boolean(editingPinField)}
          onClose={() => setEditingPinField(null)}
          boardSpec={activeBoardSpec}
          field={editingPinField}
          pinConfig={pinConfig}
          displayType={displayType}
          onSavePin={handlePinFieldSave}
        />
      )}

      {/* Reused HomecoreOS Six-Step USB Flasher & BLE/Wi-Fi Board Setup Modal */}
      <ControllerSetupModal
        open={setupModalOpen}
        onClose={() => {
          setSetupModalOpen(false);
          void loadWizardData();
        }}
        initialView={setupModalInitialView}
        controllers={controllers}
        homes={homes}
        catalogBoards={catalogBoards}
        canManage={canManage}
        firmwareFamily="homecoreos-access"
        initialBoardSlug={activeBoardSpec?.slug}
        initialReleaseId={selectedRelease?.id}
        initialEraseAll={eraseAll}
        lockBoardSelection
        projectId={detail.project.id}
        boardInstanceId={detail.project.board_instance_id ?? undefined}
        onFlashCompleted={(info) => {
          setFlashVerifiedVersion(info.version);
          void loadWizardData();
        }}
        onSuccess={() => {
          void loadWizardData();
        }}
      />

      {/* Confirm Board Change (Resets Wiring) */}
      <AlertDialog
        open={Boolean(pendingBoardChange)}
        onOpenChange={(open) => !open && setPendingBoardChange(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Change board and reset wiring?</AlertDialogTitle>
            <AlertDialogDescription>
              Switching to{" "}
              {pendingBoardChange
                ? `${pendingBoardChange.boardSpec.manufacturer} ${pendingBoardChange.boardSpec.model}`
                : "another board"}{" "}
              will reset your saved GPIO pin assignments to safe defaults for the new board.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Current Board</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmBoardResetAndChange()}>
              Change Board &amp; Reset Wiring
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
