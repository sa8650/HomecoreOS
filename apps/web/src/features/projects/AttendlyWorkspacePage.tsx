import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowLeftLine,
  RiBarChartLine,
  RiCheckboxCircleLine,
  RiCheckLine,
  RiCpuLine,
  RiDeleteBinLine,
  RiEditLine,
  RiEyeLine,
  RiEyeOffLine,
  RiFileList3Line,
  RiHardDrive2Line,
  RiLoader4Line,
  RiRefreshLine,
  RiRfidLine,
  RiSettings3Line,
  RiShieldCheckLine,
  RiUsbLine,
  RiUser3Line,
  RiWifiLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  compareFirmwareVersions,
  normalizeProjectPinConfig,
  validateProjectPinAssignments,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync, useRealtimeStatus } from "@/lib/realtime/RealtimeProvider";
import { getRealtimeClient } from "@/lib/realtime/sync-client";
import { ACTIVE_OTA_STATUSES } from "@/lib/ota-status";
import { ControllerSetupModal } from "@/components/controllers/ControllerSetupModal";
import { OtaProgressPipeline } from "@/components/firmware/FirmwareProgressPipeline";
import { StatusAlert } from "@/components/shared/AppUi";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import type {
  BoardProfileItem,
  ControllerItem,
  FirmwareReleaseItem,
  FirmwareUpdateHistoryItem,
  HomeItem,
} from "@/features/types";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import {
  ATTENDLY_PIN_FIELDS,
  ProjectPinEditorModal,
  type ProjectPinFieldKey,
  type ProjectPinFieldMeta,
} from "./ProjectPinEditorModal";
import { AttendlyAttendanceExplorer } from "./AttendlyAttendanceExplorer";
import { AttendlyPolicyEditor } from "./AttendlyPolicyEditor";
import { ReplaceBoardDialog } from "./ReplaceBoardDialog";
import {
  INITIAL_ENROLLMENT_STATE,
  isPollingPhase,
  isTerminalPhase,
  phasePresentation,
  pollIntervalMs,
  reduceEnrollment,
  type EnrollmentPollPayload,
  type EnrollmentState,
} from "./attendly-enrollment-machine";
import type {
  AttendlyCardRow,
  AttendlyEmployeeRow,
  AttendlyOverviewResponse,
  AttendlyScanEventRow,
  ProjectDetailResponse,
} from "./types";

export interface AttendlyWorkspacePageProps {
  projectId: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}

type WorkspaceSection =
  | "overview"
  | "users"
  | "attendance-log"
  | "explorer"
  | "settings";

function maskCardUid(uid: string | null | undefined, revealed: boolean): string {
  if (!uid) return "—";
  if (revealed || uid.length <= 4) return uid;
  return `••••${uid.slice(-4)}`;
}

function formatServerTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

type BoardHealthLevel = "green" | "orange" | "red" | "grey";

export interface AttendlyBoardHealth {
  level: BoardHealthLevel;
  label: string;
  detail: string;
}

/**
 * A heartbeat older than this counts as stale — the same 180 s window the
 * Worker's monitoring uses (DEFAULT_OFFLINE_TIMEOUT_SECONDS).
 */
export const BOARD_HEARTBEAT_STALE_MS = 180_000;

