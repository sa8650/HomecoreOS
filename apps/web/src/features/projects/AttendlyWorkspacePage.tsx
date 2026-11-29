import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  RiAddLine,
  RiAlertLine,
  RiArrowLeftLine,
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
  RiToolsLine,
  RiUsbLine,
  RiUser3Line,
  RiWifiLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  normalizeProjectPinConfig,
  validateProjectPinAssignments,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import { ControllerSetupModal } from "@/components/controllers/ControllerSetupModal";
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
import type { BoardProfileItem, ControllerItem, FirmwareReleaseItem, HomeItem } from "@/features/types";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import {
  ATTENDLY_PIN_FIELDS,
  ProjectPinEditorModal,
  type ProjectPinFieldKey,
  type ProjectPinFieldMeta,
} from "./ProjectPinEditorModal";
import { ReplaceBoardDialog } from "./ReplaceBoardDialog";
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

type WorkspaceSection = "overview" | "users" | "attendance-log" | "settings";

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

  // RFID Card modal state
  const [cardTargetUser, setCardTargetUser] = useState<AttendlyEmployeeRow | null>(null);
  const [manualCardUid, setManualCardUid] = useState("");
  const [cardLabel, setCardLabel] = useState("");
  const [enrollingCard, setEnrollingCard] = useState(false);
  const [liveEnrollActive, setLiveEnrollActive] = useState(false);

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
  const [setupModalView, setSetupModalView] = useState<"flash" | "recover">("flash");
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [resetLogOpen, setResetLogOpen] = useState(false);
  const [resetLogConfirm, setResetLogConfirm] = useState("");
  const [resettingLog, setResettingLog] = useState(false);
  const [deleteProjectOpen, setDeleteProjectOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const loadWorkspace = useCallback(async () => {
    try {
      const [det, ov, empRes, cardRes, recRes] = await Promise.all([
        apiFetch<ProjectDetailResponse>(`/api/projects/${projectId}`),
        apiFetch<AttendlyOverviewResponse>(`/api/projects/${projectId}/attendly/overview`),
        apiFetch<{ employees: AttendlyEmployeeRow[] }>(
          `/api/projects/${projectId}/attendly/employees`
        ),
        apiFetch<{ cards: AttendlyCardRow[] }>(`/api/projects/${projectId}/attendly/cards`),
        apiFetch<{ events: AttendlyScanEventRow[] }>(
          `/api/projects/${projectId}/attendly/records`
        ),
      ]);
      setDetail(det);
      setOverview(ov);
      setEmployees(empRes.employees ?? []);
      setCards(cardRes.cards ?? []);
      setScanEvents(recRes.events ?? ov.recentScans ?? []);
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

  // Load firmware/board lists when entering Settings
  useEffect(() => {
    if (section !== "settings") return;
    void Promise.all([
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
    ]).then(([fwRes, ctrlRes, homeRes, catRes]) => {
      setAccessReleases(
        (fwRes.releases ?? []).filter((r) => r.firmware_family === "homecoreos-access")
      );
      setControllers(ctrlRes.controllers ?? []);
      setHomes(homeRes.homes ?? []);
      setCatalogBoards(catRes.boards ?? []);
    });
  }, [section]);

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

  // RFID Card registration & management
  async function handleStartLiveEnrollment(emp: AttendlyEmployeeRow) {
    setLiveEnrollActive(true);
    try {
      await apiFetch(`/api/projects/${projectId}/attendly/enrollments`, {
        method: "POST",
        body: JSON.stringify({
          employeeId: emp.id,
          cardLabel: cardLabel.trim() || `${emp.full_name} Card`,
        }),
      });
      toast.success("Live enrollment started! Tap the RFID card on your Attendly reader.");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start live enrollment.");
    } finally {
      setLiveEnrollActive(false);
    }
  }

  async function handleRegisterManualCard() {
    if (!cardTargetUser || !manualCardUid.trim()) return;
    const normalizedUid = manualCardUid.trim().toUpperCase();
    // Client-side duplicate check (backend also enforces uniqueness)
    const duplicate = cards.find(
      (c) => c.card_uid.toUpperCase() === normalizedUid && c.status === "active"
    );
    if (duplicate) {
      toast.error("This RFID card UID is already assigned to an active user.");
      return;
    }
    setEnrollingCard(true);
    try {
      await apiFetch(`/api/projects/${projectId}/attendly/cards`, {
        method: "POST",
        body: JSON.stringify({
          employeeId: cardTargetUser.id,
          cardUid: normalizedUid,
          cardLabel: cardLabel.trim() || `${cardTargetUser.full_name} Card`,
        }),
      });
      toast.success("RFID card registered.");
      setCardTargetUser(null);
      setManualCardUid("");
      setCardLabel("");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not register RFID card.");
    } finally {
      setEnrollingCard(false);
    }
  }

  async function handleDeactivateCard(cardId: string) {
    try {
      await apiFetch(`/api/projects/${projectId}/attendly/cards/${cardId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "inactive" }),
      });
      toast.success("RFID card deactivated.");
      await loadWorkspace();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not deactivate card.");
    }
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

  const NAV_ITEMS: Array<{ key: WorkspaceSection; label: string; icon: ReactNode }> = [
    { key: "overview", label: "Overview", icon: <RiRfidLine className="size-4" /> },
    { key: "users", label: "Users", icon: <RiUser3Line className="size-4" /> },
    { key: "attendance-log", label: "Attendance Log", icon: <RiFileList3Line className="size-4" /> },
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
                        onClick={() => {
                          setCardTargetUser(emp);
                          setManualCardUid("");
                          setCardLabel(`${emp.full_name} Card`);
                        }}
                      >
                        <RiRfidLine className="mr-1 size-3.5" />
                        {emp.activeCard ? "Replace Card" : "Register Card"}
                      </Button>
                      {emp.activeCard && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void handleDeactivateCard(emp.activeCard!.id)}
                        >
                          Deactivate Card
                        </Button>
                      )}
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

      {/* SECTION 4: SETTINGS */}
      {section === "settings" && (
        <div className="space-y-6" data-testid="attendly-section-settings">
          {/* 4.1 Board */}
          <section className="space-y-3 rounded-2xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Board</h2>
                <p className="text-xs text-muted-foreground">
                  Assigned ESP32 terminal. Replacing a broken board preserves all users, RFID
                  cards, and attendance history.
                </p>
              </div>
              {canManage && (
                <Button size="sm" variant="outline" onClick={() => setReplaceBoardOpen(true)}>
                  <RiCpuLine className="mr-1.5 size-4" />
                  Replace Board
                </Button>
              )}
            </div>
            <div className="grid gap-3 rounded-xl border border-border/70 bg-muted/30 p-4 text-xs sm:grid-cols-3">
              <div>
                <div className="text-muted-foreground">Assigned Board</div>
                <div className="font-semibold text-foreground">
                  {detail.board?.board_model ?? "Unassigned"}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Connection Status</div>
                <Badge variant={boardOnline ? "success" : "outline"} size="sm">
                  {boardOnline ? "Online" : "Offline"}
                </Badge>
              </div>
              <div>
                <div className="text-muted-foreground">Chip / IP</div>
                <div className="font-mono text-foreground">
                  {detail.board?.chip_variant ?? "—"} · {detail.board?.local_ip ?? "—"}
                </div>
              </div>
            </div>
          </section>

          {/* 4.2 Wiring and Pins */}
          {detail.boardSpec && (
            <section className="space-y-4 rounded-2xl border border-border bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Wiring and Pins</h2>
                  <p className="text-xs text-muted-foreground">
                    Edit GPIO assignments using the HomecoreOS pin-management modal.
                  </p>
                </div>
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

              {settingsWiringPlan && (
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

          {/* 4.3 Firmware & 4.4 Recovery and Repair */}
          <div className="grid gap-4 md:grid-cols-2">
            <section className="space-y-3 rounded-2xl border border-border bg-card p-5">
              <div className="flex items-center gap-2">
                <RiHardDrive2Line className="size-4 text-teal-600 dark:text-teal-400" />
                <h2 className="text-sm font-semibold text-foreground">Firmware</h2>
              </div>
              <p className="text-xs text-muted-foreground">
                Current version:{" "}
                <span className="font-mono font-semibold text-foreground">
                  HomecoreOS-Access{" "}
                  {detail.board?.firmware_version ??
                    detail.project.installed_firmware_version ??
                    "Unknown"}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                {accessReleases.length > 0
                  ? `${accessReleases.length} compatible HomecoreOS-Access release(s) available.`
                  : "Use the HomecoreOS USB flasher to update HomecoreOS-Access."}
              </p>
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
                  Update Firmware via USB
                </Button>
              )}
            </section>

            <section className="space-y-3 rounded-2xl border border-border bg-card p-5">
              <div className="flex items-center gap-2">
                <RiToolsLine className="size-4 text-teal-600 dark:text-teal-400" />
                <h2 className="text-sm font-semibold text-foreground">Recovery and Repair</h2>
              </div>
              <p className="text-xs text-muted-foreground">
                Repair Wi-Fi credentials or recover an offline board using the HomecoreOS
                BLE/Wi-Fi/USB recovery system. Your project identity, users, and logs are preserved.
              </p>
              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSetupModalView("recover");
                    setSetupModalOpen(true);
                  }}
                >
                  <RiShieldCheckLine className="mr-1.5 size-4" />
                  Open Recovery &amp; Repair
                </Button>
              )}
            </section>
          </div>

          {/* 4.5 Attendance Data */}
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

          {/* 4.6 Project Management */}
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

      {/* Register / Replace RFID Card Dialog */}
      <Dialog
        open={Boolean(cardTargetUser)}
        onOpenChange={(open) => !open && setCardTargetUser(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {cardTargetUser?.activeCard ? "Replace RFID Card" : "Register RFID Card"}
            </DialogTitle>
            <DialogDescription>
              Assign an RFID card to {cardTargetUser?.full_name}. Duplicate card assignments are
              blocked automatically.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {cardTargetUser && (
              <div className="rounded-xl border border-border/70 bg-muted/30 p-3.5 space-y-2">
                <div className="text-xs font-medium text-foreground">
                  Option 1: Live Tap on ESP32 Reader
                </div>
                <Button
                  size="sm"
                  className="w-full"
                  disabled={liveEnrollActive || !boardOnline}
                  onClick={() => void handleStartLiveEnrollment(cardTargetUser)}
                >
                  <RiRfidLine className="mr-1.5 size-4" />
                  {liveEnrollActive ? "Waiting for card tap..." : "Start Live Card Enrollment"}
                </Button>
                {!boardOnline && (
                  <p className="text-[11px] text-muted-foreground">
                    Board must be online for live tap enrollment.
                  </p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <div className="text-xs font-medium text-foreground">
                Option 2: Enter RFID Card UID Manually
              </div>
              <Input
                value={manualCardUid}
                onChange={(e) => setManualCardUid(e.target.value)}
                placeholder="e.g. A1B2C3D4"
              />
              <Input
                value={cardLabel}
                onChange={(e) => setCardLabel(e.target.value)}
                placeholder="Card label (optional)"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCardTargetUser(null)}>
              Cancel
            </Button>
            <Button
              disabled={enrollingCard || !manualCardUid.trim()}
              onClick={() => void handleRegisterManualCard()}
            >
              {enrollingCard ? "Registering..." : "Save RFID Card"}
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
        onSuccess={() => void loadWorkspace()}
      />
    </div>
  );
}
