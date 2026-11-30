import { useEffect, useMemo, useState } from "react";
import { RiCheckLine, RiRefreshLine } from "@remixicon/react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "cn";

/**
 * Attendance policy editor for Attendly Settings.
 *
 * Every field here maps 1:1 onto a field the Worker stores and the firmware
 * caches, so there is no "hidden" decision left in the firmware: opening hours,
 * late threshold and grace, late/after-hours permission, checkout window and
 * early/late rules, repeat-scan handling, working days, timezone and the
 * rejected-scan behaviour all live in this one object.
 *
 * The save button reports the policy *version* the server assigned. A version
 * bump is what tells every reader to rebuild its cached policy, so seeing it
 * change is the operator's proof the boards will pick the new rules up.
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

export interface AttendlyPolicyResponse {
  policy: AttendlyPolicy;
  version: number;
  fingerprint: string;
  timezone: string;
  history?: Array<{ version: number; fingerprint: string; created_at: string }>;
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

export function AttendlyPolicyEditor({
  projectId,
  canManage,
}: {
  projectId: string;
  canManage: boolean;
}) {
  const [policy, setPolicy] = useState<AttendlyPolicy | null>(null);
  const [version, setVersion] = useState<number>(0);
  const [fingerprint, setFingerprint] = useState<string>("");
  const [history, setHistory] = useState<Array<{ version: number; created_at: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const res = await apiFetch<AttendlyPolicyResponse>(
        `/api/projects/${projectId}/attendly/policy`
      );
      setPolicy(res.policy);
      setVersion(res.version);
      setFingerprint(res.fingerprint);
      setHistory(res.history ?? []);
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
      const res = await apiFetch<AttendlyPolicyResponse>(
        `/api/projects/${projectId}/attendly/policy`,
        { method: "PUT", body: JSON.stringify(policy) }
      );
      setPolicy(res.policy);
      setVersion(res.version);
      setFingerprint(res.fingerprint);
      await load();
      toast.success(
        `Attendance policy saved as version ${res.version}. Connected readers pick it up on their next sync.`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the attendance policy.");
    } finally {
      setSaving(false);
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

  return (
    <section className="space-y-4 rounded-2xl border border-border bg-card p-5" data-testid="attendly-policy-editor">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Attendance Policy</h2>
          <p className="text-xs text-muted-foreground">
            These rules are the only attendance rules. The reader caches this exact policy and
            applies it unchanged when it has no uplink; every stored decision records the version
            below.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" size="sm" className="font-mono">
            v{version}
          </Badge>
          <Badge variant="outline" size="sm" className="font-mono text-[10px]">
            {fingerprint}
          </Badge>
        </div>
      </div>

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
        <Field label="Late grace (minutes)" hint="A tap this soon after the start is on time.">
          <Input
            type="number"
            min={0}
            max={240}
            value={policy.lateGraceMinutes}
            onChange={(e) => set("lateGraceMinutes", Number(e.target.value))}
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

        <Field label="Early checkout grace (minutes)">
          <Input
            type="number"
            min={0}
            max={240}
            value={policy.earlyDepartureGraceMinutes}
            onChange={(e) => set("earlyDepartureGraceMinutes", Number(e.target.value))}
          />
        </Field>
        <Field label="Minimum time between scans (minutes)" hint="Prevents accidental double check-out.">
          <Input
            type="number"
            min={0}
            max={480}
            value={policy.minCheckoutIntervalMinutes}
            onChange={(e) => set("minCheckoutIntervalMinutes", Number(e.target.value))}
          />
        </Field>
        <Field label="Duplicate scan window (seconds)" hint="The same card within this window is ignored.">
          <Input
            type="number"
            min={2}
            max={300}
            value={policy.scanDebounceSeconds}
            onChange={(e) => set("scanDebounceSeconds", Number(e.target.value))}
          />
        </Field>
        <Field label="Repeat check-in">
          <select
            className="h-9 w-full rounded-md border border-border bg-background px-2 text-xs"
            value={policy.repeatCheckInPolicy}
            onChange={(e) =>
              set("repeatCheckInPolicy", e.target.value as AttendlyPolicy["repeatCheckInPolicy"])
            }
          >
            <option value="ignore">Ignore silently</option>
            <option value="flag_duplicate">Record and flag as duplicate</option>
            <option value="reject">Reject with a message</option>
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
        <Field label="Rejected scan handling">
          <select
            className="h-9 w-full rounded-md border border-border bg-background px-2 text-xs"
            value={policy.rejectedScanBehavior}
            onChange={(e) =>
              set(
                "rejectedScanBehavior",
                e.target.value as AttendlyPolicy["rejectedScanBehavior"]
              )
            }
          >
            <option value="reject">Reject and do not record</option>
            <option value="record_and_flag">Record the tap and flag for review</option>
          </select>
        </Field>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Toggle
          label="Allow late check-in"
          checked={policy.allowLateCheckIn}
          onChange={(v) => set("allowLateCheckIn", v)}
          testId="policy-allow-late"
        />
        <Toggle
          label="Allow check-in after close"
          checked={policy.allowAfterHoursCheckIn}
          onChange={(v) => set("allowAfterHoursCheckIn", v)}
          testId="policy-allow-after-hours"
        />
        <Toggle
          label="Allow early checkout"
          checked={policy.allowEarlyCheckout}
          onChange={(v) => set("allowEarlyCheckout", v)}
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
        <Toggle
          label="Enforce working days"
          checked={policy.enforceWorkingDays}
          onChange={(v) => set("enforceWorkingDays", v)}
          testId="policy-enforce-working-days"
        />
      </div>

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

      {!validation.ok ? (
        <ul className="space-y-0.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
          {validation.errors.map((error) => (
            <li key={error}>• {error}</li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
        <p className="text-[10px] text-muted-foreground">
          {history.length > 0
            ? `${history.length} saved version${history.length === 1 ? "" : "s"} retained for audit.`
            : "No earlier versions yet."}
        </p>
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
    </section>
  );
}
