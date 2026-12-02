import { useEffect, useMemo, useState } from "react";
import {
  RiArrowDownSLine,
  RiCheckLine,
  RiCloseLine,
  RiEditLine,
  RiRefreshLine,
} from "@remixicon/react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "cn";

/**
 * Attendance policy editor for Attendly Settings.
 *
 * Layout follows the compact read-first contract: the collapsed state is a
 * saved-policy summary (the actual rules + version/fingerprint + reader sync
 * status) with an Edit control; the form — main rules first, an Advanced
 * section behind a disclosure for the rarely-tuned knobs — only expands while
 * editing, and saving collapses it back to the updated summary showing the
 * *real* push outcome for the assigned reader.
 *
 * Fields hidden from the UI (minimum time between scans, rejected-scan
 * handling, repeat check-in policy) stay in the stored policy untouched: the
 * PUT body carries the full object, the server keeps enforcing them, and the
 * attendance state machine owns duplicate handling. Every visible field maps
 * 1:1 onto a field the Worker stores and the firmware caches, so there is no
 * "hidden" decision left in firmware.
 */

export interface AttendlyPolicy {
  attendanceMode: "check_in_out" | "check_in_only";
  checkInOpenTime: string;
  checkInCloseTime: string;
  workStartTime: string;
  workEndTime: string;
  lateGraceMinutes: number;
  allowLateCheckIn: boolean;
  allowAfterHoursCheckIn: boolean;
  checkOutOpenTime: string;
  checkOutCloseTime: string;
  earlyDepartureGraceMinutes: number;
  allowEarlyCheckout: boolean;
  allowLateCheckout: boolean;
  minCheckoutIntervalMinutes: number;
  scanDebounceSeconds: number;
  repeatCheckInPolicy: "ignore" | "flag_duplicate" | "reject";
  allowRepeatCheckInAfterCheckout: boolean;
  workingDays: number[];
  enforceWorkingDays: boolean;
  rejectedScanBehavior: "reject" | "record_and_flag";
  timezone: string;
}

/** Where the assigned reader stands right now (GET /attendly/policy). */
export interface AttendlyBoardSyncState {
  assigned: boolean;
  online: boolean;
  pendingConfigSync: boolean;
  lastPublishedAt: string | null;
}

/** Outcome of one push attempt (save response or POST /attendly/policy/sync). */
export interface AttendlySyncOutcome {
  assigned: boolean;
  attempted?: boolean;
  published: boolean;
  queuedForReconnect: boolean;
  skippedReason: string | null;
  error: string | null;
}

export interface AttendlyPolicyResponse {
  policy: AttendlyPolicy;
  version: number;
  fingerprint: string;
  timezone: string;
  history?: Array<{ version: number; fingerprint: string; created_at: string }>;
  boardSync?: AttendlyBoardSyncState;
}

