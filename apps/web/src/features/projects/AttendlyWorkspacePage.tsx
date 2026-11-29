import { useCallback, useEffect, useMemo, useState } from "react";
import {
  RiAddLine,
  RiArrowLeftLine,
  RiBuilding2Line,
  RiCalendarCheckLine,
  RiCpuLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiEditLine,
  RiFileListLine,
  RiHardDrive2Line,
  RiHistoryLine,
  RiLoader4Line,
  RiPlayCircleLine,
  RiPrinterLine,
  RiRefreshLine,
  RiRfidLine,
  RiSettings3Line,
  RiShieldCheckLine,
  RiSwapBoxLine,
  RiTimeLine,
  RiToolsLine,
  RiUserAddLine,
  RiUserLine,
} from "@remixicon/react";
import {
  buildProjectBoardWiringPlan,
  type AttendlyCardStatus,
  type AttendlyCardTech,
  type AttendlyDailyStatus,
  type AttendlyDisplayType,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { toast } from "sonner";
import { apiFetch, invalidateApiCache } from "@/lib/api";
import { useLiveSync } from "@/lib/realtime/RealtimeProvider";
import {
  BoardLogDialog,
  type BoardLogDialogBoard,
} from "@/components/boards/BoardLogDialog";
import { StatusAlert } from "@/components/shared/AppUi";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { FirmwareReleaseItem } from "@/features/types";
import { cn } from "cn";
import { ProjectBoardWiringDiagram } from "./ProjectBoardWiringDiagram";
import { ReplaceBoardDialog } from "./ReplaceBoardDialog";
import type {
  AttendlyAttendanceRecordRow,
  AttendlyCardRow,
  AttendlyEmployeeRow,
  AttendlyEnrollmentSession,
  AttendlyOverviewResponse,
  AttendlyScanEventRow,
  ProjectDetailResponse,
} from "./types";

export type AttendlyTabKey =
  | "overview"
  | "employees"
  | "cards"
  | "records"
  | "schedules"
  | "reports"
  | "hardware"
  | "settings";

const WORKSPACE_TABS: Array<{
  key: AttendlyTabKey;
  label: string;
  icon: typeof RiRfidLine;
}> = [
  { key: "overview", label: "Overview", icon: RiRfidLine },
  { key: "employees", label: "Employees", icon: RiUserLine },
  { key: "cards", label: "RFID Cards", icon: RiShieldCheckLine },
  { key: "records", label: "Attendance Records", icon: RiCalendarCheckLine },
  { key: "schedules", label: "Schedules & Policy", icon: RiTimeLine },
  { key: "reports", label: "Reports & Export", icon: RiFileListLine },
  { key: "hardware", label: "Board & Hardware", icon: RiCpuLine },
  { key: "settings", label: "Project Settings", icon: RiSettings3Line },
];

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function formatMinutesAsHours(mins: number): string {
  if (!mins || mins <= 0) return "0h 0m";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${m}m`;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function statusBadgeVariant(
  status: AttendlyDailyStatus
): "success" | "warning" | "info" | "outline" {
  if (status === "present") return "success";
  if (status === "late") return "warning";
  if (status === "checked_out") return "info";
  return "outline";
}

function scanBadgeVariant(
  eventType: string
): "success" | "warning" | "info" | "destructive" | "outline" {
  if (eventType === "check_in" || eventType === "enrolled") return "success";
  if (eventType === "late_check_in" || eventType === "duplicate_debounced") {
    return "warning";
  }
  if (eventType === "check_out") return "info";
  if (eventType.startsWith("rejected_")) {
    return "destructive";
  }
  return "outline";
}

export interface AttendlyWorkspacePageProps {
  projectId: string;
  canManage: boolean;
  onNavigate: (path: string) => void;
}

export function AttendlyWorkspacePage({
  projectId,
  canManage,
  onNavigate,
}: AttendlyWorkspacePageProps) {
  const [activeTab, setActiveTab] = useState<AttendlyTabKey>("overview");
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [overview, setOverview] = useState<AttendlyOverviewResponse | null>(null);
  const [employees, setEmployees] = useState<AttendlyEmployeeRow[]>([]);
  const [cards, setCards] = useState<AttendlyCardRow[]>([]);
  const [records, setRecords] = useState<AttendlyAttendanceRecordRow[]>([]);
  const [rawScans, setRawScans] = useState<AttendlyScanEventRow[]>([]);
  const [accessReleases, setAccessReleases] = useState<FirmwareReleaseItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters for Attendance Records & Reports
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const monthStartIso = useMemo(
    () => `${new Date().toISOString().slice(0, 7)}-01`,
    []
  );
  const [dateFrom, setDateFrom] = useState(todayIso);
  const [dateTo, setDateTo] = useState(todayIso);
  const [filterStatus, setFilterStatus] = useState<string>("");
  const [filterEmployeeId, setFilterEmployeeId] = useState<string>("");
  const [filterDepartment, setFilterDepartment] = useState<string>("");
  const [showRawScans, setShowRawScans] = useState(false);

  // Employee CRUD Dialog state
  const [employeeModalOpen, setEmployeeModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] =
    useState<AttendlyEmployeeRow | null>(null);
  const [empCode, setEmpCode] = useState("");
  const [empName, setEmpName] = useState("");
  const [empDept, setEmpDept] = useState("");
  const [empRole, setEmpRole] = useState("");
  const [empEmail, setEmpEmail] = useState("");
  const [empPhone, setEmpPhone] = useState("");
  const [empStatus, setEmpStatus] = useState<"active" | "inactive">("active");
  const [empSearch, setEmpSearch] = useState("");
  const [savingEmployee, setSavingEmployee] = useState(false);

  // Manual Card Registration Dialog state
  const [manualCardOpen, setManualCardOpen] = useState(false);
  const [manualCardUid, setManualCardUid] = useState("");
  const [manualCardLabel, setManualCardLabel] = useState("");
  const [manualCardEmpId, setManualCardEmpId] = useState("");
  const [manualCardTech, setManualCardTech] =
    useState<AttendlyCardTech>("mifare_classic_uid");
  const [savingCard, setSavingCard] = useState(false);

  // Live ESP32 RFID Tap Enrollment Modal state
  const [enrollModalOpen, setEnrollModalOpen] = useState(false);
  const [enrollEmployeeId, setEnrollEmployeeId] = useState("");
  const [activeEnrollment, setActiveEnrollment] =
    useState<AttendlyEnrollmentSession | null>(null);
  const [startingEnrollment, setStartingEnrollment] = useState(false);

  // Manual Attendance Adjustment Modal state
  const [adjustRecord, setAdjustRecord] =
    useState<AttendlyAttendanceRecordRow | null>(null);
  const [adjustStatus, setAdjustStatus] =
    useState<AttendlyDailyStatus>("present");
  const [adjustCheckIn, setAdjustCheckIn] = useState("");
  const [adjustCheckOut, setAdjustCheckOut] = useState("");
  const [adjustReason, setAdjustReason] = useState("");
  const [savingAdjustment, setSavingAdjustment] = useState(false);

  // Schedules & Policy state
  const [workStartTime, setWorkStartTime] = useState("09:00");
  const [workEndTime, setWorkEndTime] = useState("18:00");
  const [attendanceMode, setAttendanceMode] = useState<
    "check_in_out" | "check_in_only"
  >("check_in_out");
  const [lateGraceMinutes, setLateGraceMinutes] = useState(15);
  const [earlyDepartureGraceMinutes, setEarlyDepartureGraceMinutes] =
    useState(15);
  const [minCheckoutIntervalMinutes, setMinCheckoutIntervalMinutes] =
    useState(5);
  const [scanDebounceSeconds, setScanDebounceSeconds] = useState(4);
  const [workingDays, setWorkingDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [holidays, setHolidays] = useState<
    Array<{
      id: string;
      holidayDate: string;
      name: string;
      isRecurringAnnual: boolean;
    }>
  >([]);
  const [newHolidayDate, setNewHolidayDate] = useState("");
  const [newHolidayName, setNewHolidayName] = useState("");
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Board & Hardware tab state
  const [hwDisplayType, setHwDisplayType] = useState<AttendlyDisplayType>("none");
  const [hwPins, setHwPins] = useState<ProjectPinConfig>({});
  const [savingHwPins, setSavingHwPins] = useState(false);
  const [logDialogOpen, setLogDialogOpen] = useState(false);
  const [replaceDialogOpen, setReplaceDialogOpen] = useState(false);
  const [otaBusy, setOtaBusy] = useState(false);

  // Project Settings tab state
  const [settingsName, setSettingsName] = useState("");
  const [settingsLocation, setSettingsLocation] = useState("");
  const [settingsTimezone, setSettingsTimezone] = useState("UTC");
  const [savingSettings, setSavingSettings] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const loadWorkspaceCore = useCallback(async () => {
    try {
      const [detRes, ovRes, empRes, cardRes] = await Promise.all([
        apiFetch<ProjectDetailResponse>(`/api/projects/${projectId}`),
        apiFetch<AttendlyOverviewResponse>(
          `/api/projects/${projectId}/attendly/overview`
        ),
        apiFetch<{ employees: AttendlyEmployeeRow[] }>(
          `/api/projects/${projectId}/attendly/employees`
        ),
        apiFetch<{ cards: AttendlyCardRow[] }>(
          `/api/projects/${projectId}/attendly/cards`
        ),
      ]);
      setDetail(detRes);
      setOverview(ovRes);
      setEmployees(empRes.employees);
      setCards(cardRes.cards);

      const s = detRes.project.settings;
      setWorkStartTime(s.workStartTime || "09:00");
      setWorkEndTime(s.workEndTime || "18:00");
      setAttendanceMode(s.attendanceMode || "check_in_out");
      setLateGraceMinutes(s.lateGraceMinutes ?? 15);
      setEarlyDepartureGraceMinutes(s.earlyDepartureGraceMinutes ?? 15);
      setMinCheckoutIntervalMinutes(s.minCheckoutIntervalMinutes ?? 5);
      setScanDebounceSeconds(s.scanDebounceSeconds ?? 4);
      setWorkingDays(
        Array.isArray(s.workingDays) ? s.workingDays : [1, 2, 3, 4, 5]
      );
      setHolidays(Array.isArray(s.holidays) ? s.holidays : []);

      setHwDisplayType(detRes.project.display_type || "none");
      setHwPins(detRes.project.pin_config || {});

      setSettingsName(detRes.project.name);
      setSettingsLocation(s.locationLabel ?? "");
      setSettingsTimezone(detRes.project.timezone || "UTC");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to load Attendly workspace."
      );
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const loadAttendanceRecords = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (dateFrom) params.set("from", dateFrom);
      if (dateTo) params.set("to", dateTo);
      if (filterStatus) params.set("status", filterStatus);
      if (filterEmployeeId) params.set("employeeId", filterEmployeeId);
      if (filterDepartment) params.set("department", filterDepartment);

      // The records endpoint returns daily rows together with the raw scan
      // ledger (scanEvents) and the manual-adjustment audit trail. Reuse it
      // instead of a separate scans endpoint.
      const recRes = await apiFetch<{
        records: AttendlyAttendanceRecordRow[];
        scanEvents: AttendlyScanEventRow[];
      }>(`/api/projects/${projectId}/attendly/records?${params.toString()}`);
      setRecords(recRes.records);
      setRawScans(recRes.scanEvents ?? []);
    } catch {
      // non-fatal during background refresh
    }
  }, [
    dateFrom,
    dateTo,
    filterDepartment,
    filterEmployeeId,
    filterStatus,
    projectId,
  ]);

  useEffect(() => {
    void loadWorkspaceCore();
  }, [loadWorkspaceCore]);

  useEffect(() => {
    void loadAttendanceRecords();
  }, [loadAttendanceRecords]);

  useEffect(() => {
    if (activeTab !== "hardware") return;
    apiFetch<{ releases: FirmwareReleaseItem[] }>(
      "/api/firmware/releases?firmwareFamily=homecoreos-access"
    )
      .then((res) => setAccessReleases(res.releases ?? []))
      .catch(() => setAccessReleases([]));
  }, [activeTab]);

  // Real-time live sync via EMQX WebSocket
  useLiveSync(
    async () => {
      await Promise.all([loadWorkspaceCore(), loadAttendanceRecords()]);
    },
    { kinds: ["project", "board", "log"], minIntervalMs: 1_000 }
  );

  // Poll active RFID enrollment session while awaiting card tap
  useEffect(() => {
    if (!enrollModalOpen || !activeEnrollment) return;
    if (activeEnrollment.status !== "awaiting_scan") return;

    const timer = window.setInterval(async () => {
      try {
        const res = await apiFetch<{ enrollment: AttendlyEnrollmentSession }>(
          `/api/projects/${projectId}/attendly/enrollments/${activeEnrollment.id}`
        );
        setActiveEnrollment(res.enrollment);
        if (res.enrollment.status === "completed") {
          toast.success(
            `Enrolled RFID card ${res.enrollment.scanned_card_uid}!`
          );
          await loadWorkspaceCore();
        } else if (res.enrollment.status === "conflict") {
          toast.error(
            res.enrollment.error_message ||
              "This RFID card is already assigned to another employee."
          );
        }
      } catch {
        // retry on next tick
      }
    }, 1800);

    return () => window.clearInterval(timer);
  }, [activeEnrollment, enrollModalOpen, loadWorkspaceCore, projectId]);

  const departments = useMemo(() => {
    const set = new Set<string>();
    for (const e of employees) {
      if (e.department?.trim()) set.add(e.department.trim());
    }
    return Array.from(set).sort();
  }, [employees]);

  const filteredEmployees = useMemo(() => {
    const q = empSearch.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter(
      (e) =>
        e.full_name.toLowerCase().includes(q) ||
        e.employee_code.toLowerCase().includes(q) ||
        (e.department ?? "").toLowerCase().includes(q) ||
        (e.activeCard?.card_uid ?? "").toLowerCase().includes(q)
    );
  }, [empSearch, employees]);

  // Aggregated per-employee report table for Reports tab
  const employeeReportSummary = useMemo(() => {
    const byEmp = new Map<
      string,
      {
        employeeId: string;
        employeeCode: string;
        employeeName: string;
        department: string;
        presentDays: number;
        lateDays: number;
        absentDays: number;
        workedMinutes: number;
        lateMinutes: number;
      }
    >();

    for (const r of records) {
      let agg = byEmp.get(r.employee_id);
      if (!agg) {
        agg = {
          employeeId: r.employee_id,
          employeeCode: r.employeeCode,
          employeeName: r.employeeName,
          department: r.department,
          presentDays: 0,
          lateDays: 0,
          absentDays: 0,
          workedMinutes: 0,
          lateMinutes: 0,
        };
        byEmp.set(r.employee_id, agg);
      }
      if (r.status === "absent") {
        agg.absentDays += 1;
      } else {
        agg.presentDays += 1;
        if (r.status === "late" || r.late_minutes > 0) agg.lateDays += 1;
      }
      agg.workedMinutes += r.worked_minutes || 0;
      agg.lateMinutes += r.late_minutes || 0;
    }
    return Array.from(byEmp.values()).sort((a, b) =>
      a.employeeName.localeCompare(b.employeeName)
    );
  }, [records]);

  // Live hardware wiring diagram for Board & Hardware tab
  const hwWiringPlan = useMemo(() => {
    if (!detail?.boardSpec || !detail.template) return detail?.wiringPlan ?? null;
    return buildProjectBoardWiringPlan(
      detail.boardSpec,
      detail.template,
      hwPins,
      hwDisplayType
    );
  }, [detail, hwDisplayType, hwPins]);

  // --- Handlers ---

  function openAddEmployee() {
    setEditingEmployee(null);
    setEmpCode(`EMP-${String(employees.length + 1).padStart(3, "0")}`);
    setEmpName("");
    setEmpDept("");
    setEmpRole("");
    setEmpEmail("");
    setEmpPhone("");
    setEmpStatus("active");
    setEmployeeModalOpen(true);
  }

  function openEditEmployee(emp: AttendlyEmployeeRow) {
    setEditingEmployee(emp);
    setEmpCode(emp.employee_code);
    setEmpName(emp.full_name);
    setEmpDept(emp.department ?? "");
    setEmpRole(emp.designation ?? emp.role_title ?? "");
    setEmpEmail(emp.email ?? "");
    setEmpPhone(emp.phone ?? "");
    setEmpStatus(emp.status);
    setEmployeeModalOpen(true);
  }

  async function handleSaveEmployee() {
    if (!empCode.trim() || !empName.trim()) {
      toast.error("Employee ID and full name are required.");
      return;
    }
    setSavingEmployee(true);
    try {
      // The Worker schema requires strings (not null) for department/roleTitle;
      // omit empty optionals so the server defaults apply.
      const payload: Record<string, unknown> = {
        employeeCode: empCode.trim(),
        fullName: empName.trim(),
        email: empEmail.trim() || null,
        phone: empPhone.trim() || null,
        status: empStatus,
      };
      if (empDept.trim()) payload.department = empDept.trim();
      if (empRole.trim()) payload.roleTitle = empRole.trim();
      if (editingEmployee) {
        await apiFetch(
          `/api/projects/${projectId}/attendly/employees/${editingEmployee.id}`,
          { method: "PATCH", body: JSON.stringify(payload) }
        );
        toast.success(`Updated employee ${empName.trim()}.`);
      } else {
        await apiFetch(`/api/projects/${projectId}/attendly/employees`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast.success(`Added employee ${empName.trim()}.`);
      }
      invalidateApiCache("/api/projects");
      setEmployeeModalOpen(false);
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save employee.");
    } finally {
      setSavingEmployee(false);
    }
  }

  async function handleDeleteEmployee(emp: AttendlyEmployeeRow) {
    try {
      await apiFetch(
        `/api/projects/${projectId}/attendly/employees/${emp.id}`,
        { method: "DELETE" }
      );
      invalidateApiCache("/api/projects");
      toast.success(`Removed ${emp.full_name}.`);
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not remove employee."
      );
    }
  }

  function openLiveEnrollModal(preselectedEmployeeId?: string) {
    const firstActive =
      preselectedEmployeeId ||
      employees.find((e) => e.status === "active")?.id ||
      "";
    setEnrollEmployeeId(firstActive);
    setActiveEnrollment(null);
    setEnrollModalOpen(true);
  }

  async function handleStartLiveEnrollment() {
    if (!enrollEmployeeId) {
      toast.error("Select an employee first.");
      return;
    }
    setStartingEnrollment(true);
    try {
      const res = await apiFetch<{ enrollment: AttendlyEnrollmentSession }>(
        `/api/projects/${projectId}/attendly/enrollments`,
        {
          method: "POST",
          body: JSON.stringify({
            employeeId: enrollEmployeeId,
          }),
        }
      );
      setActiveEnrollment(res.enrollment);
      toast.info("Enrollment mode active — tap the RFID card on your ESP32 reader now!");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not start live enrollment."
      );
    } finally {
      setStartingEnrollment(false);
    }
  }

  async function handleCancelLiveEnrollment() {
    if (activeEnrollment && activeEnrollment.status === "awaiting_scan") {
      try {
        await apiFetch(
          `/api/projects/${projectId}/attendly/enrollments/${activeEnrollment.id}/cancel`,
          { method: "POST" }
        );
      } catch {
        // ignore
      }
    }
    setActiveEnrollment(null);
    setEnrollModalOpen(false);
  }

  async function handleSaveManualCard() {
    if (!manualCardUid.trim()) {
      toast.error("Enter a hexadecimal RFID Card UID (e.g., 04A1B2C3).");
      return;
    }
    setSavingCard(true);
    try {
      const payload: Record<string, unknown> = {
        cardUid: manualCardUid.trim(),
        employeeId: manualCardEmpId || null,
        cardTech: manualCardTech,
      };
      if (manualCardLabel.trim()) {
        payload.cardLabel = manualCardLabel.trim();
      }
      await apiFetch(`/api/projects/${projectId}/attendly/cards/manual`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      invalidateApiCache("/api/projects");
      toast.success("Registered RFID card.");
      setManualCardOpen(false);
      setManualCardUid("");
      setManualCardLabel("");
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not register RFID card."
      );
    } finally {
      setSavingCard(false);
    }
  }

  async function handleUpdateCardStatus(
    card: AttendlyCardRow,
    status: AttendlyCardStatus
  ) {
    try {
      await apiFetch(
        `/api/projects/${projectId}/attendly/cards/${card.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({ status }),
        }
      );
      invalidateApiCache("/api/projects");
      toast.success(`Card ${card.card_uid} marked ${status}.`);
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update card.");
    }
  }

  function openManualAdjustment(row: AttendlyAttendanceRecordRow) {
    setAdjustRecord(row);
    setAdjustStatus(row.status);
    setAdjustCheckIn(
      row.first_check_in_at
        ? new Date(row.first_check_in_at).toISOString().slice(0, 16)
        : `${row.attendance_date}T09:00`
    );
    setAdjustCheckOut(
      row.last_check_out_at
        ? new Date(row.last_check_out_at).toISOString().slice(0, 16)
        : ""
    );
    setAdjustReason("");
  }

  async function handleSaveManualAdjustment() {
    if (!adjustRecord) return;
    if (adjustReason.trim().length < 3) {
      toast.error("Enter a brief audit reason for this manual correction.");
      return;
    }
    setSavingAdjustment(true);
    try {
      await apiFetch(`/api/projects/${projectId}/attendly/records/adjust`, {
        method: "POST",
        body: JSON.stringify({
          employeeId: adjustRecord.employee_id,
          attendanceDate: adjustRecord.attendance_date,
          status: adjustStatus,
          firstCheckInAt: adjustCheckIn
            ? new Date(adjustCheckIn).toISOString()
            : null,
          lastCheckOutAt: adjustCheckOut
            ? new Date(adjustCheckOut).toISOString()
            : null,
          reason: adjustReason.trim(),
        }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Attendance record adjusted and logged to audit trail.");
      setAdjustRecord(null);
      await Promise.all([loadWorkspaceCore(), loadAttendanceRecords()]);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not adjust attendance."
      );
    } finally {
      setSavingAdjustment(false);
    }
  }

  async function handleSavePolicy() {
    setSavingPolicy(true);
    try {
      // Policy lives in the project's settings JSONB; reuse the existing
      // project PATCH endpoint instead of a dedicated policy route.
      await apiFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        body: JSON.stringify({
          settings: {
            workStartTime,
            workEndTime,
            attendanceMode,
            lateGraceMinutes,
            earlyDepartureGraceMinutes,
            minCheckoutIntervalMinutes,
            scanDebounceSeconds,
            workingDays,
            holidays,
          },
        }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Saved Attendly schedule, grace rules, and holiday calendar.");
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save policy.");
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleDownloadCsv() {
    try {
      const params = new URLSearchParams();
      if (dateFrom) params.set("from", dateFrom);
      if (dateTo) params.set("to", dateTo);
      if (filterDepartment) params.set("department", filterDepartment);
      params.set("format", "csv");

      // apiFetch only parses JSON; the CSV export is text/csv, so fetch it
      // directly with credentials and surface Worker JSON errors.
      const response = await fetch(
        `/api/projects/${projectId}/attendly/reports/export?${params.toString()}`,
        { credentials: "include" }
      );
      if (!response.ok) {
        const errBody = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(errBody?.error ?? `CSV export failed (${response.status})`);
      }
      const csvText = await response.text();
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `attendly-${dateFrom}-to-${dateTo}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("Downloaded CSV attendance report.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "CSV export failed.");
    }
  }

  async function handleSaveHardwareConfig() {
    setSavingHwPins(true);
    try {
      await apiFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        body: JSON.stringify({
          displayType: hwDisplayType,
          pinConfig: hwPins,
        }),
      });
      invalidateApiCache("/api/projects");
      toast.success(
        "Updated pin configuration and pushed new snapshot to ESP32 over MQTT."
      );
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update hardware pinout."
      );
    } finally {
      setSavingHwPins(false);
    }
  }

  async function handleTriggerProjectOta(releaseId: string) {
    if (!detail?.project.board_instance_id) return;
    setOtaBusy(true);
    try {
      await apiFetch("/api/firmware/ota/start", {
        method: "POST",
        body: JSON.stringify({
          boardInstanceId: detail.project.board_instance_id,
          releaseId,
        }),
      });
      toast.success("Dispatched HomecoreOS-Access OTA update to ESP32 board.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OTA update failed.");
    } finally {
      setOtaBusy(false);
    }
  }

  async function handleSaveProjectSettings(nextStatus?: "active" | "paused") {
    setSavingSettings(true);
    try {
      await apiFetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: settingsName.trim(),
          timezone: settingsTimezone.trim() || "UTC",
          ...(nextStatus ? { status: nextStatus } : {}),
          settings: {
            locationLabel: settingsLocation.trim(),
          },
        }),
      });
      invalidateApiCache("/api/projects");
      toast.success("Updated project settings.");
      await loadWorkspaceCore();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not save project settings."
      );
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleDeleteProject() {
    setDeletingProject(true);
    try {
      await apiFetch(`/api/projects/${projectId}`, { method: "DELETE" });
      invalidateApiCache("/api/projects", "/api/board-instances");
      toast.success("Project deleted and ESP32 credentials revoked.");
      onNavigate("/projects");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not delete project."
      );
    } finally {
      setDeletingProject(false);
    }
  }

  if (loading || !detail) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-xs text-muted-foreground">
        <RiLoader4Line className="size-4 animate-spin" />
        Loading Attendly workspace...
      </div>
    );
  }

  const { project, template, board, boardSpec } = detail;
  const boardOnline = board?.status === "online";
  const boardForLog: BoardLogDialogBoard | null = board
    ? {
        id: board.id,
        name: board.name,
        status: board.status,
        mqttConnected: board.mqtt_connected,
        wifiConnected: board.wifi_connected,
        lastCommunicationAt: board.last_communication_at,
        lastHeartbeatAt: board.last_heartbeat_at,
      }
    : null;

  return (
    <div className="space-y-6 pb-14" data-testid="attendly-workspace-page">
      {/* Workspace Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-5 shadow-xs">
        <div className="flex items-start gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onNavigate("/projects")}
          >
            <RiArrowLeftLine className="mr-1 size-4" />
            Projects
          </Button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold tracking-tight text-foreground">
                {project.name}
              </h1>
              <Badge
                variant={project.status === "active" ? "success" : "warning"}
                size="sm"
              >
                {project.status === "active" ? "Active" : project.status}
              </Badge>
              <Badge
                variant={boardOnline ? "success" : "outline"}
                size="sm"
              >
                <span
                  className={cn(
                    "mr-1.5 inline-block size-1.5 rounded-full",
                    boardOnline ? "bg-emerald-500" : "bg-muted-foreground"
                  )}
                />
                {boardOnline ? "ESP32 Reader Online" : "ESP32 Reader Offline"}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Attendly RFID Attendance System ·{" "}
              {project.settings?.locationLabel || "Main Entrance"} ·{" "}
              {board?.board_model ?? "Unassigned Board"} · {project.timezone}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <Button size="sm" onClick={() => openLiveEnrollModal()}>
              <RiRfidLine className="mr-1.5 size-4" />
              Tap Card to Enroll
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => onNavigate(`/projects/${project.id}/setup`)}
          >
            <RiToolsLine className="mr-1.5 size-3.5" />
            Setup Guide
          </Button>
        </div>
      </div>

      {/* 8-Tab Navigation Bar */}
      <div
        role="tablist"
        aria-label="Attendly sections"
        className="flex gap-1.5 overflow-x-auto rounded-2xl border border-border bg-card p-2"
      >
        {WORKSPACE_TABS.map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.key;
          return (
            <button
              key={t.key}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => setActiveTab(t.key)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors",
                active
                  ? "bg-foreground text-background shadow-xs"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <Icon className="size-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* =====================================================================
          TAB 1: OVERVIEW
         ===================================================================== */}
      {activeTab === "overview" && overview && (
        <div className="space-y-6">
          {/* KPI Strip */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">
                Present Today
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-emerald-600 dark:text-emerald-400">
                {overview.kpis.presentCount}
              </div>
              <div className="text-[11px] text-muted-foreground">
                of {overview.kpis.totalActiveEmployees} staff
              </div>
            </div>

            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">
                Currently Checked In
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-foreground">
                {overview.kpis.currentlyInCount}
              </div>
              <div className="text-[11px] text-muted-foreground">On premises</div>
            </div>

            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">
                Late Arrivals
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-amber-600 dark:text-amber-400">
                {overview.kpis.lateCount}
              </div>
              <div className="text-[11px] text-muted-foreground">
                After {workStartTime} +{lateGraceMinutes}m
              </div>
            </div>

            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">
                Checked Out
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-sky-600 dark:text-sky-400">
                {overview.kpis.checkedOutCount}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Completed shift
              </div>
            </div>

            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">Absent</div>
              <div className="mt-1 font-mono text-2xl font-bold text-rose-600 dark:text-rose-400">
                {overview.kpis.absentCount}
              </div>
              <div className="text-[11px] text-muted-foreground">
                No scan today
              </div>
            </div>

            <div className="rounded-2xl border border-border bg-card p-4">
              <div className="text-[11px] text-muted-foreground">
                Active RFID Cards
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-foreground">
                {overview.kpis.activeCardsCount}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {overview.kpis.employeesWithoutCardCount} unassigned staff
              </div>
            </div>
          </div>

          <div className="grid gap-6 lg:grid-cols-12">
            {/* Live Scan Stream */}
            <div className="rounded-2xl border border-border bg-card p-5 lg:col-span-5">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">
                    Live ESP32 RFID Scan Stream
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Real-time check-ins, check-outs, and unauthorized card taps.
                  </p>
                </div>
                <Badge variant="outline" size="sm">
                  Live MQTT
                </Badge>
              </div>

              {overview.recentScans.length === 0 ? (
                <div className="mt-6 rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                  No RFID card scans recorded yet. Add an employee, enroll their card, and tap it on your ESP32 reader!
                </div>
              ) : (
                <div className="mt-4 space-y-2.5">
                  {overview.recentScans.slice(0, 10).map((scan) => (
                    <div
                      key={scan.id}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/20 px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-semibold text-foreground">
                            {scan.employeeName || "Unassigned Card"}
                          </span>
                          <Badge
                            variant={scanBadgeVariant(scan.event_type)}
                            size="sm"
                          >
                            {scan.event_type.replace(/_/g, " ")}
                          </Badge>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                          UID: {scan.card_uid}
                          {scan.department ? ` · ${scan.department}` : ""}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {formatShortTime(scan.server_received_at)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Today's Roster Status */}
            <div className="rounded-2xl border border-border bg-card p-5 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">
                    Today&apos;s Roster ({overview.localDate})
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    Live check-in/out status across all active employees.
                  </p>
                </div>
                {canManage && employees.length === 0 && (
                  <Button
                    size="sm"
                    onClick={() => {
                      setActiveTab("employees");
                      openAddEmployee();
                    }}
                  >
                    <RiUserAddLine className="mr-1.5 size-3.5" />
                    Add First Employee
                  </Button>
                )}
              </div>

              {overview.todayRoster.length === 0 ? (
                <div className="mt-6 rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                  Add employees in the <strong>Employees</strong> tab to begin tracking daily attendance.
                </div>
              ) : (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                        <th className="py-2 pr-3">Employee</th>
                        <th className="px-3 py-2">Dept</th>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2">In</th>
                        <th className="px-3 py-2">Out</th>
                        <th className="px-3 py-2">Hours</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {overview.todayRoster.map((r) => (
                        <tr key={r.employeeId}>
                          <td className="py-2.5 pr-3">
                            <div className="font-semibold text-foreground">
                              {r.fullName}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {r.employeeCode}
                              {r.cardUid ? ` · ${r.cardUid}` : " · No Card"}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-muted-foreground">
                            {r.department}
                          </td>
                          <td className="px-3 py-2.5">
                            <Badge
                              variant={statusBadgeVariant(r.status)}
                              size="sm"
                            >
                              {r.status.replace("_", " ")}
                            </Badge>
                          </td>
                          <td className="px-3 py-2.5 font-mono">
                            {formatShortTime(r.firstCheckInAt)}
                          </td>
                          <td className="px-3 py-2.5 font-mono">
                            {formatShortTime(r.lastCheckOutAt)}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-muted-foreground">
                            {formatMinutesAsHours(r.workedMinutes)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 2: EMPLOYEES
         ===================================================================== */}
      {activeTab === "employees" && (
        <div className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Employees ({employees.length})
              </h2>
              <p className="text-xs text-muted-foreground">
                Manage staff profiles, departments, and assigned 13.56 MHz RFID badges.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={empSearch}
                onChange={(e) => setEmpSearch(e.target.value)}
                placeholder="Search name, ID, dept, UID..."
                className="h-9 w-56 text-xs"
              />
              {canManage && (
                <Button size="sm" onClick={openAddEmployee}>
                  <RiUserAddLine className="mr-1.5 size-4" />
                  Add Employee
                </Button>
              )}
            </div>
          </div>

          {filteredEmployees.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
              No employees match your filter. Click <strong>Add Employee</strong> to register staff.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-3.5 py-2.5">ID</th>
                    <th className="px-3.5 py-2.5">Full Name</th>
                    <th className="px-3.5 py-2.5">Department / Role</th>
                    <th className="px-3.5 py-2.5">Assigned RFID Card</th>
                    <th className="px-3.5 py-2.5">Status</th>
                    <th className="px-3.5 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredEmployees.map((emp) => (
                    <tr key={emp.id}>
                      <td className="px-3.5 py-3 font-mono font-semibold text-foreground">
                        {emp.employee_code}
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="font-semibold text-foreground">
                          {emp.full_name}
                        </div>
                        {emp.email && (
                          <div className="text-[11px] text-muted-foreground">
                            {emp.email}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-muted-foreground">
                        <div>{emp.department || "Unassigned"}</div>
                        {(emp.designation || emp.role_title) && (
                          <div className="text-[11px]">
                            {emp.designation ?? emp.role_title}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3">
                        {emp.activeCard ? (
                          <Badge variant="info" size="sm" className="font-mono">
                            {emp.activeCard.card_uid}
                          </Badge>
                        ) : canManage ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => openLiveEnrollModal(emp.id)}
                          >
                            <RiRfidLine className="mr-1 size-3" />
                            Tap Card to Assign
                          </Button>
                        ) : (
                          <span className="text-muted-foreground">Unassigned</span>
                        )}
                      </td>
                      <td className="px-3.5 py-3">
                        <Badge
                          variant={
                            emp.status === "active" ? "success" : "outline"
                          }
                          size="sm"
                        >
                          {emp.status}
                        </Badge>
                      </td>
                      <td className="px-3.5 py-3 text-right">
                        {canManage && (
                          <div className="inline-flex items-center gap-1">
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => openEditEmployee(emp)}
                            >
                              <RiEditLine className="size-3.5" />
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => void handleDeleteEmployee(emp)}
                            >
                              <RiDeleteBinLine className="size-3.5 text-destructive" />
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 3: RFID CARDS
         ===================================================================== */}
      {activeTab === "cards" && (
        <div className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                RFID Cards & Keyfobs ({cards.length})
              </h2>
              <p className="text-xs text-muted-foreground">
                Enroll 13.56 MHz MIFARE / NTAG cards live by tapping them on your ESP32 reader, or register hexadecimal UIDs manually.
              </p>
            </div>

            {canManage && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setManualCardOpen(true)}
                >
                  <RiAddLine className="mr-1 size-4" />
                  Manual Card UID
                </Button>
                <Button size="sm" onClick={() => openLiveEnrollModal()}>
                  <RiRfidLine className="mr-1.5 size-4" />
                  Scan Card on ESP32 Reader
                </Button>
              </div>
            )}
          </div>

          {cards.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
              No RFID cards registered yet. Click <strong>Scan Card on ESP32 Reader</strong> to tap and assign your first badge!
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-3.5 py-2.5">Card UID</th>
                    <th className="px-3.5 py-2.5">Label / Tech</th>
                    <th className="px-3.5 py-2.5">Assigned Employee</th>
                    <th className="px-3.5 py-2.5">Status</th>
                    <th className="px-3.5 py-2.5">Last Scanned</th>
                    <th className="px-3.5 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {cards.map((card) => (
                    <tr key={card.id}>
                      <td className="px-3.5 py-3 font-mono font-bold text-foreground">
                        {card.card_uid}
                      </td>
                      <td className="px-3.5 py-3 text-muted-foreground">
                        <div>{card.card_label || "Standard Badge"}</div>
                        <div className="font-mono text-[10px]">
                          {card.card_tech}
                        </div>
                      </td>
                      <td className="px-3.5 py-3">
                        {card.employee ? (
                          <div>
                            <div className="font-semibold text-foreground">
                              {card.employee.full_name}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {card.employee.employee_code}
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">
                            Unassigned Spare
                          </span>
                        )}
                      </td>
                      <td className="px-3.5 py-3">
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
                      <td className="px-3.5 py-3 font-mono text-muted-foreground">
                        {card.last_scanned_at
                          ? new Date(card.last_scanned_at).toLocaleString()
                          : "Never"}
                      </td>
                      <td className="px-3.5 py-3 text-right">
                        {canManage && (
                          <div className="inline-flex items-center gap-1.5">
                            {card.status === "active" ? (
                              <>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() =>
                                    void handleUpdateCardStatus(card, "lost")
                                  }
                                >
                                  Mark Lost
                                </Button>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() =>
                                    void handleUpdateCardStatus(
                                      card,
                                      "deactivated"
                                    )
                                  }
                                >
                                  Disable
                                </Button>
                              </>
                            ) : (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  void handleUpdateCardStatus(card, "active")
                                }
                              >
                                Reactivate
                              </Button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 4: ATTENDANCE RECORDS & AUDIT ADJUSTMENTS
         ===================================================================== */}
      {activeTab === "records" && (
        <div className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Attendance Records & Raw Scan Ledger
              </h2>
              <p className="text-xs text-muted-foreground">
                Filter daily attendance by date, employee, department, or status — or apply audited manual corrections.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={!showRawScans ? "default" : "outline"}
                onClick={() => setShowRawScans(false)}
              >
                Daily Summary ({records.length})
              </Button>
              <Button
                size="sm"
                variant={showRawScans ? "default" : "outline"}
                onClick={() => setShowRawScans(true)}
              >
                Raw RFID Scans ({rawScans.length})
              </Button>
            </div>
          </div>

          {/* Filter Bar */}
          {!showRawScans && (
            <div className="grid gap-3 rounded-xl border border-border bg-muted/20 p-3.5 sm:grid-cols-5">
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  From Date
                </label>
                <Input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  className="mt-1 h-8 text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  To Date
                </label>
                <Input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="mt-1 h-8 text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  Department
                </label>
                <select
                  value={filterDepartment}
                  onChange={(e) => setFilterDepartment(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                >
                  <option value="">All Departments</option>
                  {departments.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  Employee
                </label>
                <select
                  value={filterEmployeeId}
                  onChange={(e) => setFilterEmployeeId(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                >
                  <option value="">All Employees</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.full_name} ({e.employee_code})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  Status
                </label>
                <select
                  value={filterStatus}
                  onChange={(e) => setFilterStatus(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                >
                  <option value="">All Statuses</option>
                  <option value="present">Present</option>
                  <option value="late">Late</option>
                  <option value="checked_out">Checked Out</option>
                  <option value="absent">Absent</option>
                </select>
              </div>
            </div>
          )}

          {!showRawScans ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-3 py-2.5">Date</th>
                    <th className="px-3 py-2.5">Employee</th>
                    <th className="px-3 py-2.5">Dept</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5">First In</th>
                    <th className="px-3 py-2.5">Last Out</th>
                    <th className="px-3 py-2.5">Late</th>
                    <th className="px-3 py-2.5">Worked</th>
                    <th className="px-3 py-2.5 text-right">Adjust</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {records.map((rec) => (
                    <tr key={rec.id}>
                      <td className="px-3 py-2.5 font-mono">
                        {rec.attendance_date}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-semibold text-foreground">
                          {rec.employeeName}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {rec.employeeCode}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        {rec.department}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <Badge
                            variant={statusBadgeVariant(rec.status)}
                            size="sm"
                          >
                            {rec.status.replace("_", " ")}
                          </Badge>
                          {rec.is_manually_adjusted && (
                            <Badge variant="outline" size="sm">
                              Adjusted
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono">
                        {formatShortTime(rec.first_check_in_at)}
                      </td>
                      <td className="px-3 py-2.5 font-mono">
                        {formatShortTime(rec.last_check_out_at)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-amber-600 dark:text-amber-400">
                        {rec.late_minutes > 0 ? `${rec.late_minutes}m` : "—"}
                      </td>
                      <td className="px-3 py-2.5 font-mono">
                        {formatMinutesAsHours(rec.worked_minutes)}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {canManage && (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => openManualAdjustment(rec)}
                          >
                            <RiEditLine className="mr-1 size-3" />
                            Adjust
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-3.5 py-2.5">Server Timestamp</th>
                    <th className="px-3.5 py-2.5">Card UID</th>
                    <th className="px-3.5 py-2.5">Employee</th>
                    <th className="px-3.5 py-2.5">Outcome</th>
                    <th className="px-3.5 py-2.5">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rawScans.map((sc) => (
                    <tr key={sc.id}>
                      <td className="px-3.5 py-2.5 font-mono">
                        {new Date(sc.server_received_at).toLocaleString()}
                      </td>
                      <td className="px-3.5 py-2.5 font-mono font-semibold">
                        {sc.card_uid}
                      </td>
                      <td className="px-3.5 py-2.5">
                        {sc.employeeName || "Unknown / Unassigned"}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <Badge
                          variant={scanBadgeVariant(sc.event_type)}
                          size="sm"
                        >
                          {sc.event_type.replace(/_/g, " ")}
                        </Badge>
                      </td>
                      <td className="px-3.5 py-2.5 text-muted-foreground">
                        {sc.rejection_reason || "Accepted"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 5: SCHEDULES, POLICY & HOLIDAYS
         ===================================================================== */}
      {activeTab === "schedules" && (
        <div className="space-y-6 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Attendance Policy, Shift Hours & Holidays
            </h2>
            <p className="text-xs text-muted-foreground">
              Configure how card taps classify on-time check-ins, late arrivals, check-outs, and debounce intervals.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Work Start Time
              </label>
              <Input
                type="time"
                value={workStartTime}
                onChange={(e) => setWorkStartTime(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Work End Time
              </label>
              <Input
                type="time"
                value={workEndTime}
                onChange={(e) => setWorkEndTime(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Attendance Scan Mode
              </label>
              <select
                value={attendanceMode}
                onChange={(e) =>
                  setAttendanceMode(
                    e.target.value as "check_in_out" | "check_in_only"
                  )
                }
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
              >
                <option value="check_in_out">
                  Check-In + Check-Out (First tap In, later tap Out)
                </option>
                <option value="check_in_only">
                  Check-In Only (Single arrival scan per day)
                </option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Late Arrival Grace Period (Minutes)
              </label>
              <Input
                type="number"
                min={0}
                max={240}
                value={lateGraceMinutes}
                onChange={(e) => setLateGraceMinutes(Number(e.target.value))}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Min Check-In → Check-Out Gap (Minutes)
              </label>
              <Input
                type="number"
                min={1}
                max={240}
                value={minCheckoutIntervalMinutes}
                onChange={(e) =>
                  setMinCheckoutIntervalMinutes(Number(e.target.value))
                }
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                ESP32 Duplicate Tap Cooldown (Seconds)
              </label>
              <Input
                type="number"
                min={1}
                max={60}
                value={scanDebounceSeconds}
                onChange={(e) => setScanDebounceSeconds(Number(e.target.value))}
              />
            </div>
          </div>

          {/* Working Days */}
          <div className="space-y-2">
            <label className="text-xs font-medium text-foreground">
              Scheduled Working Days
            </label>
            <div className="flex flex-wrap gap-2">
              {DAY_LABELS.map((label, dayIdx) => {
                const active = workingDays.includes(dayIdx);
                return (
                  <Button
                    key={label}
                    type="button"
                    size="sm"
                    variant={active ? "default" : "outline"}
                    onClick={() =>
                      setWorkingDays((prev) =>
                        prev.includes(dayIdx)
                          ? prev.filter((d) => d !== dayIdx)
                          : [...prev, dayIdx].sort()
                      )
                    }
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          </div>

          {/* Holidays Calendar */}
          <div className="space-y-3 rounded-xl border border-border bg-muted/15 p-4">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <RiBuilding2Line className="size-4 text-teal-500" />
              Company Holidays ({holidays.length})
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="date"
                value={newHolidayDate}
                onChange={(e) => setNewHolidayDate(e.target.value)}
                className="h-8 w-40 text-xs"
              />
              <Input
                value={newHolidayName}
                onChange={(e) => setNewHolidayName(e.target.value)}
                placeholder="Holiday name (e.g., Independence Day)"
                className="h-8 w-64 text-xs"
              />
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  if (!newHolidayDate || !newHolidayName.trim()) return;
                  setHolidays((prev) => [
                    ...prev,
                    {
                      id: crypto.randomUUID(),
                      holidayDate: newHolidayDate,
                      name: newHolidayName.trim(),
                      isRecurringAnnual: false,
                    },
                  ]);
                  setNewHolidayDate("");
                  setNewHolidayName("");
                }}
              >
                Add Holiday
              </Button>
            </div>
            {holidays.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {holidays.map((h) => (
                  <span
                    key={h.id}
                    className="inline-flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
                  >
                    <span className="font-mono">{h.holidayDate}</span>
                    <span>{h.name}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setHolidays((prev) => prev.filter((x) => x.id !== h.id))
                      }
                      className="text-muted-foreground hover:text-destructive"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {canManage && (
            <div className="flex justify-end border-t border-border pt-4">
              <Button
                disabled={savingPolicy}
                onClick={() => void handleSavePolicy()}
              >
                {savingPolicy ? "Saving Policy..." : "Save Schedules & Policy"}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 6: REPORTS & EXPORT
         ===================================================================== */}
      {activeTab === "reports" && (
        <div className="space-y-5 rounded-2xl border border-border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">
                Attendance Analytics & CSV Export
              </h2>
              <p className="text-xs text-muted-foreground">
                Generate daily, weekly, or monthly attendance summaries and export clean spreadsheets.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setDateFrom(todayIso);
                  setDateTo(todayIso);
                }}
              >
                Today
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const weekAgo = new Date(
                    Date.now() - 6 * 24 * 3600 * 1000
                  )
                    .toISOString()
                    .slice(0, 10);
                  setDateFrom(weekAgo);
                  setDateTo(todayIso);
                }}
              >
                Last 7 Days
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setDateFrom(monthStartIso);
                  setDateTo(todayIso);
                }}
              >
                This Month
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => window.print()}
              >
                <RiPrinterLine className="mr-1.5 size-4" />
                Print
              </Button>
              <Button size="sm" onClick={() => void handleDownloadCsv()}>
                <RiDownload2Line className="mr-1.5 size-4" />
                Download CSV
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="text-[11px] font-medium text-muted-foreground">
                Report Start Date
              </label>
              <Input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="mt-1 h-8 text-xs"
              />
            </div>
            <div>
              <label className="text-[11px] font-medium text-muted-foreground">
                Report End Date
              </label>
              <Input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="mt-1 h-8 text-xs"
              />
            </div>
            <div>
              <label className="text-[11px] font-medium text-muted-foreground">
                Department Filter
              </label>
              <select
                value={filterDepartment}
                onChange={(e) => setFilterDepartment(e.target.value)}
                className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
              >
                <option value="">All Departments</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                  <th className="px-3.5 py-2.5">Employee ID</th>
                  <th className="px-3.5 py-2.5">Employee Name</th>
                  <th className="px-3.5 py-2.5">Department</th>
                  <th className="px-3.5 py-2.5">Days Present</th>
                  <th className="px-3.5 py-2.5">Days Late</th>
                  <th className="px-3.5 py-2.5">Days Absent</th>
                  <th className="px-3.5 py-2.5">Total Late Mins</th>
                  <th className="px-3.5 py-2.5">Total Worked Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {employeeReportSummary.map((s) => (
                  <tr key={s.employeeId}>
                    <td className="px-3.5 py-2.5 font-mono font-semibold">
                      {s.employeeCode}
                    </td>
                    <td className="px-3.5 py-2.5 font-semibold text-foreground">
                      {s.employeeName}
                    </td>
                    <td className="px-3.5 py-2.5 text-muted-foreground">
                      {s.department}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-emerald-600 dark:text-emerald-400">
                      {s.presentDays}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-amber-600 dark:text-amber-400">
                      {s.lateDays}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-rose-600 dark:text-rose-400">
                      {s.absentDays}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono">{s.lateMinutes}m</td>
                    <td className="px-3.5 py-2.5 font-mono font-semibold">
                      {formatMinutesAsHours(s.workedMinutes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 7: BOARD & HARDWARE
         ===================================================================== */}
      {activeTab === "hardware" && (
        <div className="space-y-6">
          {/* Board Telemetry & Lifecycle Actions */}
          <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-foreground">
                  Dedicated ESP32 Reader Hardware
                </h2>
                <p className="text-xs text-muted-foreground">
                  Live telemetry, GPIO pin configuration, board logs, OTA firmware updates, and zero-data-loss board replacement.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {board && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setLogDialogOpen(true)}
                  >
                    <RiHistoryLine className="mr-1.5 size-4" />
                    Live Board Log
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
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
                  }}
                >
                  <RiPlayCircleLine className="mr-1.5 size-4" />
                  Hardware Self-Test
                </Button>
                {canManage && (
                  <Button
                    size="sm"
                    onClick={() => setReplaceDialogOpen(true)}
                  >
                    <RiSwapBoxLine className="mr-1.5 size-4" />
                    Replace ESP32 Board
                  </Button>
                )}
              </div>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="rounded-xl border border-border bg-muted/20 p-3.5">
                <div className="text-[11px] text-muted-foreground">Board Model</div>
                <div className="mt-1 text-xs font-semibold text-foreground">
                  {board?.board_model ?? "Unassigned"}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-muted/20 p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Firmware Family
                </div>
                <div className="mt-1 font-mono text-xs font-semibold text-foreground">
                  {board?.reported_firmware_family ?? "homecoreos-access"} (v
                  {board?.firmware_version ??
                    project.installed_firmware_version ??
                    "1.0.0"}
                  )
                </div>
              </div>
              <div className="rounded-xl border border-border bg-muted/20 p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Connection & RSSI
                </div>
                <div className="mt-1 text-xs font-semibold text-foreground">
                  {boardOnline ? "Online" : "Offline"}
                  {board?.wifi_rssi !== null && board?.wifi_rssi !== undefined
                    ? ` (${board.wifi_rssi} dBm)`
                    : ""}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-muted/20 p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Pairing Status
                </div>
                <div className="mt-1 text-xs font-semibold text-foreground">
                  {board?.pairing_status ?? "pending"}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-muted/20 p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Last Heartbeat
                </div>
                <div className="mt-1 text-xs font-semibold text-foreground">
                  {board?.last_communication_at
                    ? formatShortTime(board.last_communication_at)
                    : "—"}
                </div>
              </div>
            </div>

            {/* Dedicated HomecoreOS-Access OTA Releases */}
            {accessReleases.length > 0 && canManage && (
              <div className="mt-5 rounded-xl border border-border bg-muted/15 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <RiHardDrive2Line className="size-4 text-teal-500" />
                    Available HomecoreOS-Access OTA Releases
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={otaBusy || !boardOnline}
                    onClick={() =>
                      void handleTriggerProjectOta(accessReleases[0].id)
                    }
                  >
                    <RiRefreshLine className="mr-1.5 size-3.5" />
                    Update to v{accessReleases[0].version}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* Interactive Pinout & Wiring Reference */}
          {boardSpec && hwWiringPlan && (
            <div className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-foreground">
                    Pin Configuration & Wiring Schematic
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Modify peripheral GPIOs or enable an external OLED/LCD screen. Changes push automatically to your ESP32 over MQTT.
                  </p>
                </div>
                {canManage && (
                  <Button
                    size="sm"
                    disabled={savingHwPins || !hwWiringPlan.valid}
                    onClick={() => void handleSaveHardwareConfig()}
                  >
                    {savingHwPins ? "Syncing..." : "Save & Sync Pinout to Board"}
                  </Button>
                )}
              </div>

              <div className="grid gap-3 rounded-xl border border-border bg-muted/20 p-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-foreground">
                    I2C Status Display
                  </label>
                  <select
                    value={hwDisplayType}
                    onChange={(e) =>
                      setHwDisplayType(e.target.value as AttendlyDisplayType)
                    }
                    className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                  >
                    <option value="none">None</option>
                    <option value="ssd1306_oled">SSD1306 I2C OLED</option>
                    <option value="hd44780_i2c">HD44780 16x2 I2C LCD</option>
                  </select>
                </div>

                {template.pinRoles
                  .filter(
                    (req) =>
                      req.required ||
                      (hwDisplayType !== "none" && req.enabledWhenDisplay)
                  )
                  .map((req) => (
                    <div key={req.role} className="space-y-1">
                      <label className="text-xs font-semibold text-foreground">
                        {req.componentName} · {req.terminalLabel}
                      </label>
                      <select
                        value={hwPins[req.role] ?? ""}
                        onChange={(e) =>
                          setHwPins((prev) => ({
                            ...prev,
                            [req.role]: Number(e.target.value),
                          }))
                        }
                        className="h-9 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs"
                      >
                        {boardSpec.gpio_definitions
                          .filter(
                            (g) =>
                              !g.restrictions.reserved &&
                              !g.restrictions.flash_psram_conflict &&
                              (req.direction === "input"
                                ? g.capabilities.digital_in
                                : g.capabilities.digital_out)
                          )
                          .map((g) => (
                            <option key={g.pin} value={g.pin}>
                              {g.board_pin_name || g.label} (GPIO{g.pin})
                            </option>
                          ))}
                      </select>
                    </div>
                  ))}
              </div>

              <ProjectBoardWiringDiagram
                boardSpec={boardSpec}
                wiringPlan={hwWiringPlan}
              />
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 8: PROJECT SETTINGS & AUDIT LOG
         ===================================================================== */}
      {activeTab === "settings" && (
        <div className="space-y-6">
          <div className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
            <h2 className="text-base font-semibold text-foreground">
              General Project Settings
            </h2>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  Project Name
                </label>
                <Input
                  value={settingsName}
                  onChange={(e) => setSettingsName(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  Location Label
                </label>
                <Input
                  value={settingsLocation}
                  onChange={(e) => setSettingsLocation(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  IANA Timezone
                </label>
                <Input
                  value={settingsTimezone}
                  onChange={(e) => setSettingsTimezone(e.target.value)}
                />
              </div>
            </div>

            {canManage && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                <Button
                  variant="outline"
                  disabled={savingSettings}
                  onClick={() =>
                    void handleSaveProjectSettings(
                      project.status === "paused" ? "active" : "paused"
                    )
                  }
                >
                  {project.status === "paused"
                    ? "Resume Attendance Scanning"
                    : "Pause Attendance Scanning"}
                </Button>

                <Button
                  disabled={savingSettings || !settingsName.trim()}
                  onClick={() => void handleSaveProjectSettings()}
                >
                  {savingSettings ? "Saving..." : "Save Settings"}
                </Button>
              </div>
            )}
          </div>

          {/* Operational & Audit Events Log */}
          <div className="rounded-2xl border border-border bg-card p-6 shadow-xs">
            <h3 className="text-sm font-semibold text-foreground">
              Project Operational & Audit Trail
            </h3>
            <div className="mt-3 space-y-2">
              {detail.events.slice(0, 15).map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2 text-xs"
                >
                  <div>
                    <span className="font-semibold text-foreground">
                      {ev.summary}
                    </span>
                    <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                      [{ev.action}]
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {new Date(ev.created_at).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Danger Zone */}
          {canManage && (
            <div className="rounded-2xl border border-destructive/40 bg-destructive/5 p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-destructive">
                    Delete Project & Deauthorize Board
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Permanently deletes this Attendly project, revokes ESP32 MQTT & bearer credentials, and removes attendance records.
                  </p>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  Delete Project
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          MODALS
         ===================================================================== */}

      {/* Add / Edit Employee Modal */}
      <Dialog open={employeeModalOpen} onOpenChange={setEmployeeModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editingEmployee ? "Edit Employee" : "Add Employee"}
            </DialogTitle>
            <DialogDescription>
              Register an employee profile to assign an RFID badge and track attendance.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 py-2 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-xs font-medium">Employee ID *</label>
              <Input
                value={empCode}
                onChange={(e) => setEmpCode(e.target.value)}
                placeholder="EMP-001"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Status</label>
              <select
                value={empStatus}
                onChange={(e) =>
                  setEmpStatus(e.target.value as "active" | "inactive")
                }
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label className="text-xs font-medium">Full Name *</label>
              <Input
                value={empName}
                onChange={(e) => setEmpName(e.target.value)}
                placeholder="Ayesha Rahman"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Department</label>
              <Input
                value={empDept}
                onChange={(e) => setEmpDept(e.target.value)}
                placeholder="Engineering"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Role / Title</label>
              <Input
                value={empRole}
                onChange={(e) => setEmpRole(e.target.value)}
                placeholder="Firmware Engineer"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Email</label>
              <Input
                type="email"
                value={empEmail}
                onChange={(e) => setEmpEmail(e.target.value)}
                placeholder="ayesha@company.com"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Phone</label>
              <Input
                value={empPhone}
                onChange={(e) => setEmpPhone(e.target.value)}
                placeholder="+880..."
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setEmployeeModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={savingEmployee}
              onClick={() => void handleSaveEmployee()}
            >
              {savingEmployee ? "Saving..." : "Save Employee"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Live ESP32 RFID Card Tap Enrollment Modal */}
      <Dialog
        open={enrollModalOpen}
        onOpenChange={(open) => {
          if (!open) void handleCancelLiveEnrollment();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Enroll RFID Card via ESP32 Reader</DialogTitle>
            <DialogDescription>
              Select an employee, start live capture, and hold the 13.56 MHz card or keyfob against your MFRC522 reader.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-foreground">
                Target Employee
              </label>
              <select
                value={enrollEmployeeId}
                disabled={activeEnrollment?.status === "awaiting_scan"}
                onChange={(e) => setEnrollEmployeeId(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
              >
                <option value="">Select employee...</option>
                {employees
                  .filter((e) => e.status === "active")
                  .map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.full_name} ({e.employee_code})
                      {e.activeCard ? ` — Replaces ${e.activeCard.card_uid}` : ""}
                    </option>
                  ))}
              </select>
            </div>

            {activeEnrollment?.status === "awaiting_scan" && (
              <div className="rounded-2xl border border-teal-500/40 bg-teal-500/10 p-6 text-center">
                <RiRfidLine className="mx-auto size-10 animate-pulse text-teal-600 dark:text-teal-400" />
                <div className="mt-2 text-sm font-semibold text-foreground">
                  Waiting for Card Tap on ESP32 Reader...
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Hold any unassigned 13.56 MHz card within 3 cm of the MFRC522 antenna. The buzzer will sound a 3-note chime immediately upon enrollment.
                </p>
              </div>
            )}

            {activeEnrollment?.status === "completed" && (
              <StatusAlert tone="success" title="RFID Card Enrolled!">
                Card UID{" "}
                <code className="font-mono font-bold">
                  {activeEnrollment.scanned_card_uid}
                </code>{" "}
                is now active and linked.
              </StatusAlert>
            )}

            {activeEnrollment?.status === "conflict" && (
              <StatusAlert tone="danger" title="Duplicate Card Conflict">
                {activeEnrollment.error_message ||
                  "That RFID card is already assigned to another employee."}
              </StatusAlert>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => void handleCancelLiveEnrollment()}
            >
              {activeEnrollment?.status === "completed" ? "Done" : "Close"}
            </Button>
            {activeEnrollment?.status !== "awaiting_scan" &&
              activeEnrollment?.status !== "completed" && (
                <Button
                  disabled={!enrollEmployeeId || startingEnrollment}
                  onClick={() => void handleStartLiveEnrollment()}
                >
                  {startingEnrollment ? (
                    <>
                      <RiLoader4Line className="mr-1.5 size-4 animate-spin" />
                      Arming Reader...
                    </>
                  ) : (
                    <>
                      <RiRfidLine className="mr-1.5 size-4" />
                      Arm ESP32 Reader (90s)
                    </>
                  )}
                </Button>
              )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual Card UID Registration Modal */}
      <Dialog open={manualCardOpen} onOpenChange={setManualCardOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Register RFID Card UID Manually</DialogTitle>
            <DialogDescription>
              Enter the 4-byte, 7-byte, or 10-byte hexadecimal UID printed on the badge.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <label className="text-xs font-medium">Hex Card UID *</label>
              <Input
                value={manualCardUid}
                onChange={(e) => setManualCardUid(e.target.value.toUpperCase())}
                placeholder="04A1B2C3"
                className="font-mono"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Card Label</label>
              <Input
                value={manualCardLabel}
                onChange={(e) => setManualCardLabel(e.target.value)}
                placeholder="Blue Keyfob #12"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Assign to Employee</label>
              <select
                value={manualCardEmpId}
                onChange={(e) => setManualCardEmpId(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
              >
                <option value="">Leave Unassigned (Spare)</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.full_name} ({e.employee_code})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Card Technology</label>
              <select
                value={manualCardTech}
                onChange={(e) =>
                  setManualCardTech(e.target.value as AttendlyCardTech)
                }
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
              >
                <option value="mifare_classic_uid">MIFARE Classic 1K</option>
                <option value="iso14443a_uid">ISO14443A UID</option>
                <option value="ntag_uid">NTAG213 / 215 / 216</option>
                <option value="desfire_aes_future">MIFARE DESFire</option>
              </select>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setManualCardOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={savingCard}
              onClick={() => void handleSaveManualCard()}
            >
              {savingCard ? "Registering..." : "Register Card"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual Attendance Adjustment Modal */}
      <Dialog
        open={Boolean(adjustRecord)}
        onOpenChange={(open) => !open && setAdjustRecord(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Manual Attendance Adjustment</DialogTitle>
            <DialogDescription>
              Adjust {adjustRecord?.employeeName}&apos;s record for{" "}
              {adjustRecord?.attendance_date}. Every manual change is permanently logged in the audit trail.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <label className="text-xs font-medium">Attendance Status</label>
              <select
                value={adjustStatus}
                onChange={(e) =>
                  setAdjustStatus(e.target.value as AttendlyDailyStatus)
                }
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs"
              >
                <option value="present">Present</option>
                <option value="late">Late</option>
                <option value="checked_out">Checked Out</option>
                <option value="absent">Absent</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Check-In Timestamp</label>
              <Input
                type="datetime-local"
                value={adjustCheckIn}
                onChange={(e) => setAdjustCheckIn(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">
                Check-Out Timestamp (Optional)
              </label>
              <Input
                type="datetime-local"
                value={adjustCheckOut}
                onChange={(e) => setAdjustCheckOut(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">Audit Reason *</label>
              <Input
                value={adjustReason}
                onChange={(e) => setAdjustReason(e.target.value)}
                placeholder="e.g., Forgot badge at reception desk"
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setAdjustRecord(null)}>
              Cancel
            </Button>
            <Button
              disabled={savingAdjustment}
              onClick={() => void handleSaveManualAdjustment()}
            >
              {savingAdjustment ? "Saving..." : "Apply Audited Adjustment"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Project Confirmation Modal */}
      <Dialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {project.name}?</DialogTitle>
            <DialogDescription>
              This action permanently deletes the project, revokes your ESP32 board&apos;s credentials, and deletes all associated employees, RFID cards, and attendance records.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleteConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deletingProject}
              onClick={() => void handleDeleteProject()}
            >
              {deletingProject ? "Deleting..." : "Permanently Delete Project"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Live Per-Board Log Dialog */}
      <BoardLogDialog
        board={boardForLog}
        open={logDialogOpen}
        onOpenChange={setLogDialogOpen}
      />

      {/* Replace ESP32 Board Dialog */}
      <ReplaceBoardDialog
        open={replaceDialogOpen}
        onOpenChange={setReplaceDialogOpen}
        projectId={project.id}
        projectName={project.name}
        template={template}
        currentBoardModel={board?.board_model ?? null}
        displayType={project.display_type}
        canManage={canManage}
        onReplaced={() => void loadWorkspaceCore()}
      />
    </div>
  );
}