function formatAge(iso: string, now: number): string {
  const ageMs = Math.max(0, now - new Date(iso).getTime());
  const s = Math.round(ageMs / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/**
 * Attendly Settings → Board & Hardware health.
 *
 * Derived ONLY from pairing_status, mqtt_connected and heartbeat freshness —
 * never from the board's `status` column alone, which can lag reality. When a
 * signal has never been reported the card says so ("Not Reported") instead of
 * inventing a state; there is deliberately no default-to-green path.
 */
export function deriveAttendlyBoardHealth(
  board: { pairing_status: string | null; mqtt_connected: boolean; last_heartbeat_at: string | null } | null | undefined,
  now: number = Date.now()
): AttendlyBoardHealth {
  if (!board) {
    return {
      level: "grey",
      label: "No Board",
      detail: "No board is assigned to this project.",
    };
  }
  const pairing = (board.pairing_status ?? "").trim();
  if (!pairing) {
    return {
      level: "grey",
      label: "Not Reported",
      detail: "This board has never reported a pairing state.",
    };
  }
  if (pairing === "revoked") {
    return {
      level: "red",
      label: "Pairing Revoked",
      detail: "This board's pairing was revoked. Re-pair it to restore attendance.",
    };
  }
  if (pairing !== "paired") {
    return {
      level: "orange",
      label: "Pairing Incomplete",
      detail: `Pairing status: ${pairing}. Finish setup to bring the reader online.`,
    };
  }
  const hbMs = board.last_heartbeat_at ? Date.parse(board.last_heartbeat_at) : NaN;
  if (!Number.isFinite(hbMs)) {
    return {
      level: "grey",
      label: "Not Reported",
      detail: "Paired, but this board has never sent a heartbeat.",
    };
  }
  if (now - hbMs > BOARD_HEARTBEAT_STALE_MS) {
    return {
      level: "orange",
      label: "Offline",
      detail: `Last heartbeat ${formatAge(board.last_heartbeat_at!, now)} (stale after ${BOARD_HEARTBEAT_STALE_MS / 1000}s).`,
    };
  }
  if (!board.mqtt_connected) {
    return {
      level: "orange",
      label: "MQTT Disconnected",
      detail: "Heartbeat is fresh, but the board's MQTT session is down.",
    };
  }
  return {
    level: "green",
    label: "Online",
    detail: `Heartbeat ${formatAge(board.last_heartbeat_at!, now)}, MQTT connected.`,
  };
}

const BOARD_HEALTH_BADGE: Record<
  BoardHealthLevel,
  { variant: "success" | "warning" | "destructive" | "outline"; dot: string }
> = {
  green: { variant: "success", dot: "bg-emerald-500" },
  orange: { variant: "warning", dot: "bg-amber-500" },
  red: { variant: "destructive", dot: "bg-red-500" },
  grey: { variant: "outline", dot: "bg-muted-foreground" },
};

export function AttendlyWorkspacePage({
  projectId,
  canManage,
  onNavigate,
}: AttendlyWorkspacePageProps) {
  const [section, setSection] = useState<WorkspaceSection>("overview");
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [overview, setOverview] = useState<AttendlyOverviewResponse | null>(null);
  const [employees, setEmployees] = useState<AttendlyEmployeeRow[]>([]);
  const [cards, setCards] = useState<AttendlyCardRow[]>([]);
  const [scanEvents, setScanEvents] = useState<AttendlyScanEventRow[]>([]);
  const [accessReleases, setAccessReleases] = useState<FirmwareReleaseItem[]>([]);
  const [releasesState, setReleasesState] = useState<"loading" | "ready" | "error">("loading");
  const [otaBusyReleaseId, setOtaBusyReleaseId] = useState<string | null>(null);
  /**
   * This reader's OTA jobs, restored from the Worker's history so an update
   * survives navigation away from Settings and a full page refresh, then kept
   * live from realtime patches (with a polling fallback while the tab is
   * offline from the realtime channel).
   */
  const [boardOtaHistory, setBoardOtaHistory] = useState<FirmwareUpdateHistoryItem[]>([]);
  /** The release the operator is about to confirm in the OTA dialog. */
  const [otaConfirmRelease, setOtaConfirmRelease] = useState<FirmwareReleaseItem | null>(null);
  const [otaConfirmBusy, setOtaConfirmBusy] = useState(false);
  const [controllers, setControllers] = useState<ControllerItem[]>([]);
  const [homes, setHomes] = useState<HomeItem[]>([]);
  const [catalogBoards, setCatalogBoards] = useState<BoardProfileItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Users section state
  const [userSearch, setUserSearch] = useState("");
  const [userDialogOpen, setUserDialogOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<AttendlyEmployeeRow | null>(null);
  const [userFullName, setUserFullName] = useState("");
  const [userCode, setUserCode] = useState("");
  const [userDepartment, setUserDepartment] = useState("");
  const [userEmail, setUserEmail] = useState("");
  const [savingUser, setSavingUser] = useState(false);
  const [deleteUserTarget, setDeleteUserTarget] = useState<AttendlyEmployeeRow | null>(null);

  // Live card enrollment — the single RFID registration workflow.
  const [enrollmentDialogOpen, setEnrollmentDialogOpen] = useState(false);
  const [associationEmployeeId, setAssociationEmployeeId] = useState("");
  const [cardLabel, setCardLabel] = useState("");
  const [savingAssociation, setSavingAssociation] = useState(false);
  /**
   * Live enrollment is a polled session, not a fire-and-forget POST. The old
   * `liveEnrollActive` boolean was set true, never revisited, and produced the
   * "Waiting for card tap..." modal that never resolved even though the card had
   * been saved.
   */
  const [enrollment, setEnrollment] = useState<EnrollmentState>(INITIAL_ENROLLMENT_STATE);

  // Attendance Log filters & pagination
  const [logSearch, setLogSearch] = useState("");
  const [logDateFrom, setLogDateFrom] = useState("");
  const [logDateTo, setLogDateTo] = useState("");
  const [revealUids, setRevealUids] = useState(false);
  const [logPage, setLogPage] = useState(1);
  const PAGE_SIZE = 15;

  // Settings state
  const [editPinConfig, setEditPinConfig] = useState<ProjectPinConfig>({});
  const [editingPinField, setEditingPinField] = useState<ProjectPinFieldMeta | null>(null);
  const [savingPins, setSavingPins] = useState(false);
  const [replaceBoardOpen, setReplaceBoardOpen] = useState(false);
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [setupModalView, setSetupModalView] = useState<
    "entry" | "flash" | "setup" | "recover" | "diagnostics"
  >("flash");
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  /** The wiring SVG stays collapsed so Settings remains compact. */
  const [wiringDiagramOpen, setWiringDiagramOpen] = useState(false);
  const [resetLogOpen, setResetLogOpen] = useState(false);
  const [resetLogConfirm, setResetLogConfirm] = useState("");
  const [resettingLog, setResettingLog] = useState(false);
  const [deleteProjectOpen, setDeleteProjectOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const loadWorkspace = useCallback(async () => {
    try {
      const [det, ov, empRes, cardRes] = await Promise.all([
        apiFetch<ProjectDetailResponse>(`/api/projects/${projectId}`),
        apiFetch<AttendlyOverviewResponse>(`/api/projects/${projectId}/attendly/overview`),
        apiFetch<{ employees: AttendlyEmployeeRow[] }>(
          `/api/projects/${projectId}/attendly/employees`
        ),
        apiFetch<{ cards: AttendlyCardRow[] }>(`/api/projects/${projectId}/attendly/cards`),
      ]);
      setDetail(det);
      setOverview(ov);
      setEmployees(empRes.employees ?? []);
      setCards(cardRes.cards ?? []);
      // The log shows the overview's recent scans; full history lives in the
      // Attendance Explorer (server-side search + pagination), so the bulk
      // `/attendly/records` synthesis is no longer fetched on every load.
      setScanEvents(ov.recentScans ?? []);
      setEditPinConfig(normalizeProjectPinConfig(det.project.pin_config, det.template));
      setRenameValue(det.project.name ?? "Attendly");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load Attendly workspace.");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useLiveSync(loadWorkspace, { kinds: ["project", "board"] });

  // Load firmware/board lists when entering Settings. The releases query is
  // family-scoped server-side (`firmwareFamily=homecoreos-access`) so an
  // Attendly reader can never be offered a smart-home image.
  useEffect(() => {
    if (section !== "settings") return;
    setReleasesState("loading");
    void Promise.all([
      apiFetch<{ releases: FirmwareReleaseItem[] }>(
        "/api/firmware/releases?firmwareFamily=homecoreos-access"
      ),
      apiFetch<{ controllers: ControllerItem[] }>("/api/board-instances").catch(() => ({
        controllers: [] as ControllerItem[],
      })),
      apiFetch<{ homes: HomeItem[] }>("/api/homes").catch(() => ({
        homes: [] as HomeItem[],
      })),
      apiFetch<{ boards: BoardProfileItem[] }>("/api/board-library/catalog").catch(() => ({
        boards: [] as BoardProfileItem[],
      })),
    ])
      .then(([fwRes, ctrlRes, homeRes, catRes]) => {
        setAccessReleases(
          (fwRes.releases ?? []).filter((r) => r.firmware_family === "homecoreos-access")
        );
        setReleasesState("ready");
        setControllers(ctrlRes.controllers ?? []);
        setHomes(homeRes.homes ?? []);
        setCatalogBoards(catRes.boards ?? []);
      })
      .catch(() => {
        // Distinguish "no releases published" from "could not reach the API":
        // an error must not masquerade as an empty catalog.
        setReleasesState("error");
      });
  }, [section]);

  // ---- OTA jobs for this reader: restore, live updates, confirm/start -------

  const boardId = detail?.board?.id ?? null;
  const runningFirmwareVersion = detail?.board?.firmware_version ?? null;

  const loadOtaHistory = useCallback(async () => {
    if (!boardId) {
      setBoardOtaHistory([]);
      return;
    }
    try {
      const res = await apiFetch<{ history?: FirmwareUpdateHistoryItem[] }>(
        "/api/firmware/updates?boardPurpose=project"
      );
      setBoardOtaHistory(
        (res.history ?? []).filter((h) => h.board_instance_id === boardId).slice(0, 5)
      );
    } catch {
      // Transient: the pipeline keeps showing whatever state we already have.
    }
  }, [boardId]);

  // Restore job state whenever Settings opens (covers page refresh and
  // coming back from another section).
  useEffect(() => {
    if (section === "settings") void loadOtaHistory();
  }, [section, loadOtaHistory]);

  const activeBoardOta = useMemo(
    () => boardOtaHistory.find((h) => ACTIVE_OTA_STATUSES.has(h.status)) ?? null,
    [boardOtaHistory]
  );

  // Show any running job, or the latest terminal outcome from the last
  // 30 minutes — long enough that a failure and its Retry survive a refresh.
  const visibleBoardOta = useMemo(() => {
    if (activeBoardOta) return activeBoardOta;
    const latest = boardOtaHistory[0];
    if (!latest) return null;
    const endedMs = Date.parse(latest.completed_at ?? latest.started_at);
    if (!Number.isFinite(endedMs)) return null;
    return Date.now() - endedMs <= 30 * 60_000 ? latest : null;
  }, [activeBoardOta, boardOtaHistory]);

  /**
   * `succeeded` counts as done only once the reader has reconnected and its
   * reported firmware version equals the job's target. The Worker already
   * refuses to write `succeeded` without that match; this closes the race
   * where the workspace detail has not caught up yet (refresh mid-reboot).
   */
  const otaVersionConfirmed = Boolean(
    visibleBoardOta &&
      visibleBoardOta.status === "succeeded" &&
      runningFirmwareVersion != null &&
      compareFirmwareVersions(runningFirmwareVersion, visibleBoardOta.target_version) === 0
  );
  const awaitingOtaVersionConfirm = Boolean(
    visibleBoardOta?.status === "succeeded" && !otaVersionConfirmed
  );
  const displayBoardOta = useMemo(() => {
    if (!visibleBoardOta) return null;
    if (visibleBoardOta.status === "succeeded" && !otaVersionConfirmed) {
      return {
        ...visibleBoardOta,
        status: "rebooting" as const,
        progress_percent: 95,
        error_message: null,
      };
    }
    return visibleBoardOta;
  }, [visibleBoardOta, otaVersionConfirmed]);

  /** Newest Access release by semver-ish compare — the dialog's target. */
  const newestAccessReleaseVersion = useMemo(() => {
    let best: string | null = null;
    for (const rel of accessReleases) {
      if (best == null || compareFirmwareVersions(rel.version, best) > 0) {
        best = rel.version;
      }
    }
    return best;
  }, [accessReleases]);

  const realtimeState = useRealtimeStatus().state;

  // Live patches for zero-lag progress, full refresh on terminal transitions
  // and reconnects (the same contract the generic Firmware page uses).
  useEffect(() => {
    if (!boardId) return;
    let cancelled = false;
    const refresh = async () => {
      if (cancelled) return;
      await loadOtaHistory();
    };
    const unsubscribe = getRealtimeClient().subscribe((batch) => {
      if (cancelled) return;
      if (batch.resync) {
        void refresh();
        return;
      }
      const boardEvents = batch.events.filter(
        (ev) => ev.entity === "board" && ev.id === boardId
      );
      if (boardEvents.length === 0) return;

      let needsFullRefresh = false;
      const patches: Array<{
        historyId: string;
        status: FirmwareUpdateHistoryItem["status"];
        progressPercent: number;
        errorMessage?: string | null;
        terminal?: boolean;
      }> = [];
      for (const ev of boardEvents) {
        const ota = (ev.patch as Record<string, unknown> | undefined)?.ota as
          | {
              historyId?: string;
              status?: FirmwareUpdateHistoryItem["status"];
              progressPercent?: number;
              errorMessage?: string | null;
              terminal?: boolean;
            }
          | undefined;
        if (ota?.historyId && ota.status) {
          patches.push({
            historyId: ota.historyId,
            status: ota.status,
            progressPercent: Number(ota.progressPercent ?? 0),
            errorMessage: ota.errorMessage,
            terminal: ota.terminal,
          });
          if (ota.terminal || !ACTIVE_OTA_STATUSES.has(ota.status)) {
            needsFullRefresh = true;
          }
        } else if (activeBoardOta) {
          needsFullRefresh = true;
        }
      }
      if (patches.length > 0) {
        setBoardOtaHistory((prev) => {
          const byId = new Map(patches.map((p) => [p.historyId, p]));
          let matched = false;
          const next = prev.map((row) => {
            const p = byId.get(row.id);
            if (!p) return row;
            matched = true;
            return {
              ...row,
              status: p.status,
              progress_percent: p.progressPercent,
              error_message:
                p.errorMessage !== undefined ? p.errorMessage : row.error_message,
              completed_at: p.terminal
                ? row.completed_at ?? new Date().toISOString()
                : row.completed_at,
            };
          });
          if (!matched) needsFullRefresh = true;
          return next;
        });
      }
      if (needsFullRefresh) {
        void refresh();
        void loadWorkspace();
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [boardId, activeBoardOta, loadOtaHistory, loadWorkspace]);

  // Polling fallback: while a job runs (or we are waiting for the rebooted
  // reader to report its new version) and the realtime channel is not live.
  useEffect(() => {
    if (section !== "settings" || !boardId) return;
    if (!activeBoardOta && !awaitingOtaVersionConfirm) return;
    if (realtimeState === "live") return;
    const timer = window.setInterval(() => {
      void loadOtaHistory();
      if (awaitingOtaVersionConfirm) void loadWorkspace();
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [
    section,
    boardId,
    activeBoardOta,
    awaitingOtaVersionConfirm,
    realtimeState,
    loadOtaHistory,
    loadWorkspace,
  ]);

  /** Confirms the dialog: starts the OTA and seeds the pipeline immediately. */
  async function handleConfirmStartOta() {
    const rel = otaConfirmRelease;
    if (!rel || otaConfirmBusy) return;
    setOtaConfirmBusy(true);
    setOtaBusyReleaseId(rel.id);
    try {
      const res = await apiFetch<{ update?: FirmwareUpdateHistoryItem }>(
        `/api/projects/${projectId}/firmware/ota`,
        {
          method: "POST",
          body: JSON.stringify({ releaseId: rel.id }),
        }
      );
      if (res.update) {
        const started = res.update;
        setBoardOtaHistory((prev) =>
          [started, ...prev.filter((h) => h.id !== started.id)].slice(0, 5)
        );
      }
      toast.success(
        "Firmware update started. The reader will restart and report the new version automatically."
      );
      invalidateApiCache("/api/firmware", "/api/projects");
      setOtaConfirmRelease(null);
      void loadWorkspace();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not start the firmware update."
      );
      setOtaConfirmRelease(null);
    } finally {
      setOtaConfirmBusy(false);
      setOtaBusyReleaseId(null);
    }
  }

  /** Cancels a job the reader has not started moving yet (pending/sending). */
  async function handleCancelOta(historyId: string) {
    try {
      await apiFetch(`/api/firmware/ota/${historyId}/cancel`, { method: "POST" });
      toast.success("Pending firmware update cancelled.");
      invalidateApiCache("/api/firmware", "/api/board-instances");
      await loadOtaHistory();
      await loadWorkspace();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not cancel the firmware update."
      );
    }
  }

  /** Retry re-opens the confirmation dialog for the release that failed. */
  function handleRetryOta(job: FirmwareUpdateHistoryItem) {
    const release =
      accessReleases.find((r) => r.id === job.release_id) ??
      accessReleases.find((r) => r.version === job.target_version) ??
      null;
    if (!release) {
      toast.error(
        "The release for this update is no longer published, so it cannot be retried."
      );
      return;
    }
    setOtaConfirmRelease(release);
  }

  // Filtered users
  const filteredEmployees = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter(
      (e) =>
        e.full_name.toLowerCase().includes(q) ||
        e.employee_code.toLowerCase().includes(q) ||
        (e.department ?? "").toLowerCase().includes(q) ||
        (e.activeCard?.card_uid ?? "").toLowerCase().includes(q)
    );
  }, [employees, userSearch]);

  // Filtered & paginated attendance logs
  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return scanEvents.filter((ev) => {
      if (logDateFrom && ev.server_received_at.slice(0, 10) < logDateFrom) return false;
      if (logDateTo && ev.server_received_at.slice(0, 10) > logDateTo) return false;
      if (!q) return true;
      return (
        (ev.employeeName ?? "").toLowerCase().includes(q) ||
        (ev.employeeCode ?? "").toLowerCase().includes(q) ||
        ev.card_uid.toLowerCase().includes(q) ||
        ev.event_type.toLowerCase().includes(q)
      );
    });
  }, [logDateFrom, logDateTo, logSearch, scanEvents]);

  const totalLogPages = Math.max(1, Math.ceil(filteredLogs.length / PAGE_SIZE));
  const paginatedLogs = useMemo(() => {
    const start = (logPage - 1) * PAGE_SIZE;
    return filteredLogs.slice(start, start + PAGE_SIZE);
  }, [filteredLogs, logPage]);

  // Settings pin validation & wiring plan
  const settingsPinValidation = useMemo(() => {
    if (!detail?.boardSpec || !detail?.template) return null;
    return validateProjectPinAssignments(
      detail.boardSpec,
      detail.template,
      editPinConfig,
      detail.project.display_type
    );
  }, [detail?.boardSpec, detail?.project.display_type, detail?.template, editPinConfig]);

  const settingsWiringPlan = useMemo(() => {
    if (!detail?.boardSpec || !detail?.template) return null;
    return buildProjectBoardWiringPlan(
      detail.boardSpec,
      detail.template,
      editPinConfig,
      detail.project.display_type
    );
  }, [detail?.boardSpec, detail?.project.display_type, detail?.template, editPinConfig]);

  // User CRUD handlers
  function openAddUser() {
    setEditingUser(null);
    setUserFullName("");
    setUserCode("");
    setUserDepartment("");
    setUserEmail("");
    setUserDialogOpen(true);
  }

  function openEditUser(emp: AttendlyEmployeeRow) {
    setEditingUser(emp);
    setUserFullName(emp.full_name);
    setUserCode(emp.employee_code);
    setUserDepartment(emp.department ?? "");
    setUserEmail(emp.email ?? "");
    setUserDialogOpen(true);
  }

  async function handleSaveUser() {
    if (!userFullName.trim()) {
      toast.error("Full name is required.");
      return;
    }
    setSavingUser(true);
    try {
      if (editingUser) {
        await apiFetch(
          `/api/projects/${projectId}/attendly/employees/${editingUser.id}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              fullName: userFullName.trim(),
              employeeCode: userCode.trim() || undefined,
              department: userDepartment.trim() || undefined,
              email: userEmail.trim() || undefined,
            }),
          }
        );
        toast.success("User updated.");
      } else {
        await apiFetch(`/api/projects/${projectId}/attendly/employees`, {
          method: "POST",
          body: JSON.stringify({
            fullName: userFullName.trim(),
            employeeCode: userCode.trim() || undefined,
            department: userDepartment.trim() || undefined,
            email: userEmail.trim() || undefined,
          }),
        });
        toast.success("User added.");
      }
      setUserDialogOpen(false);
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save user.");
    } finally {
      setSavingUser(false);
    }
  }

  async function handleDeleteUser() {
    if (!deleteUserTarget) return;
    try {
      await apiFetch(
        `/api/projects/${projectId}/attendly/employees/${deleteUserTarget.id}`,
        { method: "DELETE" }
      );
      toast.success(`Removed ${deleteUserTarget.full_name}.`);
      setDeleteUserTarget(null);
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete user.");
    }
  }

  // RFID card registration — one process: live enrollment only.

  /** Opens the single live-enrollment dialog, optionally pre-picking a user. */
  function openEnrollmentDialog(preset?: AttendlyEmployeeRow | null) {
    setEnrollment(INITIAL_ENROLLMENT_STATE);
    setAssociationEmployeeId(preset?.id ?? "");
    setCardLabel(preset ? `${preset.full_name} Card` : "");
    setEnrollmentDialogOpen(true);
  }

  function closeEnrollmentDialog() {
    if (isPollingPhase(enrollment.phase)) {
      void handleCancelEnrollment();
    }
    setEnrollment(INITIAL_ENROLLMENT_STATE);
    setEnrollmentDialogOpen(false);
    setAssociationEmployeeId("");
    setCardLabel("");
  }

  /**
   * Starts a live enrollment session and remembers its id.
   *
   * The session id is the whole point: without it the dashboard has nothing to
   * poll, which is exactly how the modal used to get stuck on "Waiting for card
   * tap..." after the card had already been saved. No user is pre-bound: the
   * board only reports the tapped UID, and the operator associates it with a
   * user after the server answers "Card Detected".
   */
  async function handleStartLiveEnrollment() {
    setEnrollment({
      ...INITIAL_ENROLLMENT_STATE,
      phase: "starting",
      message: "Opening the reader's enrollment window…",
    });
    try {
      const res = await apiFetch<{
        enrollment: { id: string; status: string; expires_at: string };
        remainingSeconds?: number;
      }>(`/api/projects/${projectId}/attendly/enrollments`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const sessionId = res?.enrollment?.id ?? null;
      if (!sessionId) {
        setEnrollment({
          ...INITIAL_ENROLLMENT_STATE,
          phase: "error",
          message:
            "The reader did not return an enrollment session. The board may not be reachable.",
          canRetry: true,
        });
        return;
      }
      setEnrollment({
        phase: "waiting",
        sessionId,
        detectedCardUid: null,
        savedCard: null,
        message: "Tap the new RFID card on the reader.",
        remainingSeconds: res.remainingSeconds ?? 90,
        canRetry: false,
        needsNewSession: false,
      });
    } catch (err) {
      setEnrollment({
        ...INITIAL_ENROLLMENT_STATE,
        phase: "error",
        message:
          err instanceof Error ? err.message : "Could not start live enrollment.",
        canRetry: true,
      });
    }
  }

  /**
   * "Save Card": associates the detected UID with the chosen user. Success is
   * taken only from the server's committed session + card rows — the same rule
   * the state machine enforces for every other transition.
   */
  async function handleSaveAssociation() {
    const sessionId = enrollment.sessionId;
    if (!sessionId || !associationEmployeeId || savingAssociation) return;
    setSavingAssociation(true);
    try {
      const res = await apiFetch<{
        enrollment: EnrollmentPollPayload["enrollment"];
        card: EnrollmentPollPayload["card"];
      }>(`/api/projects/${projectId}/attendly/enrollments/${sessionId}/save`, {
        method: "POST",
        body: JSON.stringify({
          employeeId: associationEmployeeId,
          ...(cardLabel.trim() ? { cardLabel: cardLabel.trim() } : {}),
        }),
      });
      setEnrollment((prev) =>
        reduceEnrollment(prev, {
          enrollment: res.enrollment,
          card: res.card,
          remainingSeconds: 0,
          terminal: true,
        })
      );
      toast.success("Card saved and assigned.");
      void loadWorkspace();
    } catch (err) {
      // Stay in the detected phase: the operator can retry the save or cancel.
      toast.error(err instanceof Error ? err.message : "Could not save the card.");
    } finally {
      setSavingAssociation(false);
    }
  }

  /**
   * Polls the live session until it reaches a terminal state.
   *
   * Polling stops on a terminal phase and resumes if the session id changes, so
   * a restored tab picks the session back up where it left off instead of
   * forgetting it. The interval lengthens when the tab is hidden.
   */
  useEffect(() => {
    const sessionId = enrollment.sessionId;
    if (!sessionId || isTerminalPhase(enrollment.phase)) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      try {
        const payload = await apiFetch<EnrollmentPollPayload>(
          `/api/projects/${projectId}/attendly/enrollments/${sessionId}`
        );
        if (cancelled) return;
        setEnrollment((prev) => {
          const next = reduceEnrollment(prev, payload, { documentHidden: hidden });
          if (next.phase !== prev.phase) {
            if (next.phase === "success") {
              toast.success(next.message);
            } else if (
              next.phase === "conflict" ||
              next.phase === "rejected" ||
              next.phase === "error"
            ) {
              toast.error(next.message);
            }
          }
          return next;
        });
      } catch (err) {
        if (cancelled) return;
        setEnrollment((prev) =>
          reduceEnrollment(prev, null, {
            pollError:
              err instanceof Error
                ? `Connection problem while waiting: ${err.message}`
                : "Connection problem while waiting.",
            documentHidden: hidden,
          })
        );
      }
      if (cancelled) return;
      /* The effect re-runs whenever the phase changes, so the cadence below is
       * computed from the phase this tick started in. A hidden tab polls four
       * times slower; a terminal phase would have torn the effect down already. */
      const interval = pollIntervalMs(
        enrollment.phase,
        typeof document !== "undefined" && document.visibilityState === "hidden"
      );
      timer = setTimeout(tick, interval > 0 ? interval : 900);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [enrollment.sessionId, enrollment.phase, projectId]);

  /**
   * Reloads the workspace the moment a session succeeds, so the user list and
   * card list update *under* the modal. The modal is not closed and re-opened;
   * the operator sees the new card appear without losing the confirmation.
   */
  useEffect(() => {
    if (enrollment.phase === "success") {
      void loadWorkspace();
    }
    // `loadWorkspace` is a useCallback keyed on projectId, so it is stable and
    // belongs in the dependency list rather than being suppressed.
  }, [enrollment.phase, loadWorkspace]);

  /** Operator cancels: tell the Worker so the reader closes its window too. */
  async function handleCancelEnrollment() {
    const sessionId = enrollment.sessionId;
    if (sessionId) {
      try {
        await apiFetch(
          `/api/projects/${projectId}/attendly/enrollments/${sessionId}/cancel`,
          { method: "POST" }
        );
      } catch {
        // A failed cancel is not worth blocking the UI: the session expires on
        // its own, and the modal has already stopped polling.
      }
    }
    setEnrollment({
      ...INITIAL_ENROLLMENT_STATE,
      phase: "cancelled",
      message: "Enrollment cancelled. Nothing was saved.",
      needsNewSession: true,
    });
  }

  /**
   * Activates or deactivates a card by its stable database id.
   *
   * Two defects met here: the dashboard sent `status: "inactive"`, which the
   * Worker's schema rejected with "Invalid RFID card update.", and it updated
   * the list optimistically. Now the request carries the card id in both the
   * path and the body (so a mix-up between `card.id` and `card.card_uid` is
   * caught server-side) and the UI only changes after the saved row comes back.
   */
  async function handleSetCardStatus(cardId: string, next: "active" | "deactivated") {
    if (!cardId) {
      toast.error("This card has no database id, so it cannot be updated.");
      return;
    }
    try {
      const res = await apiFetch<{
        card: { id: string; status: string; card_uid: string };
        message: string;
      }>(`/api/projects/${projectId}/attendly/cards/${cardId}`, {
        method: "PATCH",
        body: JSON.stringify({ cardId, status: next }),
      });
      if (!res?.card || res.card.status !== next) {
        toast.error(
          "The reader did not confirm the card status change. Refresh and check the list."
        );
        await loadWorkspace();
        return;
      }
      toast.success(
        res.message ?? (next === "active" ? "RFID card reactivated." : "RFID card deactivated.")
      );
      await loadWorkspace();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : next === "active"
            ? "Could not reactivate card."
            : "Could not deactivate card."
      );
    }
  }

  function handleDeactivateCard(cardId: string) {
    return handleSetCardStatus(cardId, "deactivated");
  }

  function handleActivateCard(cardId: string) {
    return handleSetCardStatus(cardId, "active");
  }

  // Settings handlers
  function handleSettingsPinChange(fieldKey: ProjectPinFieldKey, pin: number | null) {
    setEditPinConfig((prev) =>
      normalizeProjectPinConfig({ ...prev, [fieldKey]: pin }, detail?.template)
    );
  }

  async function handleSavePins() {
    if (!settingsPinValidation?.valid) {
      toast.error("Resolve pin validation errors before saving.");
      return;
    }
    setSavingPins(true);
    try {
      const canonicalPins = normalizeProjectPinConfig(editPinConfig, detail?.template);
      await apiFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        body: JSON.stringify({ pinConfig: canonicalPins }),
      });
      toast.success("Wiring and pin configuration saved.");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save pin configuration.");
    } finally {
      setSavingPins(false);
    }
  }

  async function handleRenameProject() {
    if (!renameValue.trim()) return;
    setRenaming(true);
    try {
      await apiFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        body: JSON.stringify({ name: renameValue.trim() }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Project renamed.");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not rename project.");
    } finally {
      setRenaming(false);
    }
  }

  async function handleResetAttendanceLog() {
    if (resetLogConfirm !== "RESET") return;
    setResettingLog(true);
    try {
      await apiFetch(`/api/projects/${projectId}/attendly/records/reset`, {
        method: "POST",
        body: JSON.stringify({ confirm: "RESET" }),
      });
      toast.success(
        "Attendance logs cleared. All registered users and RFID cards were preserved."
      );
      setResetLogOpen(false);
      setResetLogConfirm("");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not reset attendance log.");
    } finally {
      setResettingLog(false);
    }
  }

  async function handleDeleteProject() {
    setDeletingProject(true);
    try {
      await apiFetch(`/api/projects/${projectId}`, { method: "DELETE" });
      invalidateApiCache("/api/projects");
      toast.success("Project deleted.");
      onNavigate("/projects");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete project.");
    } finally {
      setDeletingProject(false);
    }
  }

  if (loading || !detail) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-card py-16 text-xs text-muted-foreground">
        <RiLoader4Line className="size-4 animate-spin" />
        Loading Attendly workspace...
      </div>
    );
  }

  const boardOnline = detail.board?.status === "online";
  // Board & Hardware health is derived from pairing + MQTT + heartbeat freshness,
  // never from `status` alone (see deriveAttendlyBoardHealth).
  const boardHealth = deriveAttendlyBoardHealth(detail.board);

  const NAV_ITEMS: Array<{ key: WorkspaceSection; label: string; icon: ReactNode }> = [
    { key: "overview", label: "Overview", icon: <RiRfidLine className="size-4" /> },
    { key: "users", label: "Users", icon: <RiUser3Line className="size-4" /> },
    { key: "attendance-log", label: "Attendance Log", icon: <RiFileList3Line className="size-4" /> },
    { key: "explorer", label: "Attendance Explorer", icon: <RiBarChartLine className="size-4" /> },
    { key: "settings", label: "Settings", icon: <RiSettings3Line className="size-4" /> },
  ];

  return (
    <div className="space-y-6 pb-12" data-testid="attendly-workspace-page">
      {/* Dedicated Attendly Project Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-card px-5 py-4">
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => onNavigate("/projects")}>
            <RiArrowLeftLine className="mr-1.5 size-4" />
            Projects
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold text-foreground">{detail.project.name}</h1>
              <Badge variant={boardOnline ? "success" : "outline"} size="sm">
                <span
                  className={cn(
                    "mr-1.5 inline-block size-1.5 rounded-full",
                    boardOnline ? "bg-emerald-500" : "bg-muted-foreground"
                  )}
                />
                {boardOnline ? "Board Online" : "Board Offline"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Attendly — RFID Attendance Management System ·{" "}
              {detail.board?.board_model ?? "No board assigned"}
            </p>
          </div>
        </div>

        {/* Dedicated 4-Section Project Navigation */}
        <nav
          aria-label="Attendly workspace navigation"
          className="flex flex-wrap items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
        >
          {NAV_ITEMS.map((item) => {
            const active = section === item.key;
            return (
              <button
                key={item.key}
                type="button"
                data-testid={`workspace-nav-${item.key}`}
                onClick={() => setSection(item.key)}
                className={cn(
                  "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {item.icon}
                {item.label}
              </button>
            );
          })}
        </nav>
      </div>

      {/* SECTION 1: OVERVIEW */}
      {section === "overview" && overview && (
        <div className="space-y-6" data-testid="attendly-section-overview">
          {/* KPI Summary Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-border bg-card p-5">
              <div className="text-xs text-muted-foreground">Total Registered Users</div>
              <div className="mt-1 font-mono text-2xl font-semibold text-foreground">
                {overview.kpis.totalActiveEmployees}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.kpis.activeCardsCount} active RFID cards
              </div>
            </div>
            <div className="rounded-2xl border border-border bg-card p-5">
              <div className="text-xs text-muted-foreground">Present Today</div>
              <div className="mt-1 font-mono text-2xl font-semibold text-emerald-600 dark:text-emerald-400">
                {overview.kpis.presentCount}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {overview.kpis.lateCount} late · {overview.kpis.checkedOutCount} checked out
              </div>
            </div>
            <div className="rounded-2xl border border-border bg-card p-5">
              <div className="text-xs text-muted-foreground">Absent Today</div>
              <div className="mt-1 font-mono text-2xl font-semibold text-amber-600 dark:text-amber-400">
                {overview.kpis.absentCount}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Date: {overview.localDate}
              </div>
            </div>
            <div className="rounded-2xl border border-border bg-card p-5">
              <div className="text-xs text-muted-foreground">Board Connection</div>
              <div className="mt-1 flex items-center gap-2 text-base font-semibold text-foreground">
                <RiWifiLine
                  className={cn(
                    "size-4",
                    boardOnline ? "text-emerald-500" : "text-muted-foreground"
                  )}
                />
                {boardOnline ? "Online" : "Offline"}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {detail.board?.firmware_version
                  ? `HomecoreOS-Access v${detail.board.firmware_version}`
                  : "HomecoreOS-Access"}
              </div>
            </div>
          </div>

          {/* Recent RFID Scans */}
          <div className="rounded-2xl border border-border bg-card p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Recent RFID Scans</h2>
                <p className="text-xs text-muted-foreground">
                  Live attendance activity verified by the HomecoreOS backend.
                </p>
              </div>
              <Button variant="outline" size="sm" onClick={() => setSection("attendance-log")}>
                View Full Log
              </Button>
            </div>

            {overview.recentScans.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                No RFID scans recorded yet.
              </div>
            ) : (
              <div className="divide-y divide-border/70 rounded-xl border border-border">
                {overview.recentScans.slice(0, 8).map((ev) => (
                  <div
                    key={ev.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                  >
                    <div>
                      <span className="font-medium text-foreground">
                        {ev.employeeName ?? "Unregistered Card"}
                      </span>{" "}
                      <span className="font-mono text-[11px] text-muted-foreground">
                        ({maskCardUid(ev.card_uid, false)})
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          ev.event_type === "check_in"
                            ? "success"
                            : ev.event_type === "check_out"
                              ? "info"
                              : "warning"
                        }
                        size="sm"
                      >
                        {ev.event_type.replace("_", " ")}
                      </Badge>
                      <span className="text-[11px] text-muted-foreground">
                        {formatServerTimestamp(ev.server_received_at)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 2: USERS & RFID CARDS */}
      {section === "users" && (
        <div className="space-y-4" data-testid="attendly-section-users">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Input
              className="max-w-sm"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder="Search users by name, ID, department, or card..."
            />
            {canManage && (
              <Button size="sm" onClick={openAddUser} data-testid="add-user-btn">
                <RiAddLine className="mr-1.5 size-4" />
                Add User
              </Button>
            )}
          </div>

          <div className="divide-y divide-border/70 rounded-2xl border border-border bg-card">
            {filteredEmployees.length === 0 ? (
              <div className="py-12 text-center text-xs text-muted-foreground">
                No users registered yet. Click &ldquo;Add User&rdquo; to register your first
                employee or member.
              </div>
            ) : (
              filteredEmployees.map((emp) => (
                <div
                  key={emp.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {emp.full_name}
                      </span>
                      <Badge variant="outline" size="sm" className="font-mono">
                        {emp.employee_code}
                      </Badge>
                      {emp.department && (
                        <span className="text-muted-foreground">· {emp.department}</span>
                      )}
                    </div>
                    <div className="text-muted-foreground">
                      {emp.activeCard ? (
                        <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                          <RiRfidLine className="size-3.5" />
                          RFID Card: <span className="font-mono">{emp.activeCard.card_uid}</span>
                        </span>
                      ) : (
                        <span>No RFID card assigned</span>
                      )}
                    </div>
                  </div>

                  {canManage && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid={`enroll-card-${emp.id}`}
                        onClick={() => openEnrollmentDialog(emp)}
                      >
                        <RiRfidLine className="mr-1 size-3.5" />
                        Enroll Card
                      </Button>
                      {emp.activeCard ? (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`deactivate-card-${emp.id}`}
                          onClick={() => void handleDeactivateCard(emp.activeCard!.id)}
                        >
                          Deactivate Card
                        </Button>
                      ) : emp.card && emp.card.status !== "active" ? (
                        /* Reactivation must be reachable from the same row, or a
                         * card deactivated by mistake can only be fixed by
                         * registering a new one. */
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`activate-card-${emp.id}`}
                          onClick={() => void handleActivateCard(emp.card!.id)}
                        >
                          Reactivate Card
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={() => openEditUser(emp)}>
                        <RiEditLine className="size-4" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setDeleteUserTarget(emp)}
                      >
                        <RiDeleteBinLine className="size-4" />
                      </Button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SECTION 3: ATTENDANCE LOG */}
      {section === "attendance-log" && (
        <div className="space-y-4" data-testid="attendly-section-attendance-log">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-56"
                value={logSearch}
                onChange={(e) => {
                  setLogSearch(e.target.value);
                  setLogPage(1);
                }}
                placeholder="Search user, ID, or card..."
              />
              <Input
                type="date"
                className="w-40"
                value={logDateFrom}
                onChange={(e) => {
                  setLogDateFrom(e.target.value);
                  setLogPage(1);
                }}
                aria-label="Filter from date"
              />
              <Input
                type="date"
                className="w-40"
                value={logDateTo}
                onChange={(e) => {
                  setLogDateTo(e.target.value);
                  setLogPage(1);
                }}
                aria-label="Filter to date"
              />
            </div>

            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRevealUids((prev) => !prev)}
              >
                {revealUids ? (
                  <>
                    <RiEyeOffLine className="mr-1.5 size-3.5" />
                    Mask Card IDs
                  </>
                ) : (
                  <>
                    <RiEyeLine className="mr-1.5 size-3.5" />
                    Reveal Card IDs
                  </>
                )}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void loadWorkspace()}>
                <RiRefreshLine className="size-3.5" />
              </Button>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Employee ID</th>
                  <th className="px-4 py-3">RFID Card</th>
                  <th className="px-4 py-3">Server Timestamp</th>
                  <th className="px-4 py-3">Result</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {paginatedLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      No attendance records match the current filters.
                    </td>
                  </tr>
                ) : (
                  paginatedLogs.map((ev) => (
                    <tr key={ev.id} className="hover:bg-muted/20">
                      <td className="px-4 py-3 font-medium text-foreground">
                        {ev.employeeName ?? "Unknown"}
                      </td>
                      <td className="px-4 py-3 font-mono text-muted-foreground">
                        {ev.employeeCode ?? "—"}
                      </td>
                      <td className="px-4 py-3 font-mono text-muted-foreground">
                        {maskCardUid(ev.card_uid, revealUids)}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatServerTimestamp(ev.server_received_at)}
                      </td>
                      <td className="px-4 py-3 capitalize text-foreground">
                        {ev.event_type.replace("_", " ")}
                      </td>
                      <td className="px-4 py-3">
                        <Badge
                          variant={ev.accepted ? "success" : "warning"}
                          size="sm"
                        >
                          {ev.accepted ? "Recorded" : "Denied"}
                        </Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              Showing {paginatedLogs.length} of {filteredLogs.length} records
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={logPage <= 1}
                onClick={() => setLogPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <span>
                Page {logPage} of {totalLogPages}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={logPage >= totalLogPages}
                onClick={() => setLogPage((p) => Math.min(totalLogPages, p + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* SECTION: ATTENDANCE EXPLORER — search any employee + date range.
          All search/pagination/date filtering is server-side; this section
          only ever holds one page of rows. */}
      {section === "explorer" && detail && (
        <div className="space-y-6" data-testid="attendly-section-explorer">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold">Attendance Explorer</h2>
              <p className="text-sm text-muted-foreground">
                Search any employee by name, ID or RFID card, then filter their
                attendance by date range — or browse every employee without a
                selection.
              </p>
            </div>
          </div>
          <AttendlyAttendanceExplorer projectId={projectId} detail={detail} />
        </div>
      )}

      {/* SECTION 4: SETTINGS */}
      {section === "settings" && (
        <div className="space-y-6" data-testid="attendly-section-settings">
          {/* 4.1 Board & Hardware: identity, derived health (never `status`
              alone), and the guided setup / repair / recovery flows. */}
          <section
            className="space-y-3 rounded-2xl border border-border bg-card p-5"
            data-testid="attendly-board-hardware"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Board &amp; Hardware</h2>
                <p className="text-xs text-muted-foreground">
                  Assigned ESP32 terminal and its live health. Repairs preserve this project&apos;s
                  users, RFID cards and attendance history; replacing a broken board does too.
                </p>
              </div>
              {canManage && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSetupModalView("setup");
                      setSetupModalOpen(true);
                    }}
                  >
                    <RiRfidLine className="mr-1.5 size-4" />
                    Setup Reader
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSetupModalView("recover");
                      setSetupModalOpen(true);
                    }}
                  >
                    <RiWifiLine className="mr-1.5 size-4" />
                    Repair Connection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSetupModalView("diagnostics");
                      setSetupModalOpen(true);
                    }}
                  >
                    <RiShieldCheckLine className="mr-1.5 size-4" />
                    Recovery &amp; Diagnostics
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setReplaceBoardOpen(true)}>
                    <RiCpuLine className="mr-1.5 size-4" />
                    Replace Board
                  </Button>
                </div>
              )}
            </div>

            {/* Health: pairing + MQTT + fresh heartbeat. Never credentials, never
                invented values — missing signals render as "Not Reported". */}
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 bg-muted/30 p-4">
              <Badge variant={BOARD_HEALTH_BADGE[boardHealth.level].variant} size="sm">
                <span
                  className={cn(
                    "mr-1.5 inline-block size-1.5 rounded-full",
                    BOARD_HEALTH_BADGE[boardHealth.level].dot
                  )}
                />
                {boardHealth.label}
              </Badge>
              <span className="text-xs text-muted-foreground" data-testid="attendly-board-health-detail">
                {boardHealth.detail}
              </span>
            </div>

            <div className="grid gap-3 rounded-xl border border-border/70 bg-muted/30 p-4 text-xs sm:grid-cols-3">
              <div>
                <div className="text-muted-foreground">Assigned Board</div>
                <div className="font-semibold text-foreground">
                  {detail.board?.board_model ?? "No board assigned"}
                </div>
                <div className="text-muted-foreground">{detail.board?.name ?? "—"}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Chip / IP</div>
                <div className="font-mono text-foreground">
                  {detail.board?.chip_variant ?? "Not reported"} ·{" "}
                  {detail.board?.local_ip ?? "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Pairing</div>
                <div className="font-semibold text-foreground">
                  {detail.board?.pairing_status ?? "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Wi-Fi</div>
                <div className="font-semibold text-foreground">
                  {detail.board
                    ? detail.board.wifi_connected
                      ? "Connected"
                      : "Disconnected"
                    : "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">MQTT</div>
                <div className="font-semibold text-foreground">
                  {detail.board
                    ? detail.board.mqtt_connected
                      ? "Connected"
                      : "Disconnected"
                    : "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Last Heartbeat</div>
                <div className="font-mono text-foreground">
                  {detail.board?.last_heartbeat_at
                    ? formatServerTimestamp(detail.board.last_heartbeat_at)
                    : "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Firmware</div>
                <div className="font-mono font-semibold text-foreground">
                  {detail.board?.firmware_version ?? "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Reported Family</div>
                <div className="font-mono text-foreground">
                  {detail.board?.reported_firmware_family ?? "Not reported"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Board ID</div>
                <div className="font-mono text-foreground">{detail.board?.id ?? "—"}</div>
              </div>
            </div>
          </section>

          {/* 4.1b Attendance policy: every attendance rule lives here. */}
          <AttendlyPolicyEditor projectId={projectId} canManage={canManage} />

          {/* 4.2 RFID & Users: registered cards + the single live-enrollment
              workflow (detect → associate → save). */}
          <section
            className="space-y-3 rounded-2xl border border-border bg-card p-5"
            data-testid="attendly-rfid-users"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">RFID &amp; Users</h2>
                <p className="text-xs text-muted-foreground">
                  Registered cards and live enrollment: start a session, tap the card on the
                  reader, confirm the detected UID and assign it to a user. Cards already
                  registered are never re-registered from here.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setSection("users")}>
                  <RiUser3Line className="mr-1.5 size-4" />
                  Manage Users
                </Button>
                {canManage && (
                  <Button
                    size="sm"
                    disabled={!boardOnline}
                    onClick={() => openEnrollmentDialog()}
                    data-testid="attendly-start-enrollment"
                  >
                    <RiRfidLine className="mr-1.5 size-4" />
                    Start Live Card Enrollment
                  </Button>
                )}
              </div>
            </div>
            {canManage && !boardOnline && (
              <p className="text-[11px] text-muted-foreground">
                The reader must be online for live card enrollment.
              </p>
            )}

            <div className="overflow-x-auto rounded-xl border border-border">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5">Card UID</th>
                    <th className="px-4 py-2.5">Label</th>
                    <th className="px-4 py-2.5">Assigned To</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Last Scanned</th>
                    {canManage && <th className="px-4 py-2.5 text-right">Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {cards.length === 0 ? (
                    <tr>
                      <td
                        colSpan={canManage ? 6 : 5}
                        className="px-4 py-8 text-center text-muted-foreground"
                      >
                        No RFID cards registered yet. Use{" "}
                        <span className="font-medium text-foreground">
                          Start Live Card Enrollment
                        </span>{" "}
                        to register the first one.
                      </td>
                    </tr>
                  ) : (
                    cards.map((card) => (
                      <tr key={card.id} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 font-mono font-semibold text-foreground">
                          {card.card_uid}
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">
                          {card.card_label ?? "—"}
                        </td>
                        <td className="px-4 py-2.5 text-foreground">
                          {card.employee ? (
                            <span>
                              {card.employee.full_name}{" "}
                              <span className="font-mono text-[11px] text-muted-foreground">
                                ({card.employee.employee_code})
                              </span>
                            </span>
                          ) : (
                            <span className="text-muted-foreground">Unassigned</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge
                            variant={
                              card.status === "active"
                                ? "success"
                                : card.status === "lost"
                                  ? "destructive"
                                  : "outline"
                            }
                            size="sm"
                          >
                            {card.status}
                          </Badge>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">
                          {card.last_scanned_at ? formatServerTimestamp(card.last_scanned_at) : "Never"}
                        </td>
                        {canManage && (
                          <td className="px-4 py-2.5 text-right">
                            {card.status === "active" ? (
                              <Button
                                size="sm"
                                variant="outline"
                                data-testid={`deactivate-card-${card.id}`}
                                onClick={() => void handleDeactivateCard(card.id)}
                              >
                                Deactivate
                              </Button>
                            ) : (
                              <Button
                                size="sm"
                                variant="outline"
                                data-testid={`activate-card-${card.id}`}
                                onClick={() => void handleActivateCard(card.id)}
                              >
                                Reactivate
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* 4.3 Wiring and Pins — the schematic is collapsed by default so
              Settings stays compact; "View Wiring Diagram" expands it inline. */}
          {detail.boardSpec && (
            <section
              className="space-y-4 rounded-2xl border border-border bg-card p-5"
              data-testid="attendly-wiring-pins"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Wiring &amp; Pins</h2>
                  <p className="text-xs text-muted-foreground">
                    Edit GPIO assignments using the HomecoreOS pin-management modal. The full
                    schematic stays collapsed until you ask for it.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="attendly-wiring-toggle"
                    aria-expanded={wiringDiagramOpen}
                    onClick={() => setWiringDiagramOpen((open) => !open)}
                  >
                    {wiringDiagramOpen ? (
                      <>
                        <RiEyeOffLine className="mr-1.5 size-4" />
                        Hide Wiring Diagram
                      </>
                    ) : (
                      <>
                        <RiEyeLine className="mr-1.5 size-4" />
                        View Wiring Diagram
                      </>
                    )}
                  </Button>
                  {canManage && (
                    <Button
                      size="sm"
                      disabled={savingPins || !settingsPinValidation?.valid}
                      onClick={() => void handleSavePins()}
                    >
                      <RiCheckLine className="mr-1.5 size-4" />
                      {savingPins ? "Saving..." : "Save Wiring Changes"}
                    </Button>
                  )}
                </div>
              </div>

              {wiringDiagramOpen && settingsWiringPlan && (
                <ProjectBoardWiringDiagram
                  boardSpec={detail.boardSpec}
                  wiringPlan={settingsWiringPlan}
                />
              )}

              {settingsPinValidation && !settingsPinValidation.valid && (
                <StatusAlert tone="danger" title="Invalid pin configuration">
                  <ul className="list-disc pl-4 text-xs">
                    {settingsPinValidation.errors.map((e, i) => (
                      <li key={i}>{e.message}</li>
                    ))}
                  </ul>
                </StatusAlert>
              )}

              <div className="divide-y divide-border/70 rounded-xl border border-border">
                {ATTENDLY_PIN_FIELDS.filter(
                  (f) => !f.optional || detail.project.display_type !== "none"
                ).map((field) => {
                  const assigned = editPinConfig[field.key];
                  return (
                    <div
                      key={field.key}
                      className="flex items-center justify-between px-4 py-2.5 text-xs"
                    >
                      <span className="font-medium text-foreground">{field.label}</span>
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" size="sm" className="font-mono">
                          {assigned !== null && assigned !== undefined ? `GPIO ${assigned}` : "—"}
                        </Badge>
                        {canManage && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setEditingPinField(field)}
                          >
                            Change Pin
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 4.4 Firmware & Updates: OTA management for this project's reader */}
          <section
            className="space-y-3 rounded-2xl border border-border bg-card p-5"
            data-testid="attendly-firmware-updates"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <RiHardDrive2Line className="size-4 text-teal-600 dark:text-teal-400" />
                <h2 className="text-sm font-semibold text-foreground">Firmware &amp; Updates</h2>
              </div>
              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSetupModalView("flash");
                    setSetupModalOpen(true);
                  }}
                >
                  <RiUsbLine className="mr-1.5 size-4" />
                  Install / Reinstall via USB
                </Button>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              Current version:{" "}
              <span className="font-mono font-semibold text-foreground" data-testid="attendly-current-firmware">
                HomecoreOS-Access{" "}
                {runningFirmwareVersion ??
                  detail.project.installed_firmware_version ??
                  "Unknown"}
              </span>{" "}
              · Newest release:{" "}
              <span className="font-mono text-foreground" data-testid="attendly-target-firmware">
                {newestAccessReleaseVersion
                  ? `v${newestAccessReleaseVersion}`
                  : "—"}
              </span>
            </p>

            {/* Live OTA pipeline for this reader. Restored from history on
                refresh, patched in realtime while it runs, and held on
                "rebooting" until the reader reconnects on the target version. */}
            {displayBoardOta && (
              <div data-testid="attendly-ota-progress">
                <OtaProgressPipeline
                  update={displayBoardOta}
                  controllerName={detail.board?.name ?? detail.project.name}
                  onCancel={
                    canManage &&
                    (displayBoardOta.status === "pending" ||
                      displayBoardOta.status === "sending")
                      ? () => void handleCancelOta(displayBoardOta.id)
                      : undefined
                  }
                  onRetry={
                    canManage &&
                    (displayBoardOta.status === "failed" ||
                      displayBoardOta.status === "rolled_back" ||
                      displayBoardOta.status === "cancelled")
                      ? () => handleRetryOta(displayBoardOta)
                      : undefined
                  }
                />
              </div>
            )}

            {/* Loading / error / empty are three distinct states: an API failure
                must never look like "no updates published". */}
            {releasesState === "loading" ? (
              <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-muted/30 p-4 text-xs text-muted-foreground">
                <RiLoader4Line className="size-4 animate-spin" />
                Checking for HomecoreOS-Access releases...
              </div>
            ) : releasesState === "error" ? (
              <StatusAlert tone="danger" title="Could not load firmware releases">
                The firmware service did not respond. USB installation still works — try again in
                a moment.
              </StatusAlert>
            ) : accessReleases.length === 0 ? (
              <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-xs text-muted-foreground">
                No HomecoreOS-Access releases are published yet. Use{" "}
                <span className="font-medium text-foreground">Install / Reinstall via USB</span>{" "}
                with a local image instead.
              </div>
            ) : (
              <div className="divide-y divide-border/70 rounded-xl border border-border">
                {accessReleases.slice(0, 5).map((rel) => {
                  const current =
                    detail.board?.firmware_version ??
                    detail.project.installed_firmware_version ??
                    null;
                  const isCurrent = current != null && rel.version === current;
                  const newer =
                    current == null ||
                    compareFirmwareVersions(rel.version, current) > 0;
                  return (
                    <div
                      key={rel.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-foreground">
                            v{rel.version}
                          </span>
                          <Badge variant="outline" size="sm">
                            {rel.channel}
                          </Badge>
                          {isCurrent && (
                            <Badge variant="success" size="sm">
                              Installed
                            </Badge>
                          )}
                        </div>
                        <div className="truncate text-muted-foreground">{rel.name}</div>
                      </div>
                      {canManage && newer && !isCurrent && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            otaBusyReleaseId === rel.id ||
                            Boolean(activeBoardOta) ||
                            !boardOnline
                          }
                          onClick={() => setOtaConfirmRelease(rel)}
                          data-testid={`attendly-ota-update-${rel.version}`}
                        >
                          {activeBoardOta
                            ? "Update in progress..."
                            : otaBusyReleaseId === rel.id
                              ? "Starting..."
                              : "Update Over Air"}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {canManage && !boardOnline && accessReleases.length > 0 && (
              <p className="text-[11px] text-muted-foreground">
                The reader must be online to receive an over-the-air update.
              </p>
            )}
          </section>

          {/* 4.5 Diagnostics: device health and recent problems, all from
              data the workspace already fetched — no extra page or request. */}
          <section
            className="space-y-3 rounded-2xl border border-border bg-card p-5"
            data-testid="attendly-diagnostics"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <RiAlertLine className="size-4 text-teal-600 dark:text-teal-400" />
                <h2 className="text-sm font-semibold text-foreground">Diagnostics</h2>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void loadWorkspace()}>
                  <RiRefreshLine className="mr-1.5 size-3.5" />
                  Refresh
                </Button>
                {canManage && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSetupModalView("diagnostics");
                      setSetupModalOpen(true);
                    }}
                  >
                    <RiShieldCheckLine className="mr-1.5 size-4" />
                    Open Recovery Console
                  </Button>
                )}
              </div>
            </div>

            <div className="grid gap-3 text-xs sm:grid-cols-3">
              <div className="rounded-xl border border-border/70 bg-muted/30 p-3.5">
                <div className="text-muted-foreground">Hardware Test</div>
                <div className="mt-0.5 font-semibold text-foreground">
                  {detail.project.hardware_test_status === "passed"
                    ? "Passed"
                    : detail.project.hardware_test_status === "failed"
                      ? "Failed"
                      : detail.project.hardware_test_status === "pending"
                        ? "Pending"
                        : "Not run"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {detail.project.hardware_tested_at
                    ? `Last run ${formatServerTimestamp(detail.project.hardware_tested_at)}`
                    : "RC522, buzzer and display self-test"}
                </div>
              </div>
              <div className="rounded-xl border border-border/70 bg-muted/30 p-3.5">
                <div className="text-muted-foreground">Reader Health</div>
                <div className="mt-0.5 font-semibold text-foreground">{boardHealth.label}</div>
                <div className="text-[11px] text-muted-foreground">{boardHealth.detail}</div>
              </div>
              <div className="rounded-xl border border-border/70 bg-muted/30 p-3.5">
                <div className="text-muted-foreground">Reported Firmware</div>
                <div className="mt-0.5 font-mono font-semibold text-foreground">
                  {detail.board?.firmware_version ?? "Not reported"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {detail.board?.reported_firmware_family ?? "Family not reported"}
                </div>
              </div>
            </div>

            <div className="space-y-2 rounded-xl border border-border/70 bg-muted/30 p-3.5">
              <div className="text-xs font-medium text-foreground">
                Recent Warnings &amp; Errors
              </div>
              {detail.events.filter((e) => e.severity !== "info").length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  No warnings or errors recorded for this project.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {detail.events
                    .filter((e) => e.severity !== "info")
                    .slice(0, 8)
                    .map((ev) => (
                      <li
                        key={ev.id}
                        className="flex flex-wrap items-start justify-between gap-2 text-[11px]"
                      >
                        <span className="flex items-center gap-1.5">
                          <Badge
                            variant={ev.severity === "error" ? "destructive" : "warning"}
                            size="sm"
                          >
                            {ev.severity}
                          </Badge>
                          <span className="text-foreground">{ev.summary}</span>
                        </span>
                        <span className="shrink-0 text-muted-foreground">
                          {formatServerTimestamp(ev.created_at)}
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </section>

          {/* 4.6 Attendance Data */}
          <section className="space-y-3 rounded-2xl border border-amber-500/30 bg-card p-5">
            <div className="flex items-center gap-2">
              <RiAlertLine className="size-4 text-amber-500" />
              <h2 className="text-sm font-semibold text-foreground">Attendance Data</h2>
            </div>
            <p className="text-xs text-muted-foreground">
              Resetting the attendance log permanently deletes historical scan events and daily
              attendance records for this project.{" "}
              <strong className="text-foreground">
                Registered users and RFID card assignments are NOT deleted.
              </strong>
            </p>
            {canManage && (
              <Button
                size="sm"
                variant="outline"
                className="border-amber-500/50 text-amber-700 hover:bg-amber-500/10 dark:text-amber-400"
                onClick={() => setResetLogOpen(true)}
                data-testid="reset-attendance-log-btn"
              >
                Reset Attendance Log
              </Button>
            )}
          </section>

          {/* 4.7 Project Management */}
          <section className="space-y-4 rounded-2xl border border-destructive/30 bg-card p-5">
            <h2 className="text-sm font-semibold text-foreground">Project Management</h2>

            <div className="flex flex-wrap items-end gap-2 max-w-md">
              <div className="flex-1 space-y-1">
                <label className="text-xs font-medium text-foreground">Project Name</label>
                <Input
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                />
              </div>
              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={renaming || !renameValue.trim()}
                  onClick={() => void handleRenameProject()}
                >
                  {renaming ? "Saving..." : "Rename"}
                </Button>
              )}
            </div>

            <div className="border-t border-border/70 pt-4 space-y-2">
              <p className="text-xs text-muted-foreground">
                Deleting this project permanently removes the project instance, registered users,
                RFID card assignments, and attendance logs. This is separate from board reset or
                firmware operations and will not erase your ESP32 board.
              </p>
              {canManage && (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => setDeleteProjectOpen(true)}
                >
                  <RiDeleteBinLine className="mr-1.5 size-4" />
                  Delete Project
                </Button>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Add / Edit User Dialog */}
      <Dialog open={userDialogOpen} onOpenChange={setUserDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editingUser ? "Edit User" : "Add User"}</DialogTitle>
            <DialogDescription>
              Manage user details for Attendly attendance tracking.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-xs font-medium">Full Name</label>
              <Input
                value={userFullName}
                onChange={(e) => setUserFullName(e.target.value)}
                placeholder="Jane Doe"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Employee / User ID</label>
              <Input
                value={userCode}
                onChange={(e) => setUserCode(e.target.value)}
                placeholder="EMP-001 (auto-generated if blank)"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Department</label>
              <Input
                value={userDepartment}
                onChange={(e) => setUserDepartment(e.target.value)}
                placeholder="Engineering"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Email</label>
              <Input
                type="email"
                value={userEmail}
                onChange={(e) => setUserEmail(e.target.value)}
                placeholder="jane@example.com"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUserDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={savingUser || !userFullName.trim()} onClick={() => void handleSaveUser()}>
              {savingUser ? "Saving..." : editingUser ? "Save Changes" : "Add User"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Live Card Enrollment Dialog — the single RFID registration workflow:
          start a server session → the board buzzes on tap → "Card Detected"
          with the UID → associate a user → Save or Cancel. */}
      <Dialog
        open={enrollmentDialogOpen}
        onOpenChange={(open) => {
          // Closing the modal must also cancel a live session, or the reader
          // keeps its enrollment window open and the next tap becomes a
          // surprise enrollment the operator never asked for.
          if (!open) closeEnrollmentDialog();
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Live Card Enrollment</DialogTitle>
            <DialogDescription>
              Start a session, tap the card on the reader, confirm the detected UID and assign
              it to a user. Cards that are already registered are refused automatically.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {(enrollment.phase === "starting" || isPollingPhase(enrollment.phase)) && (
              <div
                className="space-y-3 rounded-xl border border-border/70 bg-muted/30 p-3.5"
                data-testid="attendly-enrollment-status"
                data-phase={enrollment.phase}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-foreground">
                    {phasePresentation(enrollment.phase).label}
                  </div>
                  {enrollment.remainingSeconds > 0 ? (
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {enrollment.remainingSeconds}s left
                    </span>
                  ) : null}
                </div>
                <p className="text-[11px] text-muted-foreground">{enrollment.message}</p>

                {enrollment.detectedCardUid ? (
                  <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                    <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                      Detected card
                    </div>
                    <div
                      className="font-mono text-sm text-foreground"
                      data-testid="attendly-detected-uid"
                    >
                      {enrollment.detectedCardUid}
                    </div>
                  </div>
                ) : null}

                <ol className="space-y-2">
                  {(
                    [
                      {
                        key: "start",
                        label: "Enrollment started on the reader",
                        done: ["waiting", "detected", "validating", "saving"].includes(
                          enrollment.phase
                        ),
                      },
                      {
                        key: "tap",
                        label: "Tap the card — the server answers Card Detected",
                        done: ["detected", "validating", "saving"].includes(enrollment.phase),
                      },
                      {
                        key: "save",
                        label: "Confirm the user and Save Card",
                        done: ["saving"].includes(enrollment.phase),
                      },
                    ] as const
                  ).map((step) => (
                    <li key={step.key} className="flex items-center gap-2 text-[11px]">
                      <RiCheckboxCircleLine
                        className={`size-3.5 ${step.done ? "text-success" : "text-muted-foreground"}`}
                      />
                      <span
                        className={
                          step.done
                            ? "text-success"
                            : step.key === "tap" && enrollment.phase === "waiting"
                              ? "text-foreground"
                              : "text-muted-foreground"
                        }
                      >
                        {step.label}
                      </span>
                    </li>
                  ))}
                </ol>

                {enrollment.phase === "detected" ? (
                  <div
                    className="space-y-2 rounded-xl border border-border/60 bg-background/60 p-3"
                    data-testid="attendly-enrollment-associate"
                  >
                    <label
                      htmlFor="enroll-associate-user"
                      className="text-xs font-medium text-foreground"
                    >
                      Assign this card to
                    </label>
                    <select
                      id="enroll-associate-user"
                      data-testid="attendly-associate-select"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-xs ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      value={associationEmployeeId}
                      onChange={(e) => setAssociationEmployeeId(e.target.value)}
                    >
                      <option value="">Choose a user…</option>
                      {employees
                        .filter((emp) => emp.status === "active")
                        .map((emp) => (
                          <option key={emp.id} value={emp.id}>
                            {emp.full_name} ({emp.employee_code})
                          </option>
                        ))}
                    </select>
                    <Input
                      value={cardLabel}
                      onChange={(e) => setCardLabel(e.target.value)}
                      placeholder="Card label (optional)"
                      maxLength={64}
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void handleCancelEnrollment()}
                        data-testid="attendly-cancel-enrollment"
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        disabled={!associationEmployeeId || savingAssociation}
                        onClick={() => void handleSaveAssociation()}
                        data-testid="attendly-save-card"
                      >
                        {savingAssociation ? "Saving..." : "Save Card"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full"
                    onClick={() => void handleCancelEnrollment()}
                    data-testid="attendly-cancel-enrollment"
                  >
                    Cancel Enrollment
                  </Button>
                )}
              </div>
            )}

            {enrollment.phase === "success" && (
              <div
                className="space-y-2 rounded-xl border border-success/40 bg-success/5 p-4"
                data-testid="attendly-enrollment-success"
              >
                <div className="flex items-center gap-2">
                  <RiCheckboxCircleLine className="size-4 text-success" />
                  <span className="text-sm font-medium text-foreground">
                    Card saved and assigned
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Card {enrollment.savedCard?.cardUid ?? ""} is assigned to{" "}
                  {employees.find((emp) => emp.id === associationEmployeeId)?.full_name ??
                    "the selected user"}
                  . The reader will enroll future taps normally.
                </p>
                <Button size="sm" className="w-full" onClick={closeEnrollmentDialog}>
                  Done
                </Button>
              </div>
            )}

            {enrollment.phase !== "idle" &&
              enrollment.phase !== "success" &&
              !isPollingPhase(enrollment.phase) &&
              enrollment.phase !== "starting" && (
                <div className="space-y-2 rounded-xl border border-border/70 bg-muted/30 p-3.5">
                  <div className="text-xs font-medium text-foreground">
                    {phasePresentation(enrollment.phase).label}
                  </div>
                  <p className="text-[11px] text-muted-foreground">{enrollment.message}</p>
                  {enrollment.needsNewSession ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full"
                      onClick={() => {
                        setEnrollment(INITIAL_ENROLLMENT_STATE);
                        void handleStartLiveEnrollment();
                      }}
                    >
                      Start a New Enrollment
                    </Button>
                  ) : enrollment.canRetry ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full"
                      onClick={() => {
                        setEnrollment(INITIAL_ENROLLMENT_STATE);
                        void handleStartLiveEnrollment();
                      }}
                    >
                      Try Again
                    </Button>
                  ) : null}
                </div>
              )}

            {enrollment.phase === "idle" && (
              <div className="space-y-2 rounded-xl border border-border/70 bg-muted/30 p-3.5">
                <Button
                  size="sm"
                  className="w-full"
                  disabled={!boardOnline}
                  onClick={() => void handleStartLiveEnrollment()}
                  data-testid="attendly-start-live-enrollment"
                >
                  <RiRfidLine className="mr-1.5 size-4" />
                  Start Live Card Enrollment
                </Button>
                {!boardOnline && (
                  <p className="text-[11px] text-muted-foreground">
                    The reader must be online to start live enrollment.
                  </p>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={closeEnrollmentDialog}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete User Confirmation */}
      <AlertDialog
        open={Boolean(deleteUserTarget)}
        onOpenChange={(open) => !open && setDeleteUserTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteUserTarget?.full_name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the user and deactivates their assigned RFID card.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => void handleDeleteUser()}
            >
              Delete User
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* OTA confirmation: installed vs target version plus the power and
          connectivity warning, shown before any job is created. */}
      <AlertDialog
        open={otaConfirmRelease !== null}
        onOpenChange={(open) => {
          if (!open && !otaConfirmBusy) setOtaConfirmRelease(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Update reader firmware?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  Installed version:{" "}
                  <span className="font-mono font-medium text-foreground">
                    {runningFirmwareVersion ??
                      detail.project.installed_firmware_version ??
                      "Unknown"}
                  </span>
                </p>
                <p>
                  Target version:{" "}
                  <span className="font-mono font-medium text-foreground">
                    v{otaConfirmRelease?.version ?? "—"}
                  </span>
                </p>
                <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-amber-700 dark:text-amber-400">
                  Keep the reader powered on and on Wi-Fi for the whole update.
                  It will restart when the new firmware installs — attendance
                  resumes automatically once it reconnects.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={otaConfirmBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={otaConfirmBusy || !boardOnline}
              onClick={(e) => {
                // Keep the dialog open (and its buttons busy) until the job
                // is actually created, so a double click cannot start two.
                e.preventDefault();
                void handleConfirmStartOta();
              }}
              data-testid="attendly-ota-confirm"
            >
              {otaConfirmBusy ? "Starting update..." : "Start Update"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reset Attendance Log Confirmation */}
      <Dialog open={resetLogOpen} onOpenChange={setResetLogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Reset Attendance Log</DialogTitle>
            <DialogDescription>
              This permanently clears all attendance scan logs and daily records for{" "}
              <strong>{detail.project.name}</strong>. Registered users and RFID cards will NOT be
              deleted. Type <strong>RESET</strong> to confirm.
            </DialogDescription>
          </DialogHeader>
          <Input
            value={resetLogConfirm}
            onChange={(e) => setResetLogConfirm(e.target.value)}
            placeholder="Type RESET to confirm"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetLogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={resettingLog || resetLogConfirm !== "RESET"}
              onClick={() => void handleResetAttendanceLog()}
            >
              {resettingLog ? "Resetting..." : "Confirm Reset"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Project Confirmation */}
      <AlertDialog open={deleteProjectOpen} onOpenChange={setDeleteProjectOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{detail.project.name}" permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes the project, all registered users, RFID cards, and attendance records.
              Your ESP32 board hardware is not erased.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deletingProject}
              onClick={() => void handleDeleteProject()}
            >
              {deletingProject ? "Deleting..." : "Delete Project"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reused HomecoreOS Pin-Management Modal */}
      {detail.boardSpec && (
        <ProjectPinEditorModal
          open={Boolean(editingPinField)}
          onClose={() => setEditingPinField(null)}
          boardSpec={detail.boardSpec}
          field={editingPinField}
          pinConfig={editPinConfig}
          displayType={detail.project.display_type}
          onSavePin={handleSettingsPinChange}
        />
      )}

      {/* Reused Replace Board Dialog */}
      <ReplaceBoardDialog
        open={replaceBoardOpen}
        onOpenChange={setReplaceBoardOpen}
        projectId={projectId}
        projectName={detail.project.name}
        template={detail.template}
        currentBoardModel={detail.board?.board_model ?? null}
        displayType={detail.project.display_type}
        canManage={canManage}
        onReplaced={() => void loadWorkspace()}
      />

      {/* Reused HomecoreOS USB Flash / Recovery Modal */}
      <ControllerSetupModal
        open={setupModalOpen}
        onClose={() => {
          setSetupModalOpen(false);
          void loadWorkspace();
        }}
        initialView={setupModalView}
        controllers={controllers}
        homes={homes}
        catalogBoards={catalogBoards}
        canManage={canManage}
        firmwareFamily="homecoreos-access"
        initialBoardSlug={detail.boardSpec?.slug}
        lockBoardSelection
        projectId={projectId}
        boardInstanceId={detail.project.board_instance_id ?? undefined}
        presentation="attendly"
        boardState={{
          pairingStatus: detail.board?.pairing_status ?? null,
          wifiConnected: detail.board?.wifi_connected ?? null,
          mqttConnected: detail.board?.mqtt_connected ?? null,
          firmwareVersion: detail.board?.firmware_version ?? null,
          lastHeartbeatAt: detail.board?.last_heartbeat_at ?? null,
          boardModel: detail.board?.board_model ?? null,
        }}
        onSuccess={() => void loadWorkspace()}
      />
    </div>
  );
}