/** PUT /attendly/policy answer: same policy shape, plus the push outcome. */
export interface AttendlyPolicySaveResponse extends Omit<AttendlyPolicyResponse, "boardSync"> {
  changed?: boolean;
  boardSync?: AttendlySyncOutcome;
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Dhaka",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Australia/Sydney",
];

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-[11px] font-medium text-foreground">{label}</span>
      {children}
      {hint ? <span className="block text-[10px] text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

function Toggle({
  label,
  checked,
  onChange,
  testId,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  testId?: string;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
      <span className="text-[11px] text-foreground">{label}</span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        data-testid={testId}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-emerald-600"
      />
    </label>
  );
}

function describeDays(policy: AttendlyPolicy): string {
  if (policy.workingDays.length === 7) return "Daily";
  if (policy.workingDays.length === 0) return "No working days";
  return policy.workingDays.map((d) => DAY_LABELS[d] ?? d).join(", ");
}

/** One-line description of the saved rules for the collapsed summary. */
function describePolicy(policy: AttendlyPolicy): string {
  const mode =
    policy.attendanceMode === "check_in_only" ? "Check-in only" : "Check-in & check-out";
  const checkout =
    policy.attendanceMode === "check_in_out"
      ? ` · out ${policy.checkOutOpenTime}–${policy.checkOutCloseTime}`
      : "";
  return `${mode} · ${describeDays(policy)} · in ${policy.checkInOpenTime}–${policy.checkInCloseTime} · shift ${policy.workStartTime}–${policy.workEndTime}${checkout}`;
}

/** Which optional permissions are switched on (second summary line). */
function describePermissions(policy: AttendlyPolicy): string {
  const parts: string[] = [];
  if (policy.allowLateCheckIn) parts.push("late check-in");
  if (policy.allowEarlyCheckout) parts.push("early checkout");
  if (policy.allowAfterHoursCheckIn) parts.push("after-close check-in");
  if (policy.allowLateCheckout) parts.push("after-close checkout");
  if (policy.allowRepeatCheckInAfterCheckout) parts.push("second check-in after checkout");
  if (policy.enforceWorkingDays) parts.push(`${describeDays(policy)} enforced`);
  const perms =
    parts.length > 0 ? parts.join(" · ") : "no optional permissions enabled";
  return `Grace ${policy.lateGraceMinutes} min · duplicate window ${policy.scanDebounceSeconds}s · ${perms}`;
}

/** The real synchronization line for the assigned reader. */
function SyncStatusLine({
  outcome,
  onRetry,
  retrying,
}: {
  outcome: AttendlySyncOutcome;
  onRetry: () => void;
  retrying: boolean;
}) {
  if (outcome.error) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-destructive"
        data-testid="attendly-policy-sync"
        data-state="error"
      >
        <span>Reader sync failed: {outcome.error}</span>
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-[11px]"
          disabled={retrying}
          onClick={onRetry}
          data-testid="attendly-policy-sync-retry"
        >
          <RiRefreshLine className="mr-1 size-3" />
          {retrying ? "Retrying…" : "Retry sync"}
        </Button>
      </div>
    );
  }
  if (outcome.queuedForReconnect) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400"
        data-testid="attendly-policy-sync"
        data-state="queued"
      >
        <span>Reader offline — the policy is queued and syncs on reconnect.</span>
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-[11px]"
          disabled={retrying}
          onClick={onRetry}
          data-testid="attendly-policy-sync-retry"
        >
          <RiRefreshLine className="mr-1 size-3" />
          {retrying ? "Retrying…" : "Retry sync"}
        </Button>
      </div>
    );
  }
  if (outcome.published) {
    return (
      <div
        className="rounded-lg border border-success/40 bg-success/5 px-3 py-2 text-[11px] text-success"
        data-testid="attendly-policy-sync"
        data-state="published"
      >
        Policy pushed to the reader.
      </div>
    );
  }
  return (
    <div
      className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-[11px] text-muted-foreground"
      data-testid="attendly-policy-sync"
      data-state={
        outcome.skippedReason === "no_board" || !outcome.assigned ? "no_board" : "unchanged"
      }
    >
      {outcome.skippedReason === "no_board" || !outcome.assigned
        ? "No reader assigned yet — the policy applies when a board is connected."
        : "No behavioural change — the reader already has this policy."}
    </div>
  );
}

/** Reader state line: post-save outcome when known, else the loaded state. */
function boardStateLine(board: AttendlyBoardSyncState): string {
  if (!board.assigned) return "No reader assigned yet — changes apply when a board is connected.";
  if (!board.online) return "Reader offline — changes are queued and sync on reconnect.";
  if (board.pendingConfigSync) return "Reader online — config published, awaiting reader confirmation.";
  return "Reader online — reader config up to date.";
}

