/**
 * Attendance Explorer — find any employee's attendance by search + date range.
 *
 * Scalability contract (1,000+ employees): employee search, date filtering,
 * pagination and aggregation all happen server-side (`/attendly/explorer`,
 * `/attendly/employees/search`, `/attendly/employees/:id/summary`). The
 * browser only ever holds one page of rows — never the full roster or the
 * full record history. The selected employee + date range persist in
 * sessionStorage so switching between report views keeps your place.
 */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/reui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatShortTime, formatTimestamp } from "@/lib/timezone";
import type { AttendlyEmployeeRow, ProjectDetailResponse } from "./types";

type ExplorerEmployee = Pick<
  AttendlyEmployeeRow,
  "id" | "full_name" | "employee_code" | "department" | "designation" | "status"
> & { card_uid?: string | null };

interface ExplorerRow {
  id: string;
  date: string;
  employee_id: string;
  employee_name: string;
  employee_code: string;
  department: string;
  status: "present" | "late" | "checked_out" | "absent" | "weekend" | "holiday";
  first_check_in_at: string | null;
  last_check_out_at: string | null;
  late_minutes: number;
  worked_minutes: number;
  scan_count: number;
  incomplete: boolean;
  synthesized: boolean;
  notes: string | null;
}

interface ExplorerSummary {
  presentDays: number;
  lateDays: number;
  absentDays: number;
  incompleteDays: number;
  weekendDays: number;
  holidayDays: number;
  totalWorkedMinutes: number;
  totalWorkedHours: string;
  totalLateMinutes: number;
  daysInRange: number;
}

interface SavedExplorerState {
  preset: string;
  from: string;
  to: string;
  status: string;
  employee: ExplorerEmployee | null;
}

const PAGE_SIZE = 25;

/** Skips empty values so optional filters never hit the URL. */
function qs(path: string, params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) sp.set(key, value);
  }
  const suffix = sp.toString();
  return suffix ? `${path}?${suffix}` : path;
}

const PRESETS: Array<{ id: string; label: string }> = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "this_week", label: "This Week" },
  { id: "this_month", label: "This Month" },
  { id: "last_month", label: "Last Month" },
  { id: "custom", label: "Custom Range" },
];

const STATUS_FILTERS: Array<{ id: string; label: string }> = [
  { id: "all", label: "All statuses" },
  { id: "on_time", label: "On time" },
  { id: "late", label: "Late" },
  { id: "absent", label: "Absent" },
  { id: "incomplete", label: "Incomplete" },
];

/** Today's calendar date in the workspace timezone (en-CA → YYYY-MM-DD). */
function todayKeyIn(timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function shiftIsoDay(key: string, delta: number): string {
  const d = new Date(`${key}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** Resolves a preset to an explicit [from, to] range in the workspace TZ. */
function presetRange(preset: string, timeZone: string): { from: string; to: string } {
  const today = todayKeyIn(timeZone);
  switch (preset) {
    case "yesterday": {
      const y = shiftIsoDay(today, -1);
      return { from: y, to: y };
    }
    case "this_week": {
      const d = new Date(`${today}T12:00:00.000Z`);
      const mondayOffset = (d.getUTCDay() + 6) % 7; // Mon=0 … Sun=6
      return { from: shiftIsoDay(today, -mondayOffset), to: today };
    }
    case "this_month":
      return { from: `${today.slice(0, 8)}01`, to: today };
    case "last_month": {
      const firstOfThisMonth = `${today.slice(0, 8)}01`;
      const lastOfLastMonth = shiftIsoDay(firstOfThisMonth, -1);
      return { from: `${lastOfLastMonth.slice(0, 8)}01`, to: lastOfLastMonth };
    }
    default:
      return { from: today, to: today };
  }
}

function readSavedState(storageKey: string, timeZone: string): SavedExplorerState {
  const fallbackRange = presetRange("today", timeZone);
  const fallback: SavedExplorerState = {
    preset: "today",
    from: fallbackRange.from,
    to: fallbackRange.to,
    status: "all",
    employee: null,
  };
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SavedExplorerState>;
    if (
      typeof parsed.from !== "string" ||
      typeof parsed.to !== "string" ||
      typeof parsed.preset !== "string"
    ) {
      return fallback;
    }
    return {
      preset: parsed.preset,
      from: parsed.from,
      to: parsed.to,
      status: typeof parsed.status === "string" ? parsed.status : "all",
      employee: parsed.employee ?? null,
    };
  } catch {
    return fallback;
  }
}

function readRecentEmployees(storageKey: string): ExplorerEmployee[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 8) : [];
  } catch {
    return [];
  }
}

function weekdayLabel(dateKey: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(
      new Date(`${dateKey}T12:00:00.000Z`)
    );
  } catch {
    return "";
  }
}

interface AttendlyAttendanceExplorerProps {
  projectId: string;
  detail: ProjectDetailResponse;
}

export function AttendlyAttendanceExplorer({
  projectId,
  detail,
}: AttendlyAttendanceExplorerProps) {
  const timeZone = detail.project.timezone || "Asia/Dhaka";
  const storageKey = `attendly-explorer:${projectId}`;
  const recentKey = `attendly-explorer-recent:${projectId}`;

  const [state, setState] = useState<SavedExplorerState>(() =>
    readSavedState(storageKey, timeZone)
  );
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<ExplorerRow[]>([]);
  const [totalEmployees, setTotalEmployees] = useState(0);
  const [summary, setSummary] = useState<ExplorerSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [recent, setRecent] = useState<ExplorerEmployee[]>(() =>
    readRecentEmployees(recentKey)
  );

  const [searchQ, setSearchQ] = useState("");
  const [suggestions, setSuggestions] = useState<ExplorerEmployee[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const searchTimer = useRef<number | null>(null);

  // Persist the selection + range so navigating between report views (or a
  // page refresh) restores exactly where the operator was.
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      // Storage unavailable — state still lives in memory this session.
    }
  }, [state, storageKey]);

  // Debounced server-side search suggestions (name, code, department, RFID).
  useEffect(() => {
    const q = searchQ.trim();
    if (q.length < 1) {
      setSuggestions(null);
      return;
    }
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiFetch<{ employees: ExplorerEmployee[] }>(
          qs(`/api/projects/${projectId}/attendly/employees/search`, {
            q,
            limit: "8",
          })
        );
        setSuggestions(res.employees);
      } catch {
        setSuggestions([]);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => {
      if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    };
  }, [searchQ, projectId]);

  const employeeId = state.employee?.id;
  const statusParam = state.status !== "all" ? state.status : "";

  // Server-side data load: one page of employees (or one employee's history).
  const loadRows = useCallback(async () => {
    setLoading(true);
    try {
      if (employeeId) {
        const [explorerRes, summaryRes] = await Promise.all([
          apiFetch<{ rows: ExplorerRow[] }>(
            qs(`/api/projects/${projectId}/attendly/explorer`, {
              from: state.from,
              to: state.to,
              employeeId,
              ...(statusParam ? { status: statusParam } : {}),
            })
          ),
          apiFetch<{
            summary: ExplorerSummary;
            employee: ExplorerEmployee;
          }>(
            qs(
              `/api/projects/${projectId}/attendly/employees/${employeeId}/summary`,
              { from: state.from, to: state.to }
            )
          ),
        ]);
        setRows(explorerRes.rows);
        setSummary(summaryRes.summary);
        // The summary carries identification the suggester does not (active
        // card UID) — merge it so the report header shows the full picture.
        setState((prev) =>
          prev.employee && prev.employee.id === summaryRes.employee.id
            ? { ...prev, employee: { ...prev.employee, ...summaryRes.employee } }
            : prev
        );
        setTotalEmployees(1);
      } else {
        const res = await apiFetch<{
          rows: ExplorerRow[];
          employees: ExplorerEmployee[];
          totalEmployees: number;
        }>(
          qs(`/api/projects/${projectId}/attendly/explorer`, {
            from: state.from,
            to: state.to,
            limit: String(PAGE_SIZE),
            offset: String((page - 1) * PAGE_SIZE),
            ...(statusParam ? { status: statusParam } : {}),
          })
        );
        setRows(res.rows);
        setTotalEmployees(res.totalEmployees);
        setSummary(null);
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not load attendance data."
      );
    } finally {
      setLoading(false);
    }
  }, [projectId, employeeId, state.from, state.to, statusParam, page]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  const totalPages = Math.max(1, Math.ceil(totalEmployees / PAGE_SIZE));

  function patchState(patch: Partial<SavedExplorerState>) {
    setState((prev) => ({ ...prev, ...patch }));
    setPage(1);
  }

  function applyPreset(presetId: string) {
    if (presetId === "custom") {
      patchState({ preset: "custom" });
      return;
    }
    const range = presetRange(presetId, timeZone);
    patchState({ preset: presetId, from: range.from, to: range.to });
  }

  function rememberEmployee(emp: ExplorerEmployee) {
    const next = [emp, ...recent.filter((r) => r.id !== emp.id)].slice(0, 8);
    setRecent(next);
    try {
      localStorage.setItem(recentKey, JSON.stringify(next));
    } catch {
      // Non-fatal: recents are a convenience.
    }
  }

  function selectEmployee(emp: ExplorerEmployee) {
    rememberEmployee(emp);
    patchState({ employee: emp });
    setSearchQ("");
    setSuggestions(null);
    setShowRecent(false);
  }

  function clearEmployee() {
    patchState({ employee: null });
  }

  async function downloadExport(format: "csv" | "pdf") {
    if (exporting) return;
    setExporting(true);
    try {
      const url = qs(`/api/projects/${projectId}/attendly/reports/export`, {
        from: state.from,
        to: state.to,
        format,
        ...(employeeId ? { employeeId } : {}),
      });
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error ?? `Export failed (${res.status}).`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const anchor = document.createElement("a");
      anchor.href = URL.createObjectURL(blob);
      anchor.download = match?.[1] ?? `attendly-export.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(anchor.href);
      toast.success(`${format.toUpperCase()} export downloaded.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setExporting(false);
    }
  }

  const summaryChips = useMemo(() => {
    if (!summary) return [];
    return [
      { label: "Present", value: String(summary.presentDays) },
      { label: "Late", value: String(summary.lateDays) },
      { label: "Absent", value: String(summary.absentDays) },
      { label: "Incomplete", value: String(summary.incompleteDays) },
      { label: "Worked hours", value: summary.totalWorkedHours },
    ];
  }, [summary]);

  const selectedEmployee = state.employee;
  const activeCardUid = selectedEmployee?.card_uid ?? null;

  return (
    <div className="space-y-4">
      {/* Search + date range + status — the whole control surface. */}
      <div className="rounded-xl border border-border/70 bg-card/50 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="relative min-w-64 flex-1">
            <Label className="text-xs text-muted-foreground">
              Search employee (name, ID, or RFID card)
            </Label>
            <Input
              value={searchQ}
              onChange={(e) => {
                setSearchQ(e.target.value);
                setShowRecent(false);
              }}
              onFocus={() => setShowRecent(true)}
              placeholder="e.g. Rahim, EMP-042, A1B2C3D4"
              className="mt-1"
              data-testid="attendly-explorer-search"
              autoComplete="off"
            />
            {(suggestions !== null || showRecent) && (
              <div
                className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-md border border-border bg-popover shadow-lg"
                data-testid="attendly-explorer-suggestions"
              >
                {searching && searchQ.trim() && (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    Searching…
                  </div>
                )}
                {!searchQ.trim() && showRecent && recent.length > 0 && (
                  <div className="border-b border-border/60 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Recently viewed
                  </div>
                )}
                {(!searchQ.trim() ? showRecent && recent.length > 0 : !searching) && (
                  <ul className="max-h-64 overflow-y-auto">
                    {(searchQ.trim() ? suggestions ?? [] : recent).map((emp) => (
                      <li key={emp.id}>
                        <button
                          type="button"
                          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-muted/60"
                          onClick={() => selectEmployee(emp)}
                          data-testid={`attendly-explorer-suggestion-${emp.employee_code}`}
                        >
                          <span className="truncate font-medium">
                            {emp.full_name}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {emp.employee_code}
                            {emp.department ? ` · ${emp.department}` : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                    {searchQ.trim() &&
                      !searching &&
                      (suggestions?.length ?? 0) === 0 && (
                        <li className="px-3 py-2 text-xs text-muted-foreground">
                          No employees match “{searchQ.trim()}”.
                        </li>
                      )}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div>
            <Label className="text-xs text-muted-foreground">Date range</Label>
            <Select value={state.preset} onValueChange={applyPreset}>
              <SelectTrigger
                className="mt-1 w-40"
                data-testid="attendly-explorer-preset"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRESETS.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {state.preset === "custom" && (
            <>
              <div>
                <Label className="text-xs text-muted-foreground">From</Label>
                <Input
                  type="date"
                  value={state.from}
                  max={state.to}
                  onChange={(e) =>
                    patchState({ from: e.target.value || state.from })
                  }
                  className="mt-1 w-40"
                  data-testid="attendly-explorer-from"
                />
              </div>
              <div>
                <Label className="text-xs text-muted-foreground">To</Label>
                <Input
                  type="date"
                  value={state.to}
                  min={state.from}
                  onChange={(e) => patchState({ to: e.target.value || state.to })}
                  className="mt-1 w-40"
                  data-testid="attendly-explorer-to"
                />
              </div>
            </>
          )}

          <div>
            <Label className="text-xs text-muted-foreground">Status</Label>
            <Select
              value={state.status}
              onValueChange={(v) => patchState({ status: v })}
            >
              <SelectTrigger
                className="mt-1 w-40"
                data-testid="attendly-explorer-status"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STATUS_FILTERS.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="ml-auto flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={exporting || loading}
              onClick={() => void downloadExport("csv")}
              data-testid="attendly-explorer-export-csv"
            >
              {exporting ? "Preparing…" : "Export CSV"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={exporting || loading}
              onClick={() => void downloadExport("pdf")}
              data-testid="attendly-explorer-export-pdf"
            >
              {exporting ? "Preparing…" : "Export PDF"}
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {formatTimestamp(state.from, timeZone, { dateStyle: "medium" })} →{" "}
            {formatTimestamp(state.to, timeZone, { dateStyle: "medium" })}
            {totalEmployees > 0 && !selectedEmployee
              ? ` · ${totalEmployees} employee${totalEmployees === 1 ? "" : "s"}`
              : ""}
          </span>
          {selectedEmployee && (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary"
              data-testid="attendly-explorer-selected-employee"
            >
              {selectedEmployee.full_name} ({selectedEmployee.employee_code})
              <button
                type="button"
                aria-label="Clear employee selection"
                className="ml-0.5 hover:text-primary/70"
                onClick={clearEmployee}
              >
                ×
              </button>
            </span>
          )}
        </div>
      </div>

      {/* Individual report header: identification + aggregates. */}
      {selectedEmployee && summary && (
        <div
          className="rounded-xl border border-border/70 bg-card/50 p-4"
          data-testid="attendly-explorer-employee-header"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">{selectedEmployee.full_name}</h3>
              <p className="text-xs text-muted-foreground">
                {selectedEmployee.employee_code}
                {selectedEmployee.department
                  ? ` · ${selectedEmployee.department}`
                  : ""}
                {selectedEmployee.designation
                  ? ` · ${selectedEmployee.designation}`
                  : ""}
                {activeCardUid ? ` · Card ${activeCardUid}` : ""}
                {selectedEmployee.status !== "active"
                  ? ` · ${selectedEmployee.status}`
                  : ""}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {summaryChips.map((chip) => (
                <span
                  key={chip.label}
                  className="rounded-md border border-border/60 bg-background px-2.5 py-1 text-xs"
                >
                  <span className="text-muted-foreground">{chip.label}: </span>
                  <span className="font-semibold tabular-nums">{chip.value}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Rows */}
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/50">
        <div className="max-h-[560px] overflow-auto">
          <Table>
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow>
                <TableHead>Date</TableHead>
                {!selectedEmployee && <TableHead>Employee</TableHead>}
                <TableHead>Status</TableHead>
                <TableHead>Check-in</TableHead>
                <TableHead>Check-out</TableHead>
                <TableHead className="text-right">Late (min)</TableHead>
                <TableHead className="text-right">Worked (h)</TableHead>
                <TableHead className="text-right">Scans</TableHead>
                <TableHead>Notes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && rows.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={selectedEmployee ? 8 : 9}
                    className="py-8 text-center text-sm text-muted-foreground"
                  >
                    Loading attendance…
                  </TableCell>
                </TableRow>
              )}
              {!loading && rows.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={selectedEmployee ? 8 : 9}
                    className="py-10 text-center text-sm text-muted-foreground"
                  >
                    No attendance rows for this range.
                  </TableCell>
                </TableRow>
              )}
              {rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-testid={`attendly-explorer-row-${row.date}-${row.employee_code}`}
                >
                  <TableCell className="whitespace-nowrap text-xs">
                    <span className="font-medium">{row.date}</span>{" "}
                    <span className="text-muted-foreground">
                      {weekdayLabel(row.date)}
                    </span>
                  </TableCell>
                  {!selectedEmployee && (
                    <TableCell className="text-xs">
                      <span className="font-medium">{row.employee_name}</span>
                      <span className="block text-muted-foreground">
                        {row.employee_code}
                        {row.department ? ` · ${row.department}` : ""}
                      </span>
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      <ExplorerStatusBadge status={row.status} />
                      {row.incomplete && (
                        <Badge
                          variant="destructive-light"
                          size="xs"
                          data-testid="attendly-explorer-incomplete"
                        >
                          Incomplete
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    {row.first_check_in_at ? (
                      formatShortTime(row.first_check_in_at, timeZone)
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    {row.last_check_out_at ? (
                      formatShortTime(row.last_check_out_at, timeZone)
                    ) : (
                      <span className="text-muted-foreground">
                        {row.incomplete ? "missing" : "—"}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {row.late_minutes > 0 ? row.late_minutes : "—"}
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {(row.worked_minutes / 60).toFixed(2)}
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {row.scan_count}
                  </TableCell>
                  <TableCell className="max-w-40 truncate text-xs text-muted-foreground">
                    {row.notes ?? (row.synthesized ? "no scan" : "")}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Server-side pagination over employees (all-employee view only). */}
      {!selectedEmployee && totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            Page {page} of {totalPages} · {totalEmployees} employees
          </span>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Compact status chip for one Explorer row (Attendly badge variants). */
function ExplorerStatusBadge({ status }: { status: ExplorerRow["status"] }) {
  switch (status) {
    case "checked_out":
      return (
        <Badge variant="success-light" size="xs">
          Checked out
        </Badge>
      );
    case "present":
      return (
        <Badge variant="info-light" size="xs">
          Present
        </Badge>
      );
    case "late":
      return (
        <Badge variant="warning-light" size="xs">
          Late
        </Badge>
      );
    case "absent":
      return (
        <Badge variant="outline" size="xs">
          Absent
        </Badge>
      );
    case "weekend":
      return (
        <Badge variant="outline" size="xs" className="text-muted-foreground">
          Weekend
        </Badge>
      );
    case "holiday":
      return (
        <Badge variant="outline" size="xs" className="text-muted-foreground">
          Holiday
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" size="xs">
          {status}
        </Badge>
      );
  }
}