export function AttendlyPolicyEditor({
  projectId,
  canManage,
}: {
  projectId: string;
  canManage: boolean;
}) {
  const [policy, setPolicy] = useState<AttendlyPolicy | null>(null);
  /** Last known server copy — Cancel restores exactly this. */
  const [savedPolicy, setSavedPolicy] = useState<AttendlyPolicy | null>(null);
  const [version, setVersion] = useState<number>(0);
  const [fingerprint, setFingerprint] = useState<string>("");
  const [history, setHistory] = useState<Array<{ version: number; created_at: string }>>([]);
  const [boardState, setBoardState] = useState<AttendlyBoardSyncState | null>(null);
  /** Summary badge after an in-session save (the box itself is always on). */
  const [summary, setSummary] = useState<{ version: number } | null>(null);
  const [syncOutcome, setSyncOutcome] = useState<AttendlySyncOutcome | null>(null);
  const [mode, setMode] = useState<"view" | "edit">("view");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const res = await apiFetch<AttendlyPolicyResponse>(
        `/api/projects/${projectId}/attendly/policy`
      );
      setPolicy(res.policy);
      setSavedPolicy(res.policy);
      setVersion(res.version);
      setFingerprint(res.fingerprint);
      setHistory(res.history ?? []);
      setBoardState(res.boardSync ?? null);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not load the attendance policy."
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  function set<K extends keyof AttendlyPolicy>(key: K, value: AttendlyPolicy[K]) {
    setPolicy((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  /** Client-side mirror of the server's clamp, so the UI cannot submit a 25:99. */
  const validation = useMemo(() => {
    if (!policy) return { ok: false, errors: ["Policy not loaded."] };
    const errors: string[] = [];
    const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
    for (const key of [
      "checkInOpenTime",
      "checkInCloseTime",
      "workStartTime",
      "workEndTime",
      "checkOutOpenTime",
      "checkOutCloseTime",
    ] as const) {
      if (!timeRe.test(policy[key])) errors.push(`${key} is not a valid HH:MM time.`);
    }
    // The stored policy always carries at least one day (the server coerces an
    // empty list back to the default), so keep the UI from ever submitting one.
    if (policy.workingDays.length === 0) {
      errors.push("At least one working day is required.");
    }
    if (policy.lateGraceMinutes < 0 || policy.lateGraceMinutes > 240) {
      errors.push("Late grace must be between 0 and 240 minutes.");
    }
    return { ok: errors.length === 0, errors };
  }, [policy]);

  async function handleSave() {
    if (!policy || !validation.ok) return;
    setSaving(true);
    try {
      const res = await apiFetch<AttendlyPolicySaveResponse>(
        `/api/projects/${projectId}/attendly/policy`,
        { method: "PUT", body: JSON.stringify(policy) }
      );
      setPolicy(res.policy);
      setSavedPolicy(res.policy);
      setVersion(res.version);
      setFingerprint(res.fingerprint);
      setSyncOutcome(res.boardSync ?? null);
      setSummary({ version: res.version });
      // Collapse back to the compact view: the form's job is done.
      setMode("view");
      setAdvancedOpen(false);
      if (res.boardSync?.error) {
        toast.error(
          `Attendance policy saved as version ${res.version}, but pushing it to the reader failed.`
        );
      } else {
        toast.success(`Attendance policy saved as version ${res.version}.`);
      }
      // Refresh history and the reader's live state; this never touches the
      // mode/summary/outcome just set above.
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the attendance policy.");
    } finally {
      setSaving(false);
    }
  }

  function handleCancel() {
    // Discard the working copy exactly — no reload, no server round trip.
    setPolicy(savedPolicy);
    setMode("view");
    setAdvancedOpen(false);
  }

  async function handleRetrySync() {
    setSyncing(true);
    try {
      const res = await apiFetch<{ boardSync: AttendlySyncOutcome }>(
        `/api/projects/${projectId}/attendly/policy/sync`,
        { method: "POST" }
      );
      setSyncOutcome(res.boardSync);
      if (res.boardSync.error) {
        toast.error("The reader sync failed again.");
      } else if (res.boardSync.published) {
        toast.success("Policy pushed to the reader.");
      } else {
        toast.info("Policy queued — it will sync when the reader reconnects.");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not sync the reader.";
      setSyncOutcome({
        assigned: true,
        attempted: true,
        published: false,
        queuedForReconnect: false,
        skippedReason: null,
        error: message,
      });
      toast.error(message);
    } finally {
      setSyncing(false);
    }
  }

  if (loading && !policy) {
    return (
      <section
        className="rounded-2xl border border-border bg-card p-5 text-xs text-muted-foreground"
        data-testid="attendly-policy-loading"
      >
        Loading attendance policy…
      </section>
    );
  }

  if (!policy) {
    return (
      <section className="space-y-2 rounded-2xl border border-border bg-card p-5">
        <p className="text-xs text-muted-foreground">The attendance policy could not be loaded.</p>
        <Button size="sm" variant="outline" onClick={() => void load()}>
          <RiRefreshLine className="mr-1.5 size-4" />
          Retry
        </Button>
      </section>
    );
  }

  const header = (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-sm font-semibold text-foreground">Attendance Policy</h2>
        <p className="text-xs text-muted-foreground">
          These rules are the only attendance rules. The reader caches this exact policy and
          applies it unchanged when it has no uplink.
        </p>
      </div>
      {mode === "edit" ? (
        <div className="flex items-center gap-2">
          <Badge variant="outline" size="sm" className="font-mono">
            v{version}
          </Badge>
          <Badge variant="outline" size="sm" className="font-mono text-[10px]">
            {fingerprint}
          </Badge>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Badge variant="outline" size="sm" className="font-mono">
            v{version}
          </Badge>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setMode("edit")}
            data-testid="attendly-policy-edit"
          >
            <RiEditLine className="mr-1.5 size-4" />
            {canManage ? "Edit" : "View"}
          </Button>
        </div>
      )}
    </div>
  );

  /** Reader-sync line: the post-save outcome when known, else loaded state. */
  const readerSync = syncOutcome ? (
    <SyncStatusLine
      outcome={syncOutcome}
      onRetry={() => void handleRetrySync()}
      retrying={syncing}
    />
  ) : boardState ? (
    <div
      className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-[11px] text-muted-foreground"
      data-testid="attendly-policy-board-state"
      data-online={boardState.online ? "true" : "false"}
      data-pending={boardState.pendingConfigSync ? "true" : "false"}
    >
      {boardStateLine(boardState)}
      {boardState.lastPublishedAt
        ? ` Last published ${new Date(boardState.lastPublishedAt).toLocaleString()}.`
        : ""}
    </div>
  ) : null;

  // --- Compact read view: heading + saved-policy summary + Edit -------------
  if (mode === "view") {
    return (
      <section
        className="space-y-3 rounded-2xl border border-border bg-card p-5"
        data-testid="attendly-policy-editor"
      >
        {header}
        <div
          className="space-y-1.5 rounded-xl border border-border/70 bg-muted/30 p-3.5 text-xs"
          data-testid="attendly-policy-summary"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{describePolicy(policy)}</span>
            <span className="text-[11px] text-muted-foreground">{policy.timezone}</span>
          </div>
          <p className="text-[11px] text-muted-foreground">{describePermissions(policy)}</p>
          <p className="text-[10px] text-muted-foreground">
            {history.length > 0
              ? `${history.length} saved version${history.length === 1 ? "" : "s"} retained for audit.`
              : "No earlier versions yet."}
            {summary ? ` · last saved v${summary.version}` : ""}
            {fingerprint ? ` · ${fingerprint}` : ""}
          </p>
          {readerSync}
        </div>
      </section>
    );
  }

  // --- Expanded editing form: main rules, Advanced behind a disclosure ------
  return (
    <section
      className="space-y-4 rounded-2xl border border-border bg-card p-5"
      data-testid="attendly-policy-editor"
    >
      {header}

      <div className="space-y-4" data-testid="attendly-policy-fields">
        {/* Main rules — everything an operator tunes day to day. */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Attendance mode" hint="Check-in only stops at the first tap.">
            <select
              className="h-9 w-full rounded-md border border-border bg-background px-2 text-xs"
              value={policy.attendanceMode}
              onChange={(e) =>
                set("attendanceMode", e.target.value as AttendlyPolicy["attendanceMode"])
              }
            >
              <option value="check_in_out">Check-in and check-out</option>
              <option value="check_in_only">Check-in only</option>
            </select>
          </Field>

          <Field label="Workspace timezone" hint="Used for every wall-clock decision.">
            <select
              className="h-9 w-full rounded-md border border-border bg-background px-2 text-xs"
              value={policy.timezone}
              onChange={(e) => set("timezone", e.target.value)}
            >
              {Array.from(new Set([policy.timezone, ...COMMON_TIMEZONES])).map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Check-in opens">
            <Input
              type="time"
              value={policy.checkInOpenTime}
              onChange={(e) => set("checkInOpenTime", e.target.value)}
            />
          </Field>
          <Field label="Check-in closes">
            <Input
              type="time"
              value={policy.checkInCloseTime}
              onChange={(e) => set("checkInCloseTime", e.target.value)}
            />
          </Field>
          <Field label="Shift starts" hint="Late is measured from here.">
            <Input
              type="time"
              value={policy.workStartTime}
              onChange={(e) => set("workStartTime", e.target.value)}
            />
          </Field>
          <Field label="Shift ends">
            <Input
              type="time"
              value={policy.workEndTime}
              onChange={(e) => set("workEndTime", e.target.value)}
            />
          </Field>
          <Field label="Check-out opens">
            <Input
              type="time"
              value={policy.checkOutOpenTime}
              onChange={(e) => set("checkOutOpenTime", e.target.value)}
            />
          </Field>
          <Field label="Check-out closes">
            <Input
              type="time"
              value={policy.checkOutCloseTime}
              onChange={(e) => set("checkOutCloseTime", e.target.value)}
            />
          </Field>
          <Field label="Late grace (minutes)" hint="A tap this soon after the start is on time.">
            <Input
              type="number"
              min={0}
              max={240}
              value={policy.lateGraceMinutes}
              onChange={(e) => set("lateGraceMinutes", Number(e.target.value))}
            />
          </Field>
        </div>

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <Toggle
            label="Allow late check-in"
            checked={policy.allowLateCheckIn}
            onChange={(v) => set("allowLateCheckIn", v)}
            testId="policy-allow-late"
          />
          <Toggle
            label="Allow early checkout"
            checked={policy.allowEarlyCheckout}
            onChange={(v) => set("allowEarlyCheckout", v)}
          />
          <Toggle
            label="Enforce working days"
            checked={policy.enforceWorkingDays}
            onChange={(v) => set("enforceWorkingDays", v)}
            testId="policy-enforce-working-days"
          />
        </div>

        {/* Day selector only matters — and only appears — when enforced. */}
        {policy.enforceWorkingDays ? (
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-foreground">Working days</div>
            <div className="flex flex-wrap gap-1.5">
              {DAY_LABELS.map((label, index) => {
                const selected = policy.workingDays.includes(index);
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={selected}
                    data-testid={`policy-day-${index}`}
                    className={cn(
                      "rounded-md border px-2.5 py-1 text-[11px] transition-colors",
                      selected
                        ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                        : "border-border bg-background text-muted-foreground"
                    )}
                    onClick={() => {
                      const next = selected
                        ? policy.workingDays.filter((d) => d !== index)
                        : [...policy.workingDays, index].sort();
                      set("workingDays", next);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Advanced — rarely-tuned knobs, still saved and enforced server-side. */}
        <div className="rounded-lg border border-border/70 bg-background/40">
          <button
            type="button"
            className="flex w-full items-center justify-between px-3 py-2 text-left text-[11px] font-medium text-foreground"
            onClick={() => setAdvancedOpen((open) => !open)}
            aria-expanded={advancedOpen}
            data-testid="attendly-policy-advanced-toggle"
          >
            Advanced settings
            <RiArrowDownSLine
              className={cn("size-4 text-muted-foreground transition-transform", advancedOpen && "rotate-180")}
            />
          </button>
          {advancedOpen ? (
            <div
              className="space-y-3 border-t border-border/70 p-3"
              data-testid="attendly-policy-advanced-fields"
            >
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Early checkout grace (minutes)">
                  <Input
                    type="number"
                    min={0}
                    max={240}
                    value={policy.earlyDepartureGraceMinutes}
                    onChange={(e) => set("earlyDepartureGraceMinutes", Number(e.target.value))}
                  />
                </Field>
                <Field
                  label="Duplicate scan window (seconds)"
                  hint="The same card within this window is ignored."
                >
                  <Input
                    type="number"
                    min={2}
                    max={300}
                    value={policy.scanDebounceSeconds}
                    onChange={(e) => set("scanDebounceSeconds", Number(e.target.value))}
                  />
                </Field>
              </div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                <Toggle
                  label="Allow check-in after close"
                  checked={policy.allowAfterHoursCheckIn}
                  onChange={(v) => set("allowAfterHoursCheckIn", v)}
                  testId="policy-allow-after-hours"
                />
                <Toggle
                  label="Allow checkout after close"
                  checked={policy.allowLateCheckout}
                  onChange={(v) => set("allowLateCheckout", v)}
                />
                <Toggle
                  label="Allow a second check-in after checkout"
                  checked={policy.allowRepeatCheckInAfterCheckout}
                  onChange={(v) => set("allowRepeatCheckInAfterCheckout", v)}
                />
              </div>
            </div>
          ) : null}
        </div>

        {!validation.ok ? (
          <ul
            className="space-y-0.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-destructive"
            data-testid="attendly-policy-validation"
          >
            {validation.errors.map((error) => (
              <li key={error}>• {error}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-border/70 pt-3">
        {readerSync}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[10px] text-muted-foreground">
            {history.length > 0
              ? `${history.length} saved version${history.length === 1 ? "" : "s"} retained for audit.`
              : "No earlier versions yet."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={handleCancel}
              disabled={saving}
              data-testid="attendly-policy-cancel"
            >
              <RiCloseLine className="mr-1.5 size-4" />
              Cancel
            </Button>
            {canManage ? (
              <Button
                size="sm"
                disabled={saving || !validation.ok}
                onClick={() => void handleSave()}
                data-testid="attendly-policy-save"
              >
                <RiCheckLine className="mr-1.5 size-4" />
                {saving ? "Saving…" : "Save Attendance Policy"}
              </Button>
            ) : (
              <span className="text-[10px] text-muted-foreground">
                Only an owner or administrator can change these rules.
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
