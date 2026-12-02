import {
  DEFAULT_ATTENDLY_POLICY,
  PROJECT_TEMPLATES,
  buildProjectBoardWiringPlan,
  evaluateBoardForProjectTemplate,
  getProjectTemplateBySlug,
  normalizeProjectPinConfig,
  computeAttendancePolicyFingerprint,
  normalizeRfidUid,
  resolveDefaultProjectPinMap,
  resolveLocalWallTime,
  sanitizeAttendlyPolicy,
  validateProjectPinAssignments,
  type AttendlyCardStatus,
  type AttendlyDailyStatus,
  type AttendlyDisplayType,
  type BoardProfileSpec,
  type GpioPinDefinition,
  type ProjectPinConfig,
} from "@homecoreos/shared";
import { Hono } from "hono";
import { z } from "zod";
import { recordActivity } from "../lib/audit";
import {
  findProjectBoardForAccount,
  issueBoardPairingCode,
  type PairingCodeOperation,
} from "../lib/board-pairing";
import { syncControllerConfigSnapshot } from "../lib/controller-config";
import { generateSixDigitPairingCode, sha256Hex } from "../lib/crypto";
import { completeEnrollmentAssociation } from "../lib/project-scan-processor";
import type { WorkerBindings } from "../config/env";
import type { CustomFetch, DbClient } from "../lib/db";
import { EmqxClient, buildControllerTopicPrefix, isEmqxConfigured } from "../lib/emqx";
import { makeRealtimeEvent, publishRealtimeEvents } from "../lib/realtime";
import { requireStaffRole, requireUserSession } from "../middleware/auth";
import { buildPdfTable } from "../lib/pdf-report";
import { startOtaForBoard } from "./firmware";
import type { AppEnv } from "../types/context";

const SEEDED_ATTENDLY_TEMPLATE_ID = "a11e0d11-7e00-4a11-8001-000000000001";

/**
 * Best-effort push that prompts the assigned reader to refresh its offline
 * authorization cache (policy + active users). Used whenever the *set of
 * authorized cards* changes outside the enrollment save flow — card status
 * changes, manual registration, user removal. Failures are swallowed: the
 * board's periodic bootstrap fetch (and reconnect fetch) still converges.
 */
async function syncProjectAuthorizationCache(
  db: DbClient,
  env: WorkerBindings,
  deps: { emqxFetch?: CustomFetch },
  accountId: string,
  projectId: string
): Promise<void> {
  try {
    const { data: proj } = await db
      .from("projects")
      .select("board_instance_id")
      .eq("id", projectId)
      .eq("account_id", accountId)
      .is("deleted_at", null)
      .maybeSingle();
    const boardId = (proj as { board_instance_id: string | null } | null)?.board_instance_id;
    if (!boardId) return;
    await syncControllerConfigSnapshot(db, env, deps, {
      accountId,
      boardInstanceId: boardId,
      reason: "explicit_sync",
    });
  } catch {
    // Best-effort only; see doc comment.
  }
}

interface DbBoardProfileRow {
  id: string;
  slug: string;
  manufacturer: string;
  model: string;
  revision: string;
  chip_family: BoardProfileSpec["chip_family"];
  chip_variant: string;
  flash_size_mb: number;
  psram_size_mb: number;
  usb_vid: string | null;
  usb_pid: string | null;
  description: string | null;
  catalog_category?: BoardProfileSpec["catalog_category"];
  series?: string | null;
  image_url?: string | null;
  pinout_image_url?: string | null;
  docs_url?: string | null;
  datasheet_url?: string | null;
  verification_status?: BoardProfileSpec["verification_status"];
  firmware_status?: BoardProfileSpec["firmware_status"];
  board_layout?: BoardProfileSpec["board_layout"];
  partition_scheme?: BoardProfileSpec["partition_scheme"];
  psram_mode?: BoardProfileSpec["psram_mode"];
  flash_mode?: BoardProfileSpec["flash_mode"];
  flash_freq?: BoardProfileSpec["flash_freq"];
  bootloader_offset?: string;
  ota_app_offset?: string;
  boot_button_gpio?: number | null;
  usb_interface?: string;
  supports_wifi?: boolean;
  supports_ble?: boolean;
  supports_ble_wifi_provisioning?: boolean;
  supports_ota_rollback?: boolean;
  firmware_compat_key?: string | null;
  connectivity_note?: string | null;
}

interface DbGpioDefRow {
  board_profile_id: string | null;
  pin: number;
  label: string;
  board_pin_name: string | null;
  header_side: string | null;
  header_position: number | null;
  board_note: string | null;
  capabilities: GpioPinDefinition["capabilities"];
  restrictions: GpioPinDefinition["restrictions"];
}

export interface StoredShiftDefinition {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  gracePeriodMinutes: number;
  earlyCheckoutMinutes: number;
  workingDays: number[];
  isDefault: boolean;
}

export interface StoredHolidayDefinition {
  id: string;
  holidayDate: string;
  name: string;
  isRecurringAnnual: boolean;
}

interface StoredProjectSettings extends Record<string, unknown> {
  description?: string;
  locationLabel?: string;
  workingDays?: number[];
  shifts?: StoredShiftDefinition[];
  holidays?: StoredHolidayDefinition[];
}

function extractWorkingDays(settings: Record<string, unknown> | null): number[] {
  const raw = settings?.workingDays;
  if (Array.isArray(raw)) {
    const valid = raw
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    if (valid.length > 0) return Array.from(new Set(valid)).sort((a, b) => a - b);
  }
  return [1, 2, 3, 4, 5];
}

function extractShifts(settings: Record<string, unknown> | null): StoredShiftDefinition[] {
  const raw = settings?.shifts;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw as StoredShiftDefinition[];
  }
  const policy = sanitizeAttendlyPolicy(settings);
  return [
    {
      id: "default-shift",
      name: "Standard Shift",
      startTime: policy.workStartTime,
      endTime: policy.workEndTime,
      gracePeriodMinutes: policy.lateGraceMinutes,
      earlyCheckoutMinutes: policy.earlyDepartureGraceMinutes,
      workingDays: extractWorkingDays(settings),
      isDefault: true,
    },
  ];
}

function extractHolidays(
  settings: Record<string, unknown> | null
): StoredHolidayDefinition[] {
  const raw = settings?.holidays;
  if (Array.isArray(raw)) {
    return raw as StoredHolidayDefinition[];
  }
  return [];
}

/**
 * Merges a settings patch into the stored settings and re-sanitises the policy.
 *
 * `policyVersion` is bumped by exactly one whenever the *behavioural* policy
 * changes, so every attendance decision can be stamped with the rules that
 * produced it, and so a board that has been offline knows whether the policy it
 * cached is still current. A patch that only touches e.g. a description does
 * not bump the version — the fingerprint comparison handles that.
 */
function mergeProjectSettings(
  prev: Record<string, unknown> | null,
  patch?: Record<string, unknown>
): StoredProjectSettings {
  const mergedRaw = {
    ...(prev ?? {}),
    ...(patch ?? {}),
  };
  const policy = sanitizeAttendlyPolicy(mergedRaw);
  const nextFingerprint = computeAttendancePolicyFingerprint(policy);
  const prevFingerprint = computeAttendancePolicyFingerprint(
    sanitizeAttendlyPolicy(prev ?? {})
  );
  const prevVersion =
    typeof (prev ?? {}).policyVersion === "number" ? Number((prev ?? {}).policyVersion) : 0;
  const policyVersion =
    prevVersion === 0
      ? 1
      : nextFingerprint === prevFingerprint
        ? prevVersion
        : prevVersion + 1;

  return {
    ...mergedRaw,
    ...policy,
    policyVersion,
    policyFingerprint: nextFingerprint,
    workingDays: extractWorkingDays(mergedRaw),
    shifts: extractShifts(mergedRaw),
    holidays: extractHolidays(mergedRaw),
  };
}

/** The workspace's current policy version (defaults to 1 for legacy rows). */
function currentPolicyVersion(settings: Record<string, unknown> | null | undefined): number {
  const raw = settings?.policyVersion;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}

/**
 * Records the policy a project is now governed by.
 *
 * Called on every settings merge. A no-op when the version did not move, so the
 * history table only ever contains real policy changes. This is what makes a
 * historical attendance row auditable after the workspace changes its rules.
 */
async function recordPolicyVersion(
  db: DbClient,
  params: {
    accountId: string;
    projectId: string;
    settings: Record<string, unknown>;
    changedBy: string | null;
  }
): Promise<void> {
  const version = currentPolicyVersion(params.settings);
  const policy = sanitizeAttendlyPolicy(params.settings);
  const fingerprint = computeAttendancePolicyFingerprint(policy);
  await db
    .from("project_attendance_policy_versions")
    .upsert(
      {
        account_id: params.accountId,
        project_id: params.projectId,
        version,
        fingerprint,
        policy,
        changed_by: params.changedBy,
      },
      { onConflict: "project_id,version", ignoreDuplicates: true }
    );
}

function hydrateBoardSpec(
  row: DbBoardProfileRow,
  gpioRows: DbGpioDefRow[]
): BoardProfileSpec {
  return {
    slug: row.slug,
    manufacturer: row.manufacturer,
    model: row.model,
    revision: row.revision,
    chip_family: row.chip_family,
    chip_variant: row.chip_variant,
    flash_size_mb: row.flash_size_mb,
    psram_size_mb: row.psram_size_mb,
    usb_vid: row.usb_vid ?? undefined,
    usb_pid: row.usb_pid ?? undefined,
    catalog_category: row.catalog_category,
    series: row.series ?? undefined,
    image_url: row.image_url ?? undefined,
    pinout_image_url: row.pinout_image_url ?? undefined,
    docs_url: row.docs_url ?? undefined,
    datasheet_url: row.datasheet_url ?? undefined,
    verification_status: row.verification_status,
    firmware_status: row.firmware_status,
    board_layout: row.board_layout,
    partition_scheme: row.partition_scheme,
    psram_mode: row.psram_mode,
    flash_mode: row.flash_mode,
    flash_freq: row.flash_freq,
    bootloader_offset: row.bootloader_offset,
    ota_app_offset: row.ota_app_offset,
    boot_button_gpio: row.boot_button_gpio,
    usb_interface: row.usb_interface,
    supports_wifi: row.supports_wifi,
    supports_ble: row.supports_ble,
    supports_ble_wifi_provisioning: row.supports_ble_wifi_provisioning,
    supports_ota_rollback: row.supports_ota_rollback,
    firmware_compat_key: row.firmware_compat_key,
    connectivity_note: row.connectivity_note,
    gpio_definitions: gpioRows
      .slice()
      .sort((a, b) => a.pin - b.pin)
      .map((g) => ({
        pin: g.pin,
        label: g.label,
        board_pin_name: g.board_pin_name ?? undefined,
        header_side:
          g.header_side === "left" || g.header_side === "right" ? g.header_side : null,
        header_position: g.header_position ?? undefined,
        board_note: g.board_note ?? undefined,
        capabilities: g.capabilities,
        restrictions: g.restrictions,
      })),
  };
}

async function loadCatalogBoardSpecs(
  db: DbClient,
  boardProfileIds?: string[]
): Promise<Array<{ id: string; spec: BoardProfileSpec }>> {
  let profileQuery = db
    .from("board_profiles")
    .select("*")
    .eq("is_available", true)
    .is("deleted_at", null)
    .order("manufacturer", { ascending: true })
    .order("model", { ascending: true });

  if (boardProfileIds && boardProfileIds.length > 0) {
    profileQuery = profileQuery.in("id", boardProfileIds);
  }

  const { data: profiles } = await profileQuery;
  const rows = (profiles ?? []) as DbBoardProfileRow[];
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  const { data: gpios } = await db
    .from("board_gpio_definitions")
    .select(
      "board_profile_id,pin,label,board_pin_name,header_side,header_position,board_note,capabilities,restrictions"
    )
    .in("board_profile_id", ids);

  const gpioByProfile = new Map<string, DbGpioDefRow[]>();
  for (const g of (gpios ?? []) as DbGpioDefRow[]) {
    if (!g.board_profile_id) continue;
    const list = gpioByProfile.get(g.board_profile_id) ?? [];
    list.push(g);
    gpioByProfile.set(g.board_profile_id, list);
  }

  return rows.map((r) => ({
    id: r.id,
    spec: hydrateBoardSpec(r, gpioByProfile.get(r.id) ?? []),
  }));
}

async function resolveDefaultHomeId(db: DbClient, accountId: string): Promise<string | null> {
  const { data } = await db
    .from("homes")
    .select("id")
    .eq("account_id", accountId)
    .is("deleted_at", null)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return (data as { id?: string } | null)?.id ?? null;
}

async function resolveTemplateDbId(db: DbClient, slug: string): Promise<string> {
  const { data } = await db
    .from("project_templates")
    .select("id")
    .eq("slug", slug)
    .maybeSingle();
  return (data as { id?: string } | null)?.id ?? SEEDED_ATTENDLY_TEMPLATE_ID;
}

function escapeCsvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const displayTypeEnum = z.enum(["none", "ssd1306_oled", "hd44780_i2c"]);

const pinConfigSchema = z.record(
  z.string().min(1).max(48),
  z.union([z.number().int().min(0).max(54), z.null()])
);

const checklistSchema = z.record(
  z.string().min(1).max(64),
  z.union([z.boolean(), z.enum(["pending", "available", "purchased"])])
);

const createProjectSchema = z.object({
  templateSlug: z.string().trim().min(1).max(64).default("attendly"),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional().default(""),
  locationLabel: z.string().trim().max(120).optional().default(""),
  timezone: z.string().trim().min(1).max(80).optional().default("UTC"),
  boardProfileId: z.string().uuid().optional(),
  displayType: displayTypeEnum.optional().default("none"),
});

const wizardPatchSchema = z.object({
  setupStep: z.number().int().min(1).max(7).optional(),
  wizardStep: z.number().int().min(1).max(7).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  locationLabel: z.string().trim().max(120).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  boardProfileId: z.string().uuid().optional(),
  displayType: displayTypeEnum.optional(),
  pinConfig: pinConfigSchema.optional(),
  componentChecklist: checklistSchema.optional(),
  assemblyChecklist: checklistSchema.optional(),
  firmwareInstallMethod: z.enum(["usb_webserial", "preinstalled", "ota"]).optional(),
  firmwareInstallStatus: z.enum(["pending", "flashing", "installed", "failed"]).optional(),
  installedFirmwareVersion: z.string().trim().max(64).nullable().optional(),
  settings: z.record(z.unknown()).optional(),
});

const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  locationLabel: z.string().trim().max(120).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["setup_in_progress", "active", "paused"]).optional(),
  displayType: displayTypeEnum.optional(),
  pinConfig: pinConfigSchema.optional(),
  settings: z.record(z.unknown()).optional(),
});

const replaceBoardStartSchema = z.object({
  newBoardProfileId: z.string().uuid(),
  boardName: z.string().trim().min(1).max(120).optional(),
  displayType: displayTypeEnum.optional(),
  pinConfig: pinConfigSchema.optional(),
  reason: z.string().trim().max(300).optional(),
});

const employeeCreateSchema = z.object({
  employeeCode: z.string().trim().min(1).max(40),
  fullName: z.string().trim().min(1).max(120),
  department: z.string().trim().min(1).max(80).default("General"),
  designation: z.string().trim().max(80).optional(),
  roleTitle: z.string().trim().max(80).optional(),
  email: z.string().trim().max(160).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  status: z.enum(["active", "inactive"]).default("active"),
  notes: z.string().trim().max(500).default(""),
});

const employeePatchSchema = employeeCreateSchema.partial();

const enrollStartSchema = z.object({
  /**
   * Optional pre-selected user. The final live-enrollment workflow starts
   * *without* one: the board only reports the tapped UID, and the operator
   * associates it with a user after the server answers "Card Detected". A
   * session created with `employeeId` keeps the legacy bind-on-tap behaviour
   * for API clients that still send it.
   */
  employeeId: z.string().uuid().optional(),
  replaceCardId: z.string().uuid().optional(),
  cardLabel: z.string().trim().max(80).optional(),
});

/** Associates the UID a live-enrollment session detected with a real user. */
const enrollAssociateSchema = z.object({
  employeeId: z.string().uuid(),
  cardLabel: z.string().trim().max(80).optional(),
});

const manualCardSchema = z.object({
  employeeId: z.string().uuid().nullable().optional(),
  cardUid: z.string().trim().min(4).max(64),
  cardLabel: z.string().trim().max(80).optional(),
  cardTech: z
    .enum(["iso14443a_uid", "mifare_classic_uid", "ntag_uid", "desfire_aes_future"])
    .default("iso14443a_uid"),
  replaceCardId: z.string().uuid().optional(),
});

const cardPatchSchema = z
  .object({
    employeeId: z.string().uuid().nullable().optional(),
    cardLabel: z.string().trim().max(80).optional(),
    /**
     * `inactive` is the dashboard's word for `deactivated` and is accepted as
     * an alias. Every other value is rejected, exactly as before.
     */
    status: z.enum(["active", "deactivated", "inactive", "lost"]).optional(),
    /**
     * The card's stable database id. Optional because the id is also the path
     * parameter; when both are present they must agree, which catches a client
     * that mixed up `card.id` and `card.card_uid`.
     */
    cardId: z.string().uuid().optional(),
    action: z.enum(["activate", "deactivate"]).optional(),
  })
  .transform((value) => {
    const status =
      value.action === "deactivate"
        ? ("deactivated" as const)
        : value.action === "activate"
          ? ("active" as const)
          : value.status === "inactive"
            ? ("deactivated" as const)
            : value.status;
    return { ...value, status };
  });

/** Fields a workspace owner may set on the attendance policy. */
const attendlyPolicyPatchSchema = z
  .object({
    attendanceMode: z.enum(["check_in_out", "check_in_only"]).optional(),
    checkInOpenTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    checkInCloseTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    workStartTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    workEndTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    lateGraceMinutes: z.number().int().min(0).max(240).optional(),
    allowLateCheckIn: z.boolean().optional(),
    allowAfterHoursCheckIn: z.boolean().optional(),
    checkOutOpenTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    checkOutCloseTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    earlyDepartureGraceMinutes: z.number().int().min(0).max(240).optional(),
    allowEarlyCheckout: z.boolean().optional(),
    allowLateCheckout: z.boolean().optional(),
    minCheckoutIntervalMinutes: z.number().int().min(0).max(480).optional(),
    scanDebounceSeconds: z.number().int().min(2).max(300).optional(),
    repeatCheckInPolicy: z.enum(["ignore", "flag_duplicate", "reject"]).optional(),
    allowRepeatCheckInAfterCheckout: z.boolean().optional(),
    workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    enforceWorkingDays: z.boolean().optional(),
    rejectedScanBehavior: z.enum(["reject", "record_and_flag"]).optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const manualAdjustSchema = z.object({
  employeeId: z.string().uuid(),
  attendanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(["present", "late", "checked_out", "absent"]),
  firstCheckInAt: z.string().datetime().nullable().optional(),
  lastCheckOutAt: z.string().datetime().nullable().optional(),
  lateMinutes: z.number().int().min(0).max(1440).optional(),
  workedMinutes: z.number().int().min(0).max(1440).optional(),
  reason: z.string().trim().min(3).max(500),
});

const shiftCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
  gracePeriodMinutes: z.number().int().min(0).max(240).default(15),
  earlyCheckoutMinutes: z.number().int().min(0).max(240).default(15),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  isDefault: z.boolean().default(false),
});

const holidayCreateSchema = z.object({
  holidayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  name: z.string().trim().min(1).max(120),
  isRecurringAnnual: z.boolean().default(false),
});

function enumerateIsoDates(fromDate: string, toDate: string, maxDays = 93): string[] {
  const start = new Date(`${fromDate}T00:00:00.000Z`);
  const end = new Date(`${toDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return [fromDate];
  }
  const out: string[] = [];
  const cursor = new Date(start);
  while (cursor <= end && out.length < maxDays) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/** Strips characters that break PostgREST `.or` / `ilike` filter grammar. */
function explorerSearchText(q: string): string {
  return q.replace(/[%,()\\]/g, " ").trim().slice(0, 64);
}

interface ExplorerEmployee {
  id: string;
  full_name: string;
  employee_code: string;
  department: string | null;
  designation: string | null;
  status: string;
}

/**
 * Explorer row status: the four stored daily statuses plus the two
 * calendar-only display values for non-working days (rows that exist so the
 * report covers every date in the range, never written to the database).
 */
type ExplorerStatus = AttendlyDailyStatus | "weekend" | "holiday";

interface AttendanceExplorerRow {
  id: string;
  date: string;
  employee_id: string;
  employee_name: string;
  employee_code: string;
  department: string;
  status: ExplorerStatus;
  first_check_in_at: string | null;
  last_check_out_at: string | null;
  late_minutes: number;
  worked_minutes: number;
  scan_count: number;
  /** Present/late with no checkout yet on a day that has already ended. */
  incomplete: boolean;
  /** Row was synthesised because no record exists (absent / non-working). */
  synthesized: boolean;
  notes: string | null;
}

/**
 * Resolves one page (or a single employee) for the Attendance Explorer:
 * server-side name/code/department/card search with an exact total, so the
 * browser only ever receives the employees it is displaying — never the
 * full roster. Used by `/attendly/explorer`, the search suggester, and the
 * individual summary.
 */
async function queryExplorerEmployees(opts: {
  db: DbClient;
  accountId: string;
  projectId: string;
  q?: string;
  employeeId?: string;
  limit: number;
  offset: number;
}): Promise<{ employees: ExplorerEmployee[]; total: number }> {
  const { db, accountId, projectId, q = "", employeeId } = opts;
  const select = "id,full_name,employee_code,department,designation,status";

  if (employeeId) {
    const { data } = await db
      .from("project_employees")
      .select(select)
      .eq("id", employeeId)
      .eq("project_id", projectId)
      .eq("account_id", accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!data) return { employees: [], total: 0 };
    return { employees: [data as ExplorerEmployee], total: 1 };
  }

  const text = explorerSearchText(q);
  let cardEmployeeIds: string[] = [];
  if (text) {
    const { data: cardRows } = await db
      .from("project_rfid_cards")
      .select("employee_id")
      .eq("project_id", projectId)
      .eq("account_id", accountId)
      .ilike("card_uid", `%${text}%`)
      .not("employee_id", "is", null)
      .limit(100);
    cardEmployeeIds = [
      ...new Set((cardRows ?? []).map((r) => String(r.employee_id)).filter(Boolean)),
    ];
  }

  let query = db
    .from("project_employees")
    .select(select, { count: "exact" })
    .eq("project_id", projectId)
    .eq("account_id", accountId)
    .is("deleted_at", null)
    .order("full_name", { ascending: true })
    .range(opts.offset, opts.offset + opts.limit - 1);

  if (text) {
    const orParts = [
      `full_name.ilike.%${text}%`,
      `employee_code.ilike.%${text}%`,
      `department.ilike.%${text}%`,
      `designation.ilike.%${text}%`,
    ];
    if (cardEmployeeIds.length > 0) {
      orParts.push(`id.in.(${cardEmployeeIds.join(",")})`);
    }
    query = query.or(orParts.join(","));
  }

  const { data, error, count } = await query;
  if (error) throw error;
  return {
    employees: (data ?? []) as ExplorerEmployee[],
    total: Number(count ?? 0),
  };
}

/**
 * Synthesises per-date attendance rows for a bounded set of employees using
 * the same rules as the legacy `/attendly/records` endpoint (working days,
 * holidays, shift-start lateness) plus an explicit `incomplete` flag for
 * check-ins that never received a matching checkout on a finished day.
 */
async function buildAttendanceExplorerRows(opts: {
  db: DbClient;
  projectId: string;
  employees: ExplorerEmployee[];
  fromDate: string;
  toDate: string;
  timezone: string;
  policy: Record<string, unknown> | null;
  todayKey: string;
}): Promise<AttendanceExplorerRow[]> {
  const { db, projectId, employees, fromDate, toDate, timezone, policy, todayKey } = opts;
  if (employees.length === 0) return [];

  const workingDays = extractWorkingDays(policy);
  const holidays = extractHolidays(policy);

  const { data: recordsRes, error: recordsErr } = await db
    .from("project_attendance_records")
    .select("*")
    .eq("project_id", projectId)
    .in(
      "employee_id",
      employees.map((e) => e.id)
    )
    .gte("attendance_date", fromDate)
    .lte("attendance_date", toDate)
    .order("attendance_date", { ascending: false });
  if (recordsErr) throw recordsErr;
  const recs = (recordsRes ?? []) as Array<Record<string, unknown>>;

  // Newest date first, matching the legacy /attendly/records ordering.
  const dates = enumerateIsoDates(fromDate, toDate);
  const rows: AttendanceExplorerRow[] = [];

  for (const dateStr of [...dates].reverse()) {
    const dow = resolveLocalWallTime(
      new Date(`${dateStr}T12:00:00.000Z`),
      timezone
    ).isoWeekday;
    const isWorkingDay = workingDays.length === 0 || workingDays.includes(dow);
    const isHoliday = holidays.some((h) => h.holidayDate === dateStr);

    for (const emp of employees) {
      const rec = recs.find(
        (r) =>
          String(r.employee_id) === emp.id &&
          String(r.attendance_date ?? r.date) === dateStr
      );

      const firstIn = rec
        ? ((rec.first_check_in_at as string | null) ??
          (rec.firstCheckInAt as string | null) ??
          null)
        : null;
      const lastOut = rec
        ? ((rec.last_check_out_at as string | null) ??
          (rec.lastCheckOutAt as string | null) ??
          null)
        : null;
      const scanned = Boolean(firstIn || lastOut);
      const rawStatus = String(rec?.status ?? "absent") as AttendlyDailyStatus;
      const isPastDay = dateStr < todayKey;
      const incomplete =
        Boolean(rec) &&
        isPastDay &&
        (rawStatus === "present" || rawStatus === "late") &&
        !lastOut;

      // A record always wins (a worked holiday/weekend keeps its real
      // status); only record-less dates fall back to the calendar.
      let status: ExplorerStatus;
      if (rec) {
        status = rawStatus;
      } else if (isHoliday) {
        status = "holiday";
      } else if (!isWorkingDay) {
        status = "weekend";
      } else {
        status = "absent";
      }

      const recordId = rec ? String(rec.id ?? `${emp.id}-${dateStr}`) : `${emp.id}-${dateStr}`;
      rows.push({
        id: recordId,
        date: dateStr,
        employee_id: emp.id,
        employee_name: emp.full_name,
        employee_code: emp.employee_code,
        department: emp.department ?? "",
        status,
        first_check_in_at: firstIn,
        last_check_out_at: lastOut,
        late_minutes: Number(rec?.late_minutes ?? 0) || 0,
        worked_minutes: Number(rec?.worked_minutes ?? 0) || 0,
        scan_count: Number(rec?.scan_count ?? (scanned ? 1 : 0)) || 0,
        incomplete,
        synthesized: !rec,
        notes: rec ? ((rec.notes as string | null) ?? null) : null,
      });
    }
  }

  return rows;
}

/**
 * Row-level status filter for the Attendance Explorer. `incomplete` is the
 * derived "checked in but never checked out on a finished day" flag — it is
 * never a stored status, so it must be matched from the flag itself.
 */
function explorerRowMatchesStatus(
  row: AttendanceExplorerRow,
  filter: string
): boolean {
  switch (filter) {
    case "on_time":
      return (
        !row.incomplete &&
        (row.status === "present" || row.status === "checked_out") &&
        row.late_minutes === 0
      );
    case "late":
      return row.status === "late" || row.late_minutes > 0;
    case "absent":
      return row.status === "absent";
    case "incomplete":
      return row.incomplete;
    default:
      return true;
  }
}

/**
 * Clears a project link that points at a board the project no longer owns.
 *
 * Used when an old build stored an ordinary controller ID on `projects`: the
 * link is dropped so the next pairing-code request allocates the project's own
 * `board_purpose = "project"` record instead of pairing onto a smart-home board.
 * The board itself is never deleted or modified.
 */
async function releaseProjectBoardLink(
  db: DbClient,
  accountId: string,
  projectId: string
): Promise<void> {
  await db
    .from("projects")
    .update({ board_instance_id: null, pending_replacement_board_id: null })
    .eq("id", projectId)
    .eq("account_id", accountId);
}

export function createProjectRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", requireUserSession());

  /**
   * GET /api/projects/templates
   * Lists all Project templates (starting with Attendly) + compatible ESP32 boards.
   */
  app.get("/templates", async (c) => {
    const db = c.get("db");
    const boards = await loadCatalogBoardSpecs(db);

    const templates = PROJECT_TEMPLATES.map((tpl) => {
      const evaluated = boards.map(({ id, spec }) => {
        const compat = evaluateBoardForProjectTemplate(spec, tpl);
        return {
          boardProfileId: id,
          slug: spec.slug,
          manufacturer: spec.manufacturer,
          model: spec.model,
          revision: spec.revision,
          chipFamily: spec.chip_family,
          chipVariant: spec.chip_variant,
          flashSizeMb: spec.flash_size_mb,
          psramSizeMb: spec.psram_size_mb,
          supportsBleWifiProvisioning: spec.supports_ble_wifi_provisioning ?? false,
          usbInterface: spec.usb_interface ?? "USB",
          compatible: compat.compatible,
          tier: compat.tier,
          supportsOptionalDisplay: compat.supportsOptionalDisplay,
          reasons: compat.reasons,
          warnings: compat.warnings,
          safePinCount: compat.safePinCount,
          defaultPins: compat.defaultPins,
          defaultPinsWithDisplay: compat.defaultPinsWithDisplay,
        };
      });

      return {
        ...tpl,
        compatibleBoardCount: evaluated.filter((b) => b.compatible).length,
        compatibleBoards: evaluated.filter((b) => b.compatible),
        incompatibleBoards: evaluated.filter((b) => !b.compatible),
      };
    });

    return c.json({ templates });
  });

  /**
   * GET /api/projects/templates/:slug
   * Full template detail + compatible board profiles (including SVG specs) + published HomecoreOS-Access releases.
   */
  app.get("/templates/:slug", async (c) => {
    const slug = c.req.param("slug");
    const template = getProjectTemplateBySlug(slug);
    if (!template) {
      return c.json({ error: `Project template "${slug}" not found.` }, 404);
    }

    const db = c.get("db");
    const [boards, releasesRes] = await Promise.all([
      loadCatalogBoardSpecs(db),
      db
        .from("firmware_releases")
        .select(
          "id,name,version,channel,chip_family,firmware_family,project_template_slug,target_board_slug,compatible_board_slugs,ota_available,usb_available,published_at"
        )
        .eq("status", "published")
        .eq("firmware_family", template.firmware.firmwareFamily)
        .is("deleted_at", null)
        .order("published_at", { ascending: false }),
    ]);

    const evaluatedBoards = boards.map(({ id, spec }) => {
      const compat = evaluateBoardForProjectTemplate(spec, template);
      return {
        boardProfileId: id,
        boardSpec: spec,
        compatible: compat.compatible,
        tier: compat.tier,
        supportsOptionalDisplay: compat.supportsOptionalDisplay,
        reasons: compat.reasons,
        warnings: compat.warnings,
        safePinCount: compat.safePinCount,
        defaultPins: compat.defaultPins,
        defaultPinsWithDisplay: compat.defaultPinsWithDisplay,
      };
    });

    return c.json({
      template,
      compatibleBoards: evaluatedBoards.filter((b) => b.compatible),
      incompatibleBoards: evaluatedBoards.filter((b) => !b.compatible),
      firmwareReleases: releasesRes.data ?? [],
    });
  });

  /**
   * GET /api/projects
   * Lists all installed & in-progress projects in this account with live board status & today's KPIs.
   */
  app.get("/", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");

    const { data: projectRows } = await db
      .from("projects")
      .select("*")
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false });

    const projects = (projectRows ?? []) as Array<Record<string, unknown>>;
    if (projects.length === 0) {
      return c.json({ projects: [] });
    }

    const projectIds = projects.map((p) => String(p.id));
    const boardIds = Array.from(
      new Set(
        projects
          .flatMap((p) => [
            p.board_instance_id as string | null,
            p.pending_replacement_board_id as string | null,
          ])
          .filter((v): v is string => Boolean(v))
      )
    );

    const [boardsRes, empsRes, cardsRes] = await Promise.all([
      boardIds.length > 0
        ? db
            .from("board_instances")
            .select(
              "id,name,board_model,board_profile_id,chip_variant,status,pairing_status,wifi_connected,mqtt_connected,wifi_rssi,firmware_version,reported_firmware_family,last_communication_at,last_heartbeat_at"
            )
            .in("id", boardIds)
        : Promise.resolve({ data: [] }),
      db
        .from("project_employees")
        .select("id,project_id,status")
        .in("project_id", projectIds)
        .is("deleted_at", null),
      db
        .from("project_rfid_cards")
        .select("id,project_id,status")
        .in("project_id", projectIds)
        .is("deleted_at", null),
    ]);

    const boardMap = new Map<string, Record<string, unknown>>();
    for (const b of (boardsRes.data ?? []) as Array<Record<string, unknown>>) {
      boardMap.set(String(b.id), b);
    }

    const now = new Date();
    const todayDates = Array.from(
      new Set(
        projects.map((p) => resolveLocalWallTime(now, String(p.timezone || "UTC")).dateKey)
      )
    );

    const { data: todayRecs } = await db
      .from("project_attendance_records")
      .select("project_id,attendance_date,status")
      .in("project_id", projectIds)
      .in("attendance_date", todayDates);

    const activeEmpCountByProj = new Map<string, number>();
    for (const e of (empsRes.data ?? []) as Array<{ project_id: string; status: string }>) {
      if (e.status === "active") {
        activeEmpCountByProj.set(
          e.project_id,
          (activeEmpCountByProj.get(e.project_id) ?? 0) + 1
        );
      }
    }

    const activeCardCountByProj = new Map<string, number>();
    for (const card of (cardsRes.data ?? []) as Array<{
      project_id: string;
      status: string;
    }>) {
      if (card.status === "active") {
        activeCardCountByProj.set(
          card.project_id,
          (activeCardCountByProj.get(card.project_id) ?? 0) + 1
        );
      }
    }

    const enriched = projects.map((p) => {
      const pid = String(p.id);
      const localToday = resolveLocalWallTime(now, String(p.timezone || "UTC")).dateKey;
      const projRecs = ((todayRecs ?? []) as Array<{
        project_id: string;
        attendance_date: string;
        status: string;
      }>).filter((r) => r.project_id === pid && r.attendance_date === localToday);

      const presentToday = projRecs.filter(
        (r) => r.status === "present" || r.status === "late" || r.status === "checked_out"
      ).length;
      const lateToday = projRecs.filter((r) => r.status === "late").length;
      const checkedOutToday = projRecs.filter((r) => r.status === "checked_out").length;
      const totalStaff = activeEmpCountByProj.get(pid) ?? 0;

      const template = getProjectTemplateBySlug(String(p.template_slug || "attendly"));
      return {
        ...p,
        pin_config: normalizeProjectPinConfig(
          (p.pin_config as ProjectPinConfig | null) ?? null,
          template
        ),
        template,
        board: p.board_instance_id
          ? boardMap.get(String(p.board_instance_id)) ?? null
          : null,
        pendingReplacementBoard: p.pending_replacement_board_id
          ? boardMap.get(String(p.pending_replacement_board_id)) ?? null
          : null,
        metrics: {
          activeEmployees: totalStaff,
          activeCards: activeCardCountByProj.get(pid) ?? 0,
          presentToday,
          lateToday,
          checkedOutToday,
          absentToday: Math.max(0, totalStaff - presentToday),
          localDate: localToday,
        },
      };
    });

    return c.json({ projects: enriched });
  });

  /**
   * POST /api/projects
   * Creates a new project installation draft (`setup_in_progress`, Step 1/2/3).
   */
  app.post("/", requireStaffRole("owner", "administrator"), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid project creation request.", details: parsed.error.flatten() },
        400
      );
    }

    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const input = parsed.data;

    const template = getProjectTemplateBySlug(input.templateSlug);
    if (!template) {
      return c.json(
        { error: `Project template "${input.templateSlug}" does not exist.` },
        404
      );
    }

    const [homeId, templateDbId] = await Promise.all([
      resolveDefaultHomeId(db, auth.accountId),
      resolveTemplateDbId(db, template.slug),
    ]);
    if (!homeId) {
      return c.json({ error: "Account requires an active Home workspace first." }, 400);
    }

    let boardInstanceId: string | null = null;
    let selectedBoardProfileId: string | null = null;
    let selectedBoardSlug: string | null = null;
    let pinConfig: ProjectPinConfig = {};

    if (input.boardProfileId) {
      const loaded = await loadCatalogBoardSpecs(db, [input.boardProfileId]);
      const chosen = loaded[0];
      if (!chosen) {
        return c.json({ error: "Selected ESP32 board profile not found." }, 404);
      }

      const compat = evaluateBoardForProjectTemplate(chosen.spec, template);
      if (!compat.compatible) {
        return c.json(
          {
            error:
              compat.reasons[0] ??
              `${chosen.spec.model} is not compatible with ${template.name}.`,
            reasons: compat.reasons,
          },
          400
        );
      }

      selectedBoardProfileId = chosen.id;
      selectedBoardSlug = chosen.spec.slug;
      pinConfig = resolveDefaultProjectPinMap(chosen.spec, template, {
        includeOptionalDisplay: input.displayType !== "none",
      });

      const { data: createdBoard, error: boardErr } = await db
        .from("board_instances")
        .insert({
          account_id: auth.accountId,
          home_id: homeId,
          board_profile_id: chosen.id,
          name: `${input.name} Reader`,
          board_model: `${chosen.spec.manufacturer} ${chosen.spec.model}`,
          chip_variant: chosen.spec.chip_variant,
          flash_size_mb: chosen.spec.flash_size_mb,
          psram_size_mb: chosen.spec.psram_size_mb,
          board_role: "controller",
          board_purpose: "project",
          reported_firmware_family: template.firmware.firmwareFamily,
          status: "pending",
          pairing_status: "pending",
        })
        .select("id")
        .single();

      if (boardErr || !createdBoard) {
        return c.json(
          { error: boardErr?.message ?? "Failed to create dedicated project board slot." },
          500
        );
      }
      boardInstanceId = (createdBoard as { id: string }).id;
    }

    const nowIso = new Date().toISOString();
    const initialSettings = mergeProjectSettings(
      { ...DEFAULT_ATTENDLY_POLICY },
      {
        description: input.description,
        locationLabel: input.locationLabel,
      }
    );

    const { data: project, error: projErr } = await db
      .from("projects")
      .insert({
        account_id: auth.accountId,
        home_id: homeId,
        template_id: templateDbId,
        template_slug: template.slug,
        name: input.name,
        status: "setup_in_progress",
        setup_step: selectedBoardProfileId ? 3 : 1,
        selected_board_profile_id: selectedBoardProfileId,
        selected_board_slug: selectedBoardSlug,
        board_instance_id: boardInstanceId,
        display_type: input.displayType,
        pin_config: pinConfig,
        timezone: input.timezone,
        settings: initialSettings,
        created_by: auth.userId,
        last_activity_at: nowIso,
      })
      .select("*")
      .single();

    if (projErr || !project) {
      return c.json({ error: projErr?.message ?? "Failed to create project." }, 500);
    }

    const projectId = String((project as { id: string }).id);

    await Promise.all([
      boardInstanceId
        ? db.from("project_board_assignments").insert({
            account_id: auth.accountId,
            project_id: projectId,
            board_instance_id: boardInstanceId,
            board_profile_id: selectedBoardProfileId,
            board_slug: selectedBoardSlug,
            status: "provisioning",
            assigned_by: auth.userId,
          })
        : Promise.resolve(null),
      db.from("project_events").insert({
        account_id: auth.accountId,
        project_id: projectId,
        board_instance_id: boardInstanceId,
        actor_user_id: auth.userId,
        category: "lifecycle",
        action: "project.created",
        severity: "info",
        summary: `Started ${template.name} project "${input.name}".`,
        metadata: { templateSlug: template.slug, boardProfileId: selectedBoardProfileId },
      }),
      recordActivity(db, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        boardInstanceId,
        category: "project",
        action: "project.created",
        summary: `Created ${template.name} project "${input.name}"`,
      }),
    ]);

    await publishRealtimeEvents(c.env ?? {}, c.get("deps") ?? {}, auth.accountId, [
      makeRealtimeEvent(
        "project",
        "created",
        projectId,
        {
          name: input.name,
          status: "setup_in_progress",
          boardInstanceId,
        },
        "confirmed",
        nowIso
      ),
    ]);

    return c.json({ project }, 201);
  });

  /**
   * GET /api/projects/:projectId
   * Full project detail including board, vector SVG spec, validated wiring plan, & recent events.
   */
  app.get("/:projectId", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("*")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();

    if (!projRow) {
      return c.json({ error: "Project not found." }, 404);
    }

    const p = projRow as Record<string, unknown>;
    const template =
      getProjectTemplateBySlug(String(p.template_slug || "attendly")) ??
      PROJECT_TEMPLATES[0]!;

    const boardIds = [
      p.board_instance_id as string | null,
      p.pending_replacement_board_id as string | null,
    ].filter((v): v is string => Boolean(v));

    const [boardsRes, eventsRes, assignmentsRes] = await Promise.all([
      boardIds.length > 0
        ? db.from("board_instances").select("*").in("id", boardIds)
        : Promise.resolve({ data: [] }),
      db
        .from("project_events")
        .select("*")
        .eq("project_id", projectId)
        .order("created_at", { ascending: false })
        .limit(30),
      db
        .from("project_board_assignments")
        .select("*")
        .eq("project_id", projectId)
        .order("assigned_at", { ascending: false })
        .limit(10),
    ]);

    const boardRows = (boardsRes.data ?? []) as Array<Record<string, unknown>>;
    const primaryBoard =
      boardRows.find((b) => String(b.id) === String(p.board_instance_id)) ?? null;
    const replacementBoard =
      boardRows.find((b) => String(b.id) === String(p.pending_replacement_board_id)) ??
      null;

    const profileIds = Array.from(
      new Set(
        [
          p.selected_board_profile_id as string | null,
          primaryBoard?.board_profile_id as string | null,
          replacementBoard?.board_profile_id as string | null,
        ].filter((v): v is string => Boolean(v))
      )
    );

    const loadedSpecs =
      profileIds.length > 0 ? await loadCatalogBoardSpecs(db, profileIds) : [];
    const specMap = new Map(loadedSpecs.map((item) => [item.id, item.spec]));

    const activeProfileId =
      (p.selected_board_profile_id as string | null) ??
      (primaryBoard?.board_profile_id as string | null) ??
      null;
    const activeSpec = activeProfileId ? specMap.get(activeProfileId) ?? null : null;
    const replacementSpec = replacementBoard?.board_profile_id
      ? specMap.get(String(replacementBoard.board_profile_id)) ?? null
      : null;

    const displayType: AttendlyDisplayType =
      p.display_type === "ssd1306_oled" || p.display_type === "hd44780_i2c"
        ? p.display_type
        : "none";
    const pinConfig = normalizeProjectPinConfig(
      (p.pin_config as ProjectPinConfig | null) ?? null,
      template
    );

    const pinValidation = activeSpec
      ? validateProjectPinAssignments(activeSpec, template, pinConfig, displayType)
      : null;
    const wiringPlan = activeSpec
      ? buildProjectBoardWiringPlan(activeSpec, template, pinConfig, displayType)
      : null;

    const settingsObj = mergeProjectSettings(
      (p.settings as Record<string, unknown> | null) ?? null
    );

    return c.json({
      project: {
        ...p,
        pin_config: pinConfig,
        settings: settingsObj,
      },
      template,
      board: primaryBoard,
      boardSpec: activeSpec,
      pendingReplacementBoard: replacementBoard,
      pendingReplacementBoardSpec: replacementSpec,
      boardAssignments: assignmentsRes.data ?? [],
      pinValidation,
      wiringPlan,
      events: eventsRes.data ?? [],
    });
  });

  /**
   * PATCH /api/projects/:projectId/wizard
   * Saves & validates any step of the resumable 7-step Project Installation Wizard.
   */
  app.patch(
    "/:projectId/wizard",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = wizardPatchSchema.safeParse(body);
      if (!parsed.success) {
        const flattened = parsed.error.flatten();
        const nameErr = flattened.fieldErrors.name?.[0];
        return c.json(
          {
            error: nameErr
              ? "Project name must be between 1 and 120 characters."
              : "Invalid wizard update payload.",
            details: flattened,
          },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: existingRow } = await db
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!existingRow) {
        return c.json({ error: "Project not found." }, 404);
      }

      const existing = existingRow as Record<string, unknown>;
      const template =
        getProjectTemplateBySlug(String(existing.template_slug || "attendly")) ??
        PROJECT_TEMPLATES[0]!;

      const nextBoardProfileId =
        input.boardProfileId ??
        (existing.selected_board_profile_id as string | null) ??
        null;
      const nextStep = input.setupStep ?? input.wizardStep;
      if (nextStep !== undefined && nextStep >= 3 && !nextBoardProfileId) {
        return c.json(
          {
            error:
              "Select and save a compatible ESP32 board before continuing to wiring.",
          },
          400
        );
      }

      let nextBoardSlug = (existing.selected_board_slug as string | null) ?? null;
      let nextBoardInstanceId = (existing.board_instance_id as string | null) ?? null;
      const existingDisplay: AttendlyDisplayType =
        existing.display_type === "ssd1306_oled" ||
        existing.display_type === "hd44780_i2c"
          ? existing.display_type
          : "none";
      const nextDisplayType: AttendlyDisplayType = input.displayType ?? existingDisplay;
      const existingNormalizedPins = normalizeProjectPinConfig(
        (existing.pin_config as ProjectPinConfig | null) ?? null,
        template
      );
      const incomingNormalizedPins =
        input.pinConfig !== undefined
          ? normalizeProjectPinConfig(input.pinConfig as ProjectPinConfig, template)
          : null;
      let nextPinConfig: ProjectPinConfig =
        incomingNormalizedPins ?? existingNormalizedPins;

      let activeSpec: BoardProfileSpec | null = null;
      if (nextBoardProfileId) {
        const specs = await loadCatalogBoardSpecs(db, [nextBoardProfileId]);
        const chosen = specs[0];
        if (!chosen) {
          return c.json({ error: "Selected ESP32 board profile does not exist." }, 404);
        }

        const compat = evaluateBoardForProjectTemplate(chosen.spec, template);
        if (!compat.compatible) {
          return c.json(
            {
              error:
                compat.reasons[0] ??
                `${chosen.spec.model} is incompatible with ${template.name}.`,
              reasons: compat.reasons,
            },
            400
          );
        }
        activeSpec = chosen.spec;
        nextBoardSlug = chosen.spec.slug;

        const boardChanged =
          Boolean(input.boardProfileId) &&
          input.boardProfileId !== existing.selected_board_profile_id;

        const hasAssignedRequiredPin = template.pinRoles
          .filter((r) => r.required)
          .some((r) => typeof nextPinConfig[r.role] === "number");

        if ((boardChanged && !incomingNormalizedPins) || !hasAssignedRequiredPin) {
          nextPinConfig = resolveDefaultProjectPinMap(chosen.spec, template, {
            includeOptionalDisplay: nextDisplayType !== "none",
          });
        } else if (nextDisplayType === "none") {
          nextPinConfig = {
            ...nextPinConfig,
            display_sda: null,
            display_scl: null,
          };
        } else if (
          !incomingNormalizedPins &&
          (nextPinConfig.display_sda === undefined ||
            nextPinConfig.display_sda === null ||
            nextPinConfig.display_scl === undefined ||
            nextPinConfig.display_scl === null)
        ) {
          const defaults = resolveDefaultProjectPinMap(chosen.spec, template, {
            includeOptionalDisplay: true,
          });
          nextPinConfig = {
            ...nextPinConfig,
            display_sda: nextPinConfig.display_sda ?? defaults.display_sda ?? null,
            display_scl: nextPinConfig.display_scl ?? defaults.display_scl ?? null,
          };
        }

        const validation = validateProjectPinAssignments(
          chosen.spec,
          template,
          nextPinConfig,
          nextDisplayType
        );
        if (!validation.valid) {
          return c.json(
            {
              error:
                validation.errors[0]?.message ?? "Invalid GPIO pin configuration.",
              validation,
            },
            400
          );
        }

        const projectName = input.name ?? String(existing.name);
        if (!nextBoardInstanceId) {
          const homeId =
            (existing.home_id as string | null) ??
            (await resolveDefaultHomeId(db, auth.accountId));
          const { data: createdBoard, error: bErr } = await db
            .from("board_instances")
            .insert({
              account_id: auth.accountId,
              home_id: homeId,
              board_profile_id: chosen.id,
              name: `${projectName} Reader`,
              board_model: `${chosen.spec.manufacturer} ${chosen.spec.model}`,
              chip_variant: chosen.spec.chip_variant,
              flash_size_mb: chosen.spec.flash_size_mb,
              psram_size_mb: chosen.spec.psram_size_mb,
              board_role: "controller",
              board_purpose: "project",
              reported_firmware_family: template.firmware.firmwareFamily,
              status: "pending",
              pairing_status: "pending",
            })
            .select("id")
            .single();
          if (bErr || !createdBoard) {
            return c.json({ error: "Failed to allocate dedicated project board." }, 500);
          }
          nextBoardInstanceId = (createdBoard as { id: string }).id;
          await db.from("project_board_assignments").insert({
            account_id: auth.accountId,
            project_id: projectId,
            board_instance_id: nextBoardInstanceId,
            board_profile_id: chosen.id,
            board_slug: chosen.spec.slug,
            status: "provisioning",
            assigned_by: auth.userId,
          });
        } else if (boardChanged) {
          await Promise.all([
            db
              .from("board_instances")
              .update({
                board_profile_id: chosen.id,
                board_model: `${chosen.spec.manufacturer} ${chosen.spec.model}`,
                chip_variant: chosen.spec.chip_variant,
                flash_size_mb: chosen.spec.flash_size_mb,
                psram_size_mb: chosen.spec.psram_size_mb,
                name: `${projectName} Reader`,
              })
              .eq("id", nextBoardInstanceId)
              .eq("account_id", auth.accountId),
            db
              .from("project_board_assignments")
              .update({
                board_profile_id: chosen.id,
                board_slug: chosen.spec.slug,
              })
              .eq("project_id", projectId)
              .eq("board_instance_id", nextBoardInstanceId)
              .eq("status", "provisioning"),
          ]);
        }
      }

      const nowIso = new Date().toISOString();
      const settingsPatch: Record<string, unknown> = { ...(input.settings ?? {}) };
      if (input.description !== undefined) settingsPatch.description = input.description;
      if (input.locationLabel !== undefined) {
        settingsPatch.locationLabel = input.locationLabel;
      }

      const updates: Record<string, unknown> = {
        selected_board_profile_id: nextBoardProfileId,
        selected_board_slug: nextBoardSlug,
        board_instance_id: nextBoardInstanceId,
        display_type: nextDisplayType,
        pin_config: nextPinConfig,
        last_activity_at: nowIso,
      };
      if (nextStep !== undefined) updates.setup_step = nextStep;
      if (input.name !== undefined) updates.name = input.name;
      if (input.timezone !== undefined) updates.timezone = input.timezone;
      if (input.componentChecklist !== undefined) {
        updates.component_checklist = input.componentChecklist;
      }
      if (input.assemblyChecklist !== undefined) {
        updates.assembly_checklist = input.assemblyChecklist;
      }
      if (input.firmwareInstallMethod !== undefined) {
        updates.firmware_install_method = input.firmwareInstallMethod;
      }
      if (input.firmwareInstallStatus !== undefined) {
        updates.firmware_install_status = input.firmwareInstallStatus;
      }
      if (input.installedFirmwareVersion !== undefined) {
        updates.installed_firmware_version = input.installedFirmwareVersion;
      }
      if (Object.keys(settingsPatch).length > 0) {
        updates.settings = mergeProjectSettings(
          (existing.settings as Record<string, unknown> | null) ?? null,
          settingsPatch
        );
      }

      const { data: updated, error: updateErr } = await db
        .from("projects")
        .update(updates)
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .select("*")
        .single();

      if (updateErr || !updated) {
        return c.json(
          { error: updateErr?.message ?? "Failed to update project setup." },
          500
        );
      }

      // If the project board is already paired, push updated GPIO / display / policy config snapshot
      if (nextBoardInstanceId) {
        const { data: bRow } = await db
          .from("board_instances")
          .select("pairing_status")
          .eq("id", nextBoardInstanceId)
          .maybeSingle();
        if ((bRow as { pairing_status?: string } | null)?.pairing_status === "paired") {
          await syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
            accountId: auth.accountId,
            boardInstanceId: nextBoardInstanceId,
            reason: "config_change",
          });
        }
      }

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent(
          "project",
          "updated",
          projectId,
          {
            setupStep: updates.setup_step ?? existing.setup_step,
            boardInstanceId: nextBoardInstanceId,
            displayType: nextDisplayType,
          },
          "confirmed",
          nowIso
        ),
      ]);

      return c.json({
        project: updated,
        boardSpec: activeSpec,
        pinValidation: activeSpec
          ? validateProjectPinAssignments(
              activeSpec,
              template,
              nextPinConfig,
              nextDisplayType
            )
          : null,
        wiringPlan: activeSpec
          ? buildProjectBoardWiringPlan(
              activeSpec,
              template,
              nextPinConfig,
              nextDisplayType
            )
          : null,
      });
    }
  );

  /**
   * POST /api/projects/:projectId/pairing-code
   * Issues a 6-digit pairing code for the project's primary or pending replacement board.
   *
   * The code always targets the board the project already owns. If the project
   * has no board record yet (a draft saved before a board was chosen) a single
   * dedicated `board_purpose = "project"` record is created for it, and every
   * later call reuses that record: one project, one permanent board.
   *
   * `operation` selects the repair semantics:
   *   initial      (default for a never-paired board)
   *   recovery     (account re-pair — physical confirmation is implied)
   *   wifi_repair  (keep pairing and MQTT credentials; the code only authorizes
   *                 the local repair)
   */
  app.post(
    "/:projectId/pairing-code",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const body = (await c.req.json().catch(() => ({}))) as {
        target?: "primary" | "replacement";
        operation?: PairingCodeOperation;
      };

      const { data: projRow } = await db
        .from("projects")
        .select(
          "id,name,template_slug,home_id,board_instance_id,pending_replacement_board_id,selected_board_profile_id,selected_board_slug"
        )
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const proj = projRow as {
        id: string;
        name: string;
        template_slug: string | null;
        home_id: string | null;
        board_instance_id: string | null;
        pending_replacement_board_id: string | null;
        selected_board_profile_id: string | null;
        selected_board_slug: string | null;
      };

      let targetBoardId =
        body.target === "replacement"
          ? proj.pending_replacement_board_id
          : proj.board_instance_id;

      const wantsReplacement = body.target === "replacement";

      // A project that has not committed a board yet still owns exactly one
      // board slot: create it once here (never per request) so pairing has a
      // permanent record to land on.
      if (!targetBoardId && !wantsReplacement) {
        if (!proj.selected_board_profile_id) {
          return c.json(
            {
              error:
                "Select a compatible ESP32 board first before generating a pairing code.",
            },
            400
          );
        }
        const specs = await loadCatalogBoardSpecs(db, [proj.selected_board_profile_id]);
        const chosen = specs[0];
        if (!chosen) {
          return c.json({ error: "Selected ESP32 board profile not found." }, 404);
        }
        const template =
          getProjectTemplateBySlug(String(proj.template_slug || "attendly")) ??
          PROJECT_TEMPLATES[0]!;
        const homeId =
          proj.home_id ?? (await resolveDefaultHomeId(db, auth.accountId));
        const { data: createdBoard, error: boardErr } = await db
          .from("board_instances")
          .insert({
            account_id: auth.accountId,
            home_id: homeId,
            board_profile_id: chosen.id,
            name: `${proj.name} Reader`,
            board_model: `${chosen.spec.manufacturer} ${chosen.spec.model}`,
            chip_variant: chosen.spec.chip_variant,
            flash_size_mb: chosen.spec.flash_size_mb,
            psram_size_mb: chosen.spec.psram_size_mb,
            board_role: "controller",
            board_purpose: "project",
            reported_firmware_family: template.firmware.firmwareFamily,
            status: "pending",
            pairing_status: "pending",
          })
          .select("id,pairing_status,paired_at")
          .single();
        if (boardErr || !createdBoard) {
          return c.json(
            { error: boardErr?.message ?? "Failed to allocate the dedicated project board." },
            500
          );
        }
        targetBoardId = (createdBoard as { id: string }).id;

        // Link the project to its new board first: that is the single source of
        // truth every later pairing request consults. If the link write fails,
        // and only then, the allocation above would be an orphan, so it is
        // removed again instead of leaving a stray project record behind.
        const { error: linkErr } = await db
          .from("projects")
          .update({
            board_instance_id: targetBoardId,
            last_activity_at: new Date().toISOString(),
          })
          .eq("id", projectId)
          .eq("account_id", auth.accountId);
        if (linkErr) {
          await db
            .from("board_instances")
            .update({
              deleted_at: new Date().toISOString(),
              deleted_reason: "project_board_allocation_failed",
            })
            .eq("id", targetBoardId)
            .eq("account_id", auth.accountId);
          return c.json(
            { error: "Could not reserve the project's board. Try again." },
            500
          );
        }

        // Assignment history is a record of what happened; a failure here must
        // not fail the request that already produced a usable board.
        await db
          .from("project_board_assignments")
          .insert({
            account_id: auth.accountId,
            project_id: projectId,
            board_instance_id: targetBoardId,
            board_profile_id: chosen.id,
            board_slug: chosen.spec.slug,
            status: "provisioning",
            assigned_by: auth.userId,
          });
      }

      if (!targetBoardId) {
        return c.json(
          {
            error:
              "Select a compatible ESP32 board first before generating a pairing code.",
          },
          400
        );
      }

      const { data: boardRow } = await db
        .from("board_instances")
        .select("id,paired_at,pairing_status,board_purpose,board_profile_id")
        .eq("id", targetBoardId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!boardRow) {
        return c.json({ error: "The project's board record is no longer available." }, 404);
      }

      // A project code must never be issued against an ordinary controller, even
      // if a stale `projects.board_instance_id` points at one.
      const linked = await findProjectBoardForAccount(db, {
        accountId: auth.accountId,
        projectId,
        boardInstanceId: targetBoardId,
      });
      if (!linked.ok) {
        await releaseProjectBoardLink(db, auth.accountId, projectId);
        return c.json({ error: linked.error }, linked.status ?? 409);
      }

      // A board that reports a different model than the project selected cannot
      // pair: it is the wrong hardware for this wiring and pin map.
      const reportedBoardProfileId =
        (boardRow as { board_profile_id?: string | null }).board_profile_id ?? null;
      if (
        proj.selected_board_profile_id &&
        reportedBoardProfileId &&
        reportedBoardProfileId !== proj.selected_board_profile_id
      ) {
        return c.json(
          {
            error:
              "This board is registered for a different model than the project selected. Reopen the project and pick the board you actually wired.",
          },
          409
        );
      }

      const issued = await issueBoardPairingCode({
        db,
        accountId: auth.accountId,
        userId: auth.userId,
        boardInstanceId: targetBoardId,
        board: boardRow as { paired_at: string | null; pairing_status: string },
        requestedOperation: body.operation,
        ttlSecondsOverride: 10 * 60,
      });

      await recordActivity(db, {
        accountId: auth.accountId,
        actorUserId: auth.userId,
        boardInstanceId: targetBoardId,
        category: "pairing",
        action: "project.pairing_code_issued",
        summary: `Issued a ${issued.operation} pairing code for project "${proj.name}" board`,
      });

      return c.json({
        code: issued.pairingCode,
        pairingCode: issued.pairingCode,
        purpose: issued.purpose,
        operation: issued.operation,
        requiresPhysicalConfirmation: issued.requiresPhysicalConfirmation,
        expiresAt: issued.expiresAt,
        expiresInSeconds: issued.expiresInSeconds,
        boardInstanceId: targetBoardId,
        projectId,
      });
    }
  );

  /**
   * POST /api/projects/:projectId/hardware-test
   * Triggers live hardware diagnostics on the paired HomecoreOS-Access board.
   */
  app.post(
    "/:projectId/hardware-test",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,name,board_instance_id,pending_replacement_board_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const proj = projRow as {
        id: string;
        name: string;
        board_instance_id: string | null;
        pending_replacement_board_id: string | null;
      };

      const boardId = proj.pending_replacement_board_id ?? proj.board_instance_id;
      if (!boardId) {
        return c.json({ error: "No ESP32 board assigned to test." }, 400);
      }

      const [{ data: boardRow }, { data: credRow }] = await Promise.all([
        db
          .from("board_instances")
          .select("id,status,pairing_status")
          .eq("id", boardId)
          .maybeSingle(),
        db
          .from("mqtt_credentials_metadata")
          .select("topic_prefix,status")
          .eq("board_instance_id", boardId)
          .maybeSingle(),
      ]);

      const b = boardRow as { id: string; status: string; pairing_status: string } | null;
      if (!b || b.pairing_status !== "paired") {
        return c.json(
          { error: "Pair and connect the ESP32 board before running the hardware test." },
          409
        );
      }

      const requestId = `hw-${Date.now().toString(36)}`;
      const nowIso = new Date().toISOString();

      await db
        .from("projects")
        .update({
          hardware_test_status: "pending",
          last_activity_at: nowIso,
        })
        .eq("id", proj.id);

      let dispatchedOverMqtt = false;
      if (isEmqxConfigured(c.env ?? {})) {
        try {
          const emqx = new EmqxClient(c.env!, deps.emqxFetch);
          const prefix =
            (credRow as { topic_prefix?: string } | null)?.topic_prefix ||
            buildControllerTopicPrefix(auth.accountId, boardId);
          await emqx.publish({
            topic: `${prefix}/cmd/project`,
            payload: {
              action: "hardware_test",
              requestId,
            },
            qos: 1,
            retain: false,
          });
          dispatchedOverMqtt = true;
        } catch {
          dispatchedOverMqtt = false;
        }
      }

      return c.json({
        ok: true,
        requestId,
        boardInstanceId: boardId,
        dispatchedOverMqtt,
        hardwareTestStatus: "pending",
      });
    }
  );

  /**
   * POST /api/projects/:projectId/complete-setup
   * Finalizes Step 7 of the installation wizard and activates the live project workspace.
   */
  app.post(
    "/:projectId/complete-setup",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const proj = projRow as Record<string, unknown>;

      if (!proj.board_instance_id || !proj.selected_board_profile_id) {
        return c.json(
          { error: "Select an ESP32 board before activating the project." },
          400
        );
      }

      const template =
        getProjectTemplateBySlug(String(proj.template_slug || "attendly")) ??
        PROJECT_TEMPLATES[0]!;
      const specs = await loadCatalogBoardSpecs(db, [
        String(proj.selected_board_profile_id),
      ]);
      const spec = specs[0]?.spec;
      if (!spec) {
        return c.json({ error: "Board profile not found." }, 400);
      }

      const displayType: AttendlyDisplayType =
        proj.display_type === "ssd1306_oled" || proj.display_type === "hd44780_i2c"
          ? proj.display_type
          : "none";

      const pinValidation = validateProjectPinAssignments(
        spec,
        template,
        (proj.pin_config as ProjectPinConfig | null) ?? {},
        displayType
      );
      if (!pinValidation.valid) {
        return c.json(
          {
            error:
              pinValidation.errors[0]?.message ??
              "Fix GPIO pin conflicts before activation.",
            pinValidation,
          },
          400
        );
      }

      const { data: bRow } = await db
        .from("board_instances")
        .select("id,pairing_status,firmware_version")
        .eq("id", String(proj.board_instance_id))
        .maybeSingle();

      const board = bRow as {
        id: string;
        pairing_status: string;
        firmware_version: string | null;
      } | null;

      if (!board || board.pairing_status !== "paired") {
        return c.json(
          { error: "Connect and pair your ESP32 board before completing setup." },
          409
        );
      }

      const nowIso = new Date().toISOString();
      const { data: activated } = await db
        .from("projects")
        .update({
          status: "active",
          setup_step: 7,
          setup_completed_at: proj.setup_completed_at ?? nowIso,
          last_activity_at: nowIso,
        })
        .eq("id", projectId)
        .select("*")
        .single();

      await Promise.all([
        db
          .from("project_board_assignments")
          .update({
            status: "active",
            activated_at: nowIso,
            firmware_version: board.firmware_version,
          })
          .eq("project_id", projectId)
          .eq("board_instance_id", board.id)
          .eq("status", "provisioning"),
        syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
          accountId: auth.accountId,
          boardInstanceId: board.id,
          reason: "explicit_sync",
          forcePublish: true,
        }),
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: board.id,
          actor_user_id: auth.userId,
          category: "lifecycle",
          action: "project.activated",
          severity: "info",
          summary: `${template.name} project "${String(proj.name)}" is now active.`,
          metadata: {},
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { status: "active", setupStep: 7, boardInstanceId: board.id },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({ project: activated });
    }
  );

  /**
   * PATCH /api/projects/:projectId
   * Updates project metadata, GPIO pin map, display type, or Attendly policy settings.
   */
  app.patch(
    "/:projectId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = updateProjectSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid project settings update.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: existingRow } = await db
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!existingRow) return c.json({ error: "Project not found." }, 404);
      const existing = existingRow as Record<string, unknown>;
      const template =
        getProjectTemplateBySlug(String(existing.template_slug || "attendly")) ??
        PROJECT_TEMPLATES[0]!;

      const existingDisplay: AttendlyDisplayType =
        existing.display_type === "ssd1306_oled" ||
        existing.display_type === "hd44780_i2c"
          ? existing.display_type
          : "none";
      const nextDisplayType: AttendlyDisplayType = input.displayType ?? existingDisplay;
      const existingNormalizedPins = normalizeProjectPinConfig(
        (existing.pin_config as ProjectPinConfig | null) ?? null,
        template
      );
      const incomingNormalizedPins =
        input.pinConfig !== undefined
          ? normalizeProjectPinConfig(input.pinConfig as ProjectPinConfig, template)
          : null;
      let nextPinConfig: ProjectPinConfig =
        incomingNormalizedPins ?? existingNormalizedPins;

      let needsDeviceConfigSync = false;

      if (
        (input.pinConfig !== undefined || input.displayType !== undefined) &&
        existing.selected_board_profile_id
      ) {
        const specs = await loadCatalogBoardSpecs(db, [
          String(existing.selected_board_profile_id),
        ]);
        const spec = specs[0]?.spec;
        if (spec) {
          if (nextDisplayType === "none") {
            nextPinConfig = {
              ...nextPinConfig,
              display_sda: null,
              display_scl: null,
            };
          } else if (
            input.displayType &&
            input.displayType !== existing.display_type &&
            !incomingNormalizedPins
          ) {
            const defaults = resolveDefaultProjectPinMap(spec, template, {
              includeOptionalDisplay: true,
            });
            nextPinConfig = {
              ...nextPinConfig,
              display_sda: nextPinConfig.display_sda ?? defaults.display_sda ?? null,
              display_scl: nextPinConfig.display_scl ?? defaults.display_scl ?? null,
            };
          }
          const validation = validateProjectPinAssignments(
            spec,
            template,
            nextPinConfig,
            nextDisplayType
          );
          if (!validation.valid) {
            return c.json(
              {
                error:
                  validation.errors[0]?.message ?? "Invalid GPIO configuration.",
                validation,
              },
              400
            );
          }
          needsDeviceConfigSync = true;
        }
      }

      const nowIso = new Date().toISOString();
      const updates: Record<string, unknown> = {
        display_type: nextDisplayType,
        pin_config: nextPinConfig,
        last_activity_at: nowIso,
      };
      if (input.name !== undefined) updates.name = input.name;
      if (input.timezone !== undefined) updates.timezone = input.timezone;
      if (input.status !== undefined) updates.status = input.status;

      const settingsPatch: Record<string, unknown> = { ...(input.settings ?? {}) };
      if (input.description !== undefined) settingsPatch.description = input.description;
      if (input.locationLabel !== undefined) {
        settingsPatch.locationLabel = input.locationLabel;
      }
      if (Object.keys(settingsPatch).length > 0) {
        updates.settings = mergeProjectSettings(
          (existing.settings as Record<string, unknown> | null) ?? null,
          settingsPatch
        );
        if (input.settings !== undefined) needsDeviceConfigSync = true;
      }

      const { data: updated, error: updateErr } = await db
        .from("projects")
        .update(updates)
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .select("*")
        .single();

      if (updateErr || !updated) {
        return c.json(
          { error: updateErr?.message ?? "Failed to update project." },
          500
        );
      }

      if (updates.settings) {
        await recordPolicyVersion(db, {
          accountId: auth.accountId,
          projectId,
          settings: updates.settings as Record<string, unknown>,
          changedBy: auth.userId,
        });
      }

      if (needsDeviceConfigSync && existing.board_instance_id) {
        await syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
          accountId: auth.accountId,
          boardInstanceId: String(existing.board_instance_id),
          reason: "config_change",
        });
      }

      await Promise.all([
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: (existing.board_instance_id as string | null) ?? null,
          actor_user_id: auth.userId,
          category: "settings",
          action: "project.updated",
          severity: "info",
          summary: `Updated project configuration for "${String(updates.name ?? existing.name)}".`,
          metadata: { syncedToBoard: needsDeviceConfigSync },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            {
              name: updates.name ?? existing.name,
              status: updates.status ?? existing.status,
              displayType: nextDisplayType,
            },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({ project: updated });
    }
  );

  /**
   * POST /api/projects/:projectId/firmware/ota
   * Project-scoped OTA start for Attendly Settings → Firmware & Updates.
   * Resolves the project's assigned board and delegates to the shared
   * `startOtaForBoard` helper, so the online/family/compatibility gates are
   * identical to the generic `/api/firmware/ota/start` route. The project's
   * board purpose ("project") forces the homecoreos-access family inside the
   * helper — a smart-home image can never be pushed to an Attendly reader.
   */
  app.post(
    "/:projectId/firmware/ota",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = z.object({ releaseId: z.string().uuid() }).safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "releaseId is required." }, 400);
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");

      const { data: project } = await db
        .from("projects")
        .select("id,board_instance_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!project) return c.json({ error: "Project not found." }, 404);
      const boardInstanceId = (project as { board_instance_id: string | null })
        .board_instance_id;
      if (!boardInstanceId) {
        return c.json(
          { error: "This project has no board assigned, so no update can be sent." },
          409
        );
      }

      return startOtaForBoard(c, boardInstanceId, parsed.data.releaseId);
    }
  );

  /**
   * DELETE /api/projects/:projectId
   * Soft-deletes a project and revokes EMQX credentials on its dedicated board(s).
   */
  app.delete(
    "/:projectId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: existingRow } = await db
        .from("projects")
        .select("id,name,board_instance_id,pending_replacement_board_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!existingRow) return c.json({ error: "Project not found." }, 404);
      const existing = existingRow as {
        id: string;
        name: string;
        board_instance_id: string | null;
        pending_replacement_board_id: string | null;
      };

      const nowIso = new Date().toISOString();
      const boardIds = [
        existing.board_instance_id,
        existing.pending_replacement_board_id,
      ].filter((v): v is string => Boolean(v));

      if (boardIds.length > 0) {
        const { data: creds } = await db
          .from("mqtt_credentials_metadata")
          .select("board_instance_id,mqtt_username,mqtt_client_id,status")
          .in("board_instance_id", boardIds);

        if (isEmqxConfigured(c.env ?? {})) {
          const emqx = new EmqxClient(c.env!, deps.emqxFetch);
          for (const cred of (creds ?? []) as Array<{
            mqtt_username: string;
            mqtt_client_id: string;
            status: string;
          }>) {
            if (cred.status === "active") {
              await emqx
                .revokeControllerCredentials(cred.mqtt_username, cred.mqtt_client_id)
                .catch(() => null);
            }
          }
        }

        await Promise.all([
          db
            .from("mqtt_credentials_metadata")
            .update({ status: "revoked", revoked_at: nowIso })
            .in("board_instance_id", boardIds),
          db
            .from("project_board_assignments")
            .update({
              status: "revoked",
              revoked_at: nowIso,
              revoked_reason: "Project deleted",
            })
            .eq("project_id", projectId)
            .in("status", ["provisioning", "active"]),
          db
            .from("board_instances")
            .update({
              status: "offline",
              pairing_status: "revoked",
              deleted_at: nowIso,
            })
            .in("id", boardIds)
            .eq("account_id", auth.accountId),
        ]);
      }

      await db
        .from("projects")
        .update({
          status: "paused",
          board_instance_id: null,
          pending_replacement_board_id: null,
          deleted_at: nowIso,
        })
        .eq("id", projectId)
        .eq("account_id", auth.accountId);

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent("project", "deleted", projectId, {}, "confirmed", nowIso),
      ]);

      return c.json({ ok: true });
    }
  );

  // =========================================================================
  // FIRST-CLASS REPLACE BOARD MIGRATION FLOW
  // Preserves ALL employees, RFID cards, attendance records, shifts & reports
  // =========================================================================

  /**
   * POST /api/projects/:projectId/replace-board/start
   * Stages a new ESP32 board (same or different compatible model) with validated pin mapping.
   */
  app.post(
    "/:projectId/replace-board/start",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = replaceBoardStartSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: "Invalid board replacement request.",
            details: parsed.error.flatten(),
          },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: projRow } = await db
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const proj = projRow as Record<string, unknown>;
      const template =
        getProjectTemplateBySlug(String(proj.template_slug || "attendly")) ??
        PROJECT_TEMPLATES[0]!;

      const specs = await loadCatalogBoardSpecs(db, [input.newBoardProfileId]);
      const chosen = specs[0];
      if (!chosen) {
        return c.json({ error: "Replacement ESP32 board profile not found." }, 404);
      }

      const compat = evaluateBoardForProjectTemplate(chosen.spec, template);
      if (!compat.compatible) {
        return c.json(
          {
            error:
              compat.reasons[0] ??
              `${chosen.spec.model} is incompatible with ${template.name}.`,
            reasons: compat.reasons,
          },
          400
        );
      }

      const existingDisplay: AttendlyDisplayType =
        proj.display_type === "ssd1306_oled" || proj.display_type === "hd44780_i2c"
          ? proj.display_type
          : "none";
      const displayType: AttendlyDisplayType = input.displayType ?? existingDisplay;

      // Preserve existing pin assignments ONLY if every pin is valid on the new board;
      // otherwise compute a clean conflict-free pin map for the new board automatically.
      let candidatePins: ProjectPinConfig;
      if (input.pinConfig) {
        candidatePins = input.pinConfig as ProjectPinConfig;
      } else {
        const existingPins = ((proj.pin_config as ProjectPinConfig | null) ??
          {}) as ProjectPinConfig;
        const checkExisting = validateProjectPinAssignments(
          chosen.spec,
          template,
          existingPins,
          displayType
        );
        candidatePins = checkExisting.valid
          ? existingPins
          : resolveDefaultProjectPinMap(chosen.spec, template, {
              includeOptionalDisplay: displayType !== "none",
            });
      }

      const pinValidation = validateProjectPinAssignments(
        chosen.spec,
        template,
        candidatePins,
        displayType
      );
      if (!pinValidation.valid) {
        return c.json(
          {
            error:
              pinValidation.errors[0]?.message ??
              "Replacement board pin map has conflicts.",
            pinValidation,
          },
          400
        );
      }

      // Clean up any prior uncommitted staging replacement board
      if (proj.pending_replacement_board_id) {
        const oldPending = String(proj.pending_replacement_board_id);
        await Promise.all([
          db
            .from("board_instances")
            .update({ deleted_at: new Date().toISOString() })
            .eq("id", oldPending)
            .eq("account_id", auth.accountId)
            .neq("pairing_status", "paired"),
          db
            .from("project_board_assignments")
            .update({
              status: "revoked",
              revoked_at: new Date().toISOString(),
              revoked_reason: "Superseded replacement attempt",
            })
            .eq("project_id", projectId)
            .eq("board_instance_id", oldPending)
            .eq("status", "provisioning"),
        ]);
      }

      const homeId =
        (proj.home_id as string | null) ??
        (await resolveDefaultHomeId(db, auth.accountId));

      const { data: stagingBoard, error: bErr } = await db
        .from("board_instances")
        .insert({
          account_id: auth.accountId,
          home_id: homeId,
          board_profile_id: chosen.id,
          name: input.boardName ?? `${String(proj.name)} Reader`,
          board_model: `${chosen.spec.manufacturer} ${chosen.spec.model}`,
          chip_variant: chosen.spec.chip_variant,
          flash_size_mb: chosen.spec.flash_size_mb,
          psram_size_mb: chosen.spec.psram_size_mb,
          board_role: "controller",
          board_purpose: "project",
          reported_firmware_family: template.firmware.firmwareFamily,
          status: "pending",
          pairing_status: "pending",
        })
        .select("*")
        .single();

      if (bErr || !stagingBoard) {
        return c.json({ error: "Failed to stage replacement board." }, 500);
      }

      const stagingBoardId = String((stagingBoard as { id: string }).id);
      const code = generateSixDigitPairingCode();
      const codeHash = await sha256Hex(code);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      await Promise.all([
        db
          .from("projects")
          .update({
            pending_replacement_board_id: stagingBoardId,
            last_activity_at: new Date().toISOString(),
          })
          .eq("id", projectId),
        db.from("project_board_assignments").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: stagingBoardId,
          board_profile_id: chosen.id,
          board_slug: chosen.spec.slug,
          status: "provisioning",
          assigned_by: auth.userId,
        }),
        db.from("pairing_codes").insert({
          account_id: auth.accountId,
          board_instance_id: stagingBoardId,
          code_hash: codeHash,
          purpose: "initial_pair",
          requires_physical_confirmation: false,
          expires_at: expiresAt,
          created_by: auth.userId,
        }),
      ]);

      return c.json({
        stagingBoard,
        stagingBoardSpec: chosen.spec,
        proposedPinConfig: candidatePins,
        displayType,
        pinValidation,
        wiringPlan: buildProjectBoardWiringPlan(
          chosen.spec,
          template,
          candidatePins,
          displayType
        ),
        pairingCode: {
          code,
          expiresAt,
          boardInstanceId: stagingBoardId,
        },
      });
    }
  );

  /**
   * POST /api/projects/:projectId/replace-board/commit
   * Atomically cuts over to the paired replacement board and revokes the old board's credentials.
   */
  app.post(
    "/:projectId/replace-board/commit",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const body = (await c.req.json().catch(() => ({}))) as {
        pinConfig?: ProjectPinConfig;
        displayType?: AttendlyDisplayType;
        reason?: string;
      };

      const { data: projRow } = await db
        .from("projects")
        .select("*")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const proj = projRow as Record<string, unknown>;

      const newBoardId = proj.pending_replacement_board_id as string | null;
      if (!newBoardId) {
        return c.json({ error: "No replacement board is currently staged." }, 400);
      }

      const { data: newBoardRow } = await db
        .from("board_instances")
        .select("*")
        .eq("id", newBoardId)
        .eq("account_id", auth.accountId)
        .maybeSingle();

      const newBoard = newBoardRow as {
        id: string;
        board_model: string;
        board_profile_id: string | null;
        pairing_status: string;
        firmware_version: string | null;
      } | null;

      if (!newBoard || newBoard.pairing_status !== "paired" || !newBoard.board_profile_id) {
        return c.json(
          {
            error:
              "Pair and connect the replacement ESP32 board before completing board migration.",
          },
          409
        );
      }

      const template =
        getProjectTemplateBySlug(String(proj.template_slug || "attendly")) ??
        PROJECT_TEMPLATES[0]!;
      const specs = await loadCatalogBoardSpecs(db, [newBoard.board_profile_id]);
      const newSpec = specs[0]?.spec;
      if (!newSpec) {
        return c.json({ error: "Replacement board profile not found." }, 404);
      }

      const existingDisplay: AttendlyDisplayType =
        proj.display_type === "ssd1306_oled" || proj.display_type === "hd44780_i2c"
          ? proj.display_type
          : "none";
      const nextDisplayType: AttendlyDisplayType = body.displayType ?? existingDisplay;
      const nextPinConfig: ProjectPinConfig =
        body.pinConfig ??
        (() => {
          const prev = ((proj.pin_config as ProjectPinConfig | null) ??
            {}) as ProjectPinConfig;
          return validateProjectPinAssignments(
            newSpec,
            template,
            prev,
            nextDisplayType
          ).valid
            ? prev
            : resolveDefaultProjectPinMap(newSpec, template, {
                includeOptionalDisplay: nextDisplayType !== "none",
              });
        })();

      const pinValidation = validateProjectPinAssignments(
        newSpec,
        template,
        nextPinConfig,
        nextDisplayType
      );
      if (!pinValidation.valid) {
        return c.json(
          {
            error:
              pinValidation.errors[0]?.message ??
              "Replacement board pin map has conflicts.",
            pinValidation,
          },
          400
        );
      }

      const oldBoardId = (proj.board_instance_id as string | null) ?? null;
      const oldPinConfig = (proj.pin_config as Record<string, unknown> | null) ?? {};
      const nowIso = new Date().toISOString();

      // 1. Deauthorize and revoke old board immediately so it can NEVER submit scans again
      if (oldBoardId && oldBoardId !== newBoardId) {
        const { data: oldCred } = await db
          .from("mqtt_credentials_metadata")
          .select("mqtt_username,mqtt_client_id,status")
          .eq("board_instance_id", oldBoardId)
          .maybeSingle();

        if (oldCred && isEmqxConfigured(c.env ?? {})) {
          const oc = oldCred as {
            mqtt_username: string;
            mqtt_client_id: string;
            status: string;
          };
          if (oc.status === "active") {
            const emqx = new EmqxClient(c.env!, deps.emqxFetch);
            await emqx
              .revokeControllerCredentials(oc.mqtt_username, oc.mqtt_client_id)
              .catch(() => null);
          }
        }

        await Promise.all([
          db
            .from("mqtt_credentials_metadata")
            .update({ status: "revoked", revoked_at: nowIso })
            .eq("board_instance_id", oldBoardId),
          db
            .from("project_board_assignments")
            .update({
              status: "replaced",
              revoked_at: nowIso,
              revoked_reason: body.reason ?? "Replaced by new ESP32 board",
            })
            .eq("project_id", projectId)
            .eq("board_instance_id", oldBoardId)
            .in("status", ["active", "provisioning"]),
          db
            .from("board_instances")
            .update({
              status: "offline",
              pairing_status: "revoked",
              deleted_at: nowIso,
            })
            .eq("id", oldBoardId)
            .eq("account_id", auth.accountId),
          db
            .from("project_rfid_enrollments")
            .update({
              status: "cancelled",
              error_message: "Board was replaced.",
              completed_at: nowIso,
            })
            .eq("project_id", projectId)
            .eq("board_instance_id", oldBoardId)
            .eq("status", "awaiting_scan"),
        ]);
      }

      // 2. Promote replacement board on the project without touching employees, cards, or attendance!
      const { data: updatedProject } = await db
        .from("projects")
        .update({
          board_instance_id: newBoard.id,
          selected_board_profile_id: newBoard.board_profile_id,
          selected_board_slug: newSpec.slug,
          pending_replacement_board_id: null,
          display_type: nextDisplayType,
          pin_config: nextPinConfig,
          installed_firmware_version:
            newBoard.firmware_version ??
            (proj.installed_firmware_version as string | null),
          firmware_install_status: "installed",
          last_activity_at: nowIso,
        })
        .eq("id", projectId)
        .select("*")
        .single();

      await Promise.all([
        db
          .from("project_board_assignments")
          .update({
            status: "active",
            activated_at: nowIso,
            firmware_version: newBoard.firmware_version,
          })
          .eq("project_id", projectId)
          .eq("board_instance_id", newBoard.id)
          .eq("status", "provisioning"),
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: newBoard.id,
          actor_user_id: auth.userId,
          category: "board_replacement",
          action: "project.board_replaced",
          severity: "info",
          summary: `Migrated project "${String(proj.name)}" to ${newBoard.board_model} and revoked previous board credentials.`,
          metadata: {
            previousBoardInstanceId: oldBoardId,
            newBoardInstanceId: newBoard.id,
            previousPinConfig: oldPinConfig,
            newPinConfig: nextPinConfig,
            reason: body.reason ?? "Hardware board replacement",
          },
        }),
        syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
          accountId: auth.accountId,
          boardInstanceId: newBoard.id,
          reason: "explicit_sync",
          forcePublish: true,
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            {
              boardInstanceId: newBoard.id,
              previousBoardInstanceId: oldBoardId,
              replacedAt: nowIso,
            },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({
        ok: true,
        project: updatedProject,
        previousBoardRevoked: Boolean(oldBoardId),
      });
    }
  );

  /**
   * POST /api/projects/:projectId/replace-board/cancel
   * Cancels a staged board replacement and cleans up the staging board.
   */
  app.post(
    "/:projectId/replace-board/cancel",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,pending_replacement_board_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const pendingId = (projRow as { pending_replacement_board_id: string | null })
        .pending_replacement_board_id;

      if (pendingId) {
        const nowIso = new Date().toISOString();
        await Promise.all([
          db
            .from("projects")
            .update({ pending_replacement_board_id: null })
            .eq("id", projectId),
          db
            .from("project_board_assignments")
            .update({
              status: "revoked",
              revoked_at: nowIso,
              revoked_reason: "Replacement cancelled by user",
            })
            .eq("project_id", projectId)
            .eq("board_instance_id", pendingId)
            .eq("status", "provisioning"),
          db
            .from("board_instances")
            .update({
              status: "offline",
              pairing_status: "revoked",
              deleted_at: nowIso,
            })
            .eq("id", pendingId)
            .eq("account_id", auth.accountId),
        ]);
      }

      return c.json({ ok: true });
    }
  );

  // =========================================================================
  // ATTENDLY WORKSPACE OPERATIONAL ROUTES
  // =========================================================================

  /**
   * GET /api/projects/:projectId/attendly/overview
   * Real-time KPIs, live scan feed, department breakdown, active enrollment & board health.
   */
  app.get("/:projectId/attendly/overview", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("*")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();

    if (!projRow) return c.json({ error: "Project not found." }, 404);
    const proj = projRow as Record<string, unknown>;
    const tz = String(proj.timezone || "UTC");
    const now = new Date();
    const nowIso = now.toISOString();
    const localNow = resolveLocalWallTime(now, tz);

    const [boardRes, empsRes, cardsRes, todayRecsRes, recentEventsRes, enrollRes] =
      await Promise.all([
        proj.board_instance_id
          ? db
              .from("board_instances")
              .select(
                "id,name,board_model,chip_variant,status,pairing_status,wifi_connected,mqtt_connected,wifi_rssi,local_ip,firmware_version,reported_firmware_family,last_communication_at,last_heartbeat_at"
              )
              .eq("id", String(proj.board_instance_id))
              .maybeSingle()
          : Promise.resolve({ data: null }),
        db
          .from("project_employees")
          .select("id,employee_code,full_name,department,designation,status")
          .eq("project_id", projectId)
          .is("deleted_at", null)
          .order("full_name", { ascending: true }),
        db
          .from("project_rfid_cards")
          .select("id,employee_id,card_uid,status,last_scanned_at")
          .eq("project_id", projectId)
          .is("deleted_at", null),
        db
          .from("project_attendance_records")
          .select("*")
          .eq("project_id", projectId)
          .eq("attendance_date", localNow.dateKey),
        db
          .from("project_attendance_events")
          .select("*")
          .eq("project_id", projectId)
          .order("server_received_at", { ascending: false })
          .limit(35),
        db
          .from("project_rfid_enrollments")
          .select("*")
          .eq("project_id", projectId)
          .eq("status", "awaiting_scan")
          .gt("expires_at", nowIso)
          .order("created_at", { ascending: false })
          .limit(1),
      ]);

    const employees = (empsRes.data ?? []) as Array<{
      id: string;
      employee_code: string;
      full_name: string;
      department: string | null;
      designation: string | null;
      status: string;
    }>;
    const empMap = new Map(employees.map((e) => [e.id, e]));
    const activeEmployees = employees.filter((e) => e.status === "active");

    const cards = (cardsRes.data ?? []) as Array<{
      id: string;
      employee_id: string | null;
      card_uid: string;
      status: string;
      last_scanned_at: string | null;
    }>;
    const activeCards = cards.filter((card) => card.status === "active");

    const todayRecs = (todayRecsRes.data ?? []) as Array<{
      id: string;
      employee_id: string;
      status: AttendlyDailyStatus;
      first_check_in_at: string | null;
      last_check_out_at: string | null;
      late_minutes: number;
      worked_minutes: number;
    }>;
    const recByEmp = new Map(todayRecs.map((r) => [r.employee_id, r]));

    const presentCount = todayRecs.filter(
      (r) => r.status === "present" || r.status === "late" || r.status === "checked_out"
    ).length;
    const currentlyInCount = todayRecs.filter(
      (r) => r.status === "present" || r.status === "late"
    ).length;
    const lateCount = todayRecs.filter((r) => r.status === "late").length;
    const checkedOutCount = todayRecs.filter((r) => r.status === "checked_out").length;
    const absentCount = Math.max(0, activeEmployees.length - presentCount);

    const deptMap = new Map<
      string,
      { department: string; total: number; present: number; late: number; absent: number }
    >();
    for (const emp of activeEmployees) {
      const dept = emp.department || "General";
      const entry = deptMap.get(dept) ?? {
        department: dept,
        total: 0,
        present: 0,
        late: 0,
        absent: 0,
      };
      entry.total += 1;
      const rec = recByEmp.get(emp.id);
      if (
        rec &&
        (rec.status === "present" || rec.status === "late" || rec.status === "checked_out")
      ) {
        entry.present += 1;
        if (rec.status === "late") entry.late += 1;
      } else {
        entry.absent += 1;
      }
      deptMap.set(dept, entry);
    }

    const recentEvents = (
      (recentEventsRes.data ?? []) as Array<Record<string, unknown>>
    ).map((ev) => {
      const emp = ev.employee_id ? empMap.get(String(ev.employee_id)) : undefined;
      return {
        ...ev,
        employeeName: emp?.full_name ?? null,
        employeeCode: emp?.employee_code ?? null,
        department: emp?.department ?? null,
      };
    });

    const todayRoster = activeEmployees.map((emp) => {
      const rec = recByEmp.get(emp.id) ?? null;
      const assignedCard = activeCards.find((card) => card.employee_id === emp.id) ?? null;
      return {
        employeeId: emp.id,
        employeeCode: emp.employee_code,
        fullName: emp.full_name,
        department: emp.department ?? "General",
        roleTitle: emp.designation ?? "",
        cardUid: assignedCard?.card_uid ?? null,
        status: rec?.status ?? ("absent" as AttendlyDailyStatus),
        firstCheckInAt: rec?.first_check_in_at ?? null,
        lastCheckOutAt: rec?.last_check_out_at ?? null,
        lateMinutes: rec?.late_minutes ?? 0,
        workedMinutes: rec?.worked_minutes ?? 0,
      };
    });

    return c.json({
      localDate: localNow.dateKey,
      localTime: localNow.timeLabel,
      timezone: tz,
      kpis: {
        totalActiveEmployees: activeEmployees.length,
        presentCount,
        currentlyInCount,
        lateCount,
        checkedOutCount,
        absentCount,
        activeCardsCount: activeCards.length,
        employeesWithoutCardCount: activeEmployees.filter(
          (e) => !activeCards.some((card) => card.employee_id === e.id)
        ).length,
      },
      board: boardRes.data ?? null,
      activeEnrollment: ((enrollRes.data ?? []) as unknown[])[0] ?? null,
      departmentBreakdown: Array.from(deptMap.values()),
      recentScans: recentEvents,
      todayRoster,
    });
  });

  /**
   * GET /api/projects/:projectId/attendly/employees
   */
  app.get("/:projectId/attendly/employees", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const [empsRes, cardsRes] = await Promise.all([
      db
        .from("project_employees")
        .select("*")
        .eq("account_id", auth.accountId)
        .eq("project_id", projectId)
        .is("deleted_at", null)
        .order("full_name", { ascending: true }),
      db
        .from("project_rfid_cards")
        .select("id,employee_id,card_uid,card_label,status,last_scanned_at")
        .eq("account_id", auth.accountId)
        .eq("project_id", projectId)
        .is("deleted_at", null),
    ]);

    const cards = (cardsRes.data ?? []) as Array<{
      id: string;
      employee_id: string | null;
      card_uid: string;
      card_label: string | null;
      status: string;
      last_scanned_at: string | null;
    }>;

    const employees = ((empsRes.data ?? []) as Array<Record<string, unknown>>).map((e) => {
      const empId = String(e.id);
      const employeeCards = cards.filter((card) => card.employee_id === empId);
      const activeCard = employeeCards.find((card) => card.status === "active") ?? null;
      /* The most recent card of any status, so the dashboard can offer
       * "Reactivate" after a mistaken deactivation without needing a second
       * request. `activeCard` keeps its existing meaning. */
      const latestCard =
        employeeCards.slice().sort((a, b) => {
          const aTime = Date.parse(String(a.last_scanned_at ?? "")) || 0;
          const bTime = Date.parse(String(b.last_scanned_at ?? "")) || 0;
          return bTime - aTime;
        })[0] ?? null;
      return {
        ...e,
        role_title: e.designation ?? "",
        activeCard,
        card: activeCard ?? latestCard,
      };
    });

    return c.json({ employees });
  });

  /**
   * POST /api/projects/:projectId/attendly/employees
   */
  app.post(
    "/:projectId/attendly/employees",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = employeeCreateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid employee details.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: projRow } = await db
        .from("projects")
        .select("id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!projRow) return c.json({ error: "Project not found." }, 404);

      const { data: existingEmps } = await db
        .from("project_employees")
        .select("id,employee_code")
        .eq("project_id", projectId)
        .is("deleted_at", null);

      const dup = ((existingEmps ?? []) as Array<{ id: string; employee_code: string }>).find(
        (row) => row.employee_code.toLowerCase() === input.employeeCode.toLowerCase()
      );
      if (dup) {
        return c.json(
          { error: `Employee ID "${input.employeeCode}" already exists in this project.` },
          409
        );
      }

      const designation = input.designation ?? input.roleTitle ?? "";
      const { data: created, error } = await db
        .from("project_employees")
        .insert({
          account_id: auth.accountId,
          project_id: projectId,
          employee_code: input.employeeCode,
          full_name: input.fullName,
          department: input.department,
          designation,
          email: input.email ?? null,
          phone: input.phone ?? null,
          status: input.status,
          notes: input.notes,
          created_by: auth.userId,
        })
        .select("*")
        .single();

      if (error || !created) {
        return c.json({ error: error?.message ?? "Failed to create employee." }, 500);
      }

      const nowIso = new Date().toISOString();
      await Promise.all([
        db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          actor_user_id: auth.userId,
          category: "employee",
          action: "employee.created",
          severity: "info",
          summary: `Added employee ${input.fullName} (${input.employeeCode}) in ${input.department}.`,
          metadata: { employeeId: (created as { id: string }).id },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { employeeCreatedId: (created as { id: string }).id },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json(
        {
          employee: {
            ...(created as Record<string, unknown>),
            role_title: designation,
          },
        },
        201
      );
    }
  );

  /**
   * PATCH /api/projects/:projectId/attendly/employees/:employeeId
   */
  app.patch(
    "/:projectId/attendly/employees/:employeeId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = employeePatchSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid employee update.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const employeeId = c.req.param("employeeId");
      const input = parsed.data;

      if (input.employeeCode) {
        const { data: existingEmps } = await db
          .from("project_employees")
          .select("id,employee_code")
          .eq("project_id", projectId)
          .neq("id", employeeId)
          .is("deleted_at", null);
        const dup = (
          (existingEmps ?? []) as Array<{ id: string; employee_code: string }>
        ).find(
          (row) => row.employee_code.toLowerCase() === input.employeeCode!.toLowerCase()
        );
        if (dup) {
          return c.json(
            {
              error: `Employee ID "${input.employeeCode}" is already used by another staff member.`,
            },
            409
          );
        }
      }

      const updates: Record<string, unknown> = {};
      if (input.employeeCode !== undefined) updates.employee_code = input.employeeCode;
      if (input.fullName !== undefined) updates.full_name = input.fullName;
      if (input.department !== undefined) updates.department = input.department;
      if (input.designation !== undefined || input.roleTitle !== undefined) {
        updates.designation = input.designation ?? input.roleTitle ?? "";
      }
      if (input.email !== undefined) updates.email = input.email;
      if (input.phone !== undefined) updates.phone = input.phone;
      if (input.status !== undefined) updates.status = input.status;
      if (input.notes !== undefined) updates.notes = input.notes;

      const { data: updated } = await db
        .from("project_employees")
        .update(updates)
        .eq("id", employeeId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .select("*")
        .maybeSingle();

      if (!updated) return c.json({ error: "Employee not found." }, 404);

      const nowIso = new Date().toISOString();
      await Promise.all([
        db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { employeeUpdatedId: employeeId },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({ employee: updated });
    }
  );

  /**
   * DELETE /api/projects/:projectId/attendly/employees/:employeeId
   * Soft-deletes employee & deactivates any assigned active RFID card while preserving historical attendance.
   */
  app.delete(
    "/:projectId/attendly/employees/:employeeId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const employeeId = c.req.param("employeeId");
      const nowIso = new Date().toISOString();

      const { data: empRow } = await db
        .from("project_employees")
        .select("id,full_name,employee_code")
        .eq("id", employeeId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!empRow) return c.json({ error: "Employee not found." }, 404);
      const emp = empRow as { id: string; full_name: string; employee_code: string };

      // Deactivate the cards FIRST and verify the write. The half-state we
      // must never leave behind is an archived user whose card still
      // authorizes taps offline; if this fails, nothing has been changed and
      // the operator can simply retry.
      const { error: cardErr } = await db
        .from("project_rfid_cards")
        .update({ status: "deactivated", deactivated_at: nowIso })
        .eq("project_id", projectId)
        .eq("employee_id", employeeId)
        .eq("status", "active");
      if (cardErr) {
        return c.json(
          {
            error:
              cardErr.message ??
              "Could not deactivate the employee's RFID card. The employee is unchanged.",
          },
          500
        );
      }

      const { error: empErr } = await db
        .from("project_employees")
        .update({ status: "inactive", deleted_at: nowIso })
        .eq("id", employeeId);
      if (empErr) {
        return c.json(
          {
            error:
              empErr.message ??
              "Could not archive the employee. Their cards are deactivated; retry to finish.",
          },
          500
        );
      }

      await Promise.all([
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          actor_user_id: auth.userId,
          category: "employee",
          action: "employee.removed",
          severity: "info",
          summary: `Archived employee ${emp.full_name} (${emp.employee_code}) and deactivated active cards.`,
          metadata: { employeeId },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { employeeDeletedId: employeeId },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      // The archived user's cards were deactivated: refresh the board's cache
      // so the reader refuses them offline immediately.
      await syncProjectAuthorizationCache(db, c.env ?? {}, deps, auth.accountId, projectId);

      return c.json({ ok: true });
    }
  );

  // =========================================================================
  // RFID CARD MANAGEMENT & LIVE ENROLLMENT
  // =========================================================================

  /**
   * GET /api/projects/:projectId/attendly/cards
   */
  app.get("/:projectId/attendly/cards", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");
    const nowIso = new Date().toISOString();

    const [cardsRes, empsRes, enrollRes] = await Promise.all([
      db
        .from("project_rfid_cards")
        .select("*")
        .eq("account_id", auth.accountId)
        .eq("project_id", projectId)
        .is("deleted_at", null)
        .order("created_at", { ascending: false }),
      db
        .from("project_employees")
        .select("id,full_name,employee_code,department,status")
        .eq("account_id", auth.accountId)
        .eq("project_id", projectId)
        .is("deleted_at", null),
      db
        .from("project_rfid_enrollments")
        .select("*")
        .eq("account_id", auth.accountId)
        .eq("project_id", projectId)
        .order("created_at", { ascending: false })
        .limit(5),
    ]);

    const empMap = new Map(
      ((empsRes.data ?? []) as Array<{
        id: string;
        full_name: string;
        employee_code: string;
        department: string | null;
        status: string;
      }>).map((e) => [e.id, e])
    );

    const cards = ((cardsRes.data ?? []) as Array<Record<string, unknown>>).map(
      (card) => ({
        ...card,
        employee: card.employee_id ? empMap.get(String(card.employee_id)) ?? null : null,
      })
    );

    const enrollments = ((enrollRes.data ?? []) as Array<Record<string, unknown>>).map(
      (s) => ({
        ...s,
        expired:
          s.status === "awaiting_scan" && String(s.expires_at ?? "") <= nowIso,
      })
    );

    return c.json({ cards, recentEnrollments: enrollments });
  });

  /**
   * POST /api/projects/:projectId/attendly/enrollments
   * Starts a live "Tap Card on ESP32 Reader" enrollment session.
   */
  app.post(
    "/:projectId/attendly/enrollments",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = enrollStartSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid enrollment request.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const [{ data: projRow }, { data: empRow }] = await Promise.all([
        db
          .from("projects")
          .select("id,board_instance_id")
          .eq("id", projectId)
          .eq("account_id", auth.accountId)
          .is("deleted_at", null)
          .maybeSingle(),
        input.employeeId
          ? db
              .from("project_employees")
              .select("id,full_name,employee_code,status")
              .eq("id", input.employeeId)
              .eq("project_id", projectId)
              .is("deleted_at", null)
              .maybeSingle()
          : Promise.resolve({ data: null }),
      ]);

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const boardId = (projRow as { board_instance_id: string | null }).board_instance_id;
      if (!boardId) {
        return c.json(
          {
            error:
              "Connect an ESP32 board first — live card enrollment needs the assigned reader.",
          },
          409
        );
      }

      /* Enrollment requires an *online, authenticated* board: the enroll
       * command travels over the board's MQTT session, so a reader that is
       * unpaired or has been silent longer than the 180 s monitoring window
       * would swallow the session and leave the modal waiting on a tap that
       * can never arrive. Reject loudly instead. */
      const { data: boardRow } = await db
        .from("board_instances")
        .select("pairing_status,status,mqtt_connected,last_heartbeat_at,last_communication_at")
        .eq("id", boardId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      const board = boardRow as {
        pairing_status: string | null;
        status: string | null;
        mqtt_connected: boolean | null;
        last_heartbeat_at: string | null;
        last_communication_at: string | null;
      } | null;
      if (!board || board.pairing_status !== "paired") {
        return c.json(
          { error: "The assigned reader is not paired yet. Finish board setup first." },
          409
        );
      }
      const heartbeatMs = Date.parse(board.last_heartbeat_at ?? "");
      const commMs = Date.parse(board.last_communication_at ?? "");
      const lastSeenMs = Math.max(
        Number.isFinite(heartbeatMs) ? heartbeatMs : 0,
        Number.isFinite(commMs) ? commMs : 0
      );
      const boardReachable =
        board.mqtt_connected === true ||
        (lastSeenMs > 0 && Date.now() - lastSeenMs < 180_000);
      if (!boardReachable) {
        return c.json(
          {
            error:
              "The assigned reader is offline. Live card enrollment needs an online, connected board.",
          },
          409
        );
      }

      if (input.employeeId && !empRow) return c.json({ error: "Employee not found." }, 404);
      const emp = empRow as { id: string; full_name: string; employee_code: string } | null;

      // A replacement must name a card that really is this employee's current
      // active card. Anything else would silently deactivate a different badge.
      if (input.replaceCardId) {
        if (!emp) {
          return c.json(
            { error: "A replacement session must name the user whose card is replaced." },
            400
          );
        }
        const { data: replaceRow } = await db
          .from("project_rfid_cards")
          .select("id,employee_id,status,card_uid")
          .eq("id", input.replaceCardId)
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId)
          .is("deleted_at", null)
          .maybeSingle();
        const replaceCard = replaceRow as {
          id: string;
          employee_id: string | null;
          status: string;
          card_uid: string;
        } | null;
        if (!replaceCard) return c.json({ error: "Card to replace not found." }, 404);
        if (replaceCard.employee_id !== emp.id) {
          return c.json(
            { error: "The card being replaced does not belong to this user." },
            409
          );
        }
        if (replaceCard.status !== "active") {
          return c.json(
            { error: `The card being replaced is ${replaceCard.status}, not active.` },
            409
          );
        }
      }

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expiresAt = new Date(now + 90 * 1000).toISOString();

      // Supersede any earlier live session for this project. The partial unique
      // index allows only one live session per board, so this also keeps two
      // dashboards from consuming the same physical tap.
      await db
        .from("project_rfid_enrollments")
        .update({ status: "cancelled", completed_at: nowIso })
        .eq("project_id", projectId)
        .in("status", ["awaiting_scan", "detected"]);

      const { data: session, error } = await db
        .from("project_rfid_enrollments")
        .insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: boardId,
          // NULL employee_id = association-pending: the tap only *detects* the
          // UID, the operator picks the user afterwards (see the save route).
          employee_id: emp?.id ?? null,
          replace_card_id: input.replaceCardId ?? null,
          card_label:
            input.cardLabel ?? (emp ? `${emp.full_name} Badge` : "Live Card Enrollment"),
          status: "awaiting_scan",
          expires_at: expiresAt,
          requested_by: auth.userId,
        })
        .select("*")
        .single();

      if (error || !session) {
        return c.json({ error: error?.message ?? "Failed to start enrollment." }, 500);
      }

      const sessionId = String((session as { id: string }).id);

      if (isEmqxConfigured(c.env ?? {})) {
        const { data: credRow } = await db
          .from("mqtt_credentials_metadata")
          .select("topic_prefix,status")
          .eq("board_instance_id", boardId)
          .maybeSingle();
        if ((credRow as { status?: string } | null)?.status === "active") {
          const emqx = new EmqxClient(c.env!, deps.emqxFetch);
          const prefix =
            (credRow as { topic_prefix?: string }).topic_prefix ||
            buildControllerTopicPrefix(auth.accountId, boardId);
          await emqx
            .publish({
              topic: `${prefix}/cmd/project`,
              // The firmware handler is `handle_project_command()`; the
              // actions it understands are enroll_card / cancel_enroll /
              // scan_result / hardware_test. Sending "enroll_start" here (as
              // this endpoint used to) meant the board never opened its
              // enrollment window at all.
              payload: {
                action: "enroll_card",
                sessionId,
                // Association-pending sessions carry no user yet; the board
                // falls back to its own "Tap Badge Now" label.
                ...(emp
                  ? {
                      employeeName: emp.full_name,
                      employeeLabel: emp.full_name.slice(0, 16),
                    }
                  : {}),
                ttlMs: 90_000,
              },
              qos: 1,
              retain: false,
            })
            .catch(() => null);
        }
      }

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent(
          "project",
          "updated",
          projectId,
          {
            enrollmentSessionId: sessionId,
            enrollmentStatus: "awaiting_scan",
            employeeId: emp?.id ?? null,
          },
          "accepted",
          nowIso
        ),
      ]);

      return c.json({ enrollment: session }, 201);
    }
  );

  /**
   * GET /api/projects/:projectId/attendly/enrollments/active
   *
   * Registered *before* `/:sessionId` on purpose: Hono matches in registration
   * order, so otherwise "active" is captured as a session id and the workspace's
   * resume-on-load lookup 404s. Kept first among the enrollment GETs.
   */
  app.get("/:projectId/attendly/enrollments/active", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");
    const nowIso = new Date().toISOString();

    const { data: rows } = await db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("account_id", auth.accountId)
      .eq("project_id", projectId)
      .in("status", ["awaiting_scan", "detected"])
      .gt("expires_at", nowIso)
      .order("created_at", { ascending: false })
      .limit(1);

    const session = ((rows ?? []) as Array<Record<string, unknown>>)[0] ?? null;
    return c.json({ enrollment: session });
  });

  /**
   * GET /api/projects/:projectId/attendly/enrollments/:sessionId
   */
  app.get("/:projectId/attendly/enrollments/:sessionId", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    const { data: row } = await db
      .from("project_rfid_enrollments")
      .select("*")
      .eq("id", sessionId)
      .eq("project_id", projectId)
      .eq("account_id", auth.accountId)
      .maybeSingle();

    if (!row) return c.json({ error: "Enrollment session not found." }, 404);
    const s = row as Record<string, unknown>;
    const nowIso = new Date().toISOString();

    // Expiry is evaluated for both live states: a card that was *detected* but
    // whose save never completed must not stay "live" forever.
    if (
      (s.status === "awaiting_scan" || s.status === "detected") &&
      String(s.expires_at ?? "") <= nowIso
    ) {
      const detectedOnly = s.status === "detected";
      await db
        .from("project_rfid_enrollments")
        .update({
          status: detectedOnly ? "failed" : "expired",
          completed_at: nowIso,
          ...(detectedOnly
            ? {
                failure_reason:
                  "The card was detected but the assignment was not saved before the session expired.",
              }
            : {}),
        })
        .eq("id", sessionId)
        .in("status", ["awaiting_scan", "detected"]);
      s.status = detectedOnly ? "failed" : "expired";
      if (detectedOnly && !s.error_message) {
        s.error_message =
          "The card was detected but the assignment was not saved before the session expired.";
      }
    }

    // The modal needs the *actual* saved card, not just the id.
    let card: Record<string, unknown> | null = null;
    if (s.registered_card_id) {
      const { data: cardRow } = await db
        .from("project_rfid_cards")
        .select("id,card_uid,card_label,status,employee_id,last_scanned_at,deactivated_at")
        .eq("id", String(s.registered_card_id))
        .maybeSingle();
      card = (cardRow as Record<string, unknown> | null) ?? null;
    }

    const nowMs = Date.parse(nowIso);
    const expiresMs = Date.parse(String(s.expires_at ?? ""));
    const remainingSeconds = Number.isFinite(expiresMs)
      ? Math.max(0, Math.round((expiresMs - nowMs) / 1000))
      : 0;

    return c.json({
      enrollment: s,
      card,
      remainingSeconds,
      terminal: ["completed", "conflict", "rejected", "failed", "cancelled", "expired"].includes(
        String(s.status)
      ),
    });
  });

  /**
   * POST /api/projects/:projectId/attendly/enrollments/:sessionId/cancel
   */
  app.post(
    "/:projectId/attendly/enrollments/:sessionId/cancel",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      const nowIso = new Date().toISOString();

      // Compare-and-set: only a still-live session may be cancelled, so a
      // late cancel can never rewrite a completed/conflict outcome.
      const { data: row } = await db
        .from("project_rfid_enrollments")
        .update({ status: "cancelled", completed_at: nowIso })
        .eq("id", sessionId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .in("status", ["awaiting_scan", "detected"])
        .select("id,board_instance_id")
        .maybeSingle();

      if (!row) {
        const { data: existing } = await db
          .from("project_rfid_enrollments")
          .select("id")
          .eq("id", sessionId)
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId)
          .maybeSingle();
        if (!existing) return c.json({ error: "Enrollment session not found." }, 404);
        return c.json({ ok: true, alreadyEnded: true });
      }
      const boardId = (row as { board_instance_id: string }).board_instance_id;

      if (isEmqxConfigured(c.env ?? {})) {
        const emqx = new EmqxClient(c.env!, deps.emqxFetch);
        const prefix = buildControllerTopicPrefix(auth.accountId, boardId);
        await emqx
          .publish({
            topic: `${prefix}/cmd/project`,
            payload: { action: "cancel_enroll", sessionId },
            qos: 1,
            retain: false,
          })
          .catch(() => null);
      }

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent(
          "project",
          "updated",
          projectId,
          { enrollmentSessionId: sessionId, enrollmentStatus: "cancelled" },
          "confirmed",
          nowIso
        ),
      ]);

      return c.json({ ok: true });
    }
  );

  /**
   * POST /api/projects/:projectId/attendly/enrollments/:sessionId/save
   *
   * The "Save Card" step of live enrollment: associates the UID the reader
   * detected with an existing Attendly user. Validates everything again at
   * save time (session still live, user active, UID still unregistered),
   * writes the card, completes the session, then tells the board to leave
   * enrollment mode and pushes a config snapshot so the board refreshes its
   * offline authorization cache.
   */
  app.post(
    "/:projectId/attendly/enrollments/:sessionId/save",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = enrollAssociateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid card association.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      const nowIso = new Date().toISOString();

      const { data: row } = await db
        .from("project_rfid_enrollments")
        .select("*")
        .eq("id", sessionId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .maybeSingle();
      if (!row) return c.json({ error: "Enrollment session not found." }, 404);
      const session = row as {
        id: string;
        status: string;
        expires_at: string;
        board_instance_id: string;
        detected_card_uid: string | null;
        registered_card_id: string | null;
        employee_id: string | null;
        replace_card_id: string | null;
        card_label: string | null;
        requested_by: string | null;
        scanned_card_uid: string | null;
        error_message: string | null;
      };

      // A session that outlived its window must not save: close it the same
      // way the poll endpoint would and tell the operator to start again.
      if (
        (session.status === "awaiting_scan" || session.status === "detected") &&
        String(session.expires_at ?? "") <= nowIso
      ) {
        const detectedOnly = session.status === "detected";
        await db
          .from("project_rfid_enrollments")
          .update({
            status: detectedOnly ? "failed" : "expired",
            completed_at: nowIso,
            ...(detectedOnly
              ? {
                  failure_reason:
                    "The card was detected but the assignment was not saved before the session expired.",
                }
              : {}),
          })
          .eq("id", sessionId)
          .in("status", ["awaiting_scan", "detected"]);
        return c.json(
          { error: "The enrollment session expired before the card was saved. Start a new enrollment." },
          409
        );
      }

      const result = await completeEnrollmentAssociation({
        db,
        env: c.env ?? {},
        deps,
        accountId: auth.accountId,
        projectId,
        session,
        employeeId: parsed.data.employeeId,
        cardLabel: parsed.data.cardLabel ?? null,
        nowIso,
        requestedBy: auth.userId,
      });
      if (result.status !== 200) {
        return c.json(
          result.body,
          result.status as 400 | 404 | 409 | 500
        );
      }

      // The board leaves enrollment mode only after save/cancel/timeout —
      // this is the save half of that contract.
      const boardId = session.board_instance_id;
      if (isEmqxConfigured(c.env ?? {})) {
        const emqx = new EmqxClient(c.env!, deps.emqxFetch);
        const prefix = buildControllerTopicPrefix(auth.accountId, boardId);
        await emqx
          .publish({
            topic: `${prefix}/cmd/project`,
            payload: { action: "cancel_enroll", sessionId },
            qos: 1,
            retain: false,
          })
          .catch(() => null);
      }

      // Authorization cache refresh: the config snapshot prompts the board to
      // re-fetch its bootstrap (policy + active users) immediately, so the new
      // card works offline without waiting for the 10-minute refresh.
      try {
        await syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
          accountId: auth.accountId,
          boardInstanceId: boardId,
          reason: "explicit_sync",
        });
      } catch {
        // Best-effort: the periodic bootstrap fetch still converges.
      }

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent(
          "project",
          "updated",
          projectId,
          {
            enrollmentSessionId: sessionId,
            enrollmentStatus: "completed",
            cardRegisteredId: (result.body as { card?: { id?: string } }).card?.id ?? null,
          },
          "confirmed",
          nowIso
        ),
      ]);

      return c.json(result.body, 200);
    }
  );

  /**
   * POST /api/projects/:projectId/attendly/cards/manual
   * Registers an RFID card by UID directly (with duplicate-card & lost-card replacement protection).
   */
  app.post(
    "/:projectId/attendly/cards/manual",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = manualCardSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid RFID card registration.", details: parsed.error.flatten() },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: projRow } = await db
        .from("projects")
        .select("id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!projRow) return c.json({ error: "Project not found." }, 404);

      if (input.employeeId) {
        const { data: empRow } = await db
          .from("project_employees")
          .select("id")
          .eq("id", input.employeeId)
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId)
          .is("deleted_at", null)
          .maybeSingle();
        if (!empRow) return c.json({ error: "Employee not found." }, 404);
      }

      const normalizedUid = normalizeRfidUid(input.cardUid);
      if (!normalizedUid) {
        return c.json({ error: "Invalid RFID UID hex format." }, 400);
      }

      const { data: existingActiveUid } = await db
        .from("project_rfid_cards")
        .select("id,employee_id")
        .eq("project_id", projectId)
        .eq("card_uid", normalizedUid)
        .eq("status", "active")
        .is("deleted_at", null)
        .maybeSingle();

      if (existingActiveUid) {
        return c.json(
          {
            error: `RFID card UID ${normalizedUid} is already registered as an active card in this project.`,
          },
          409
        );
      }

      const nowIso = new Date().toISOString();

      if (input.employeeId) {
        await db
          .from("project_rfid_cards")
          .update({
            status: input.replaceCardId ? "replaced" : "deactivated",
            deactivated_at: nowIso,
          })
          .eq("project_id", projectId)
          .eq("employee_id", input.employeeId)
          .eq("status", "active")
          .is("deleted_at", null);
      }

      const { data: createdCard, error } = await db
        .from("project_rfid_cards")
        .insert({
          account_id: auth.accountId,
          project_id: projectId,
          employee_id: input.employeeId ?? null,
          card_uid: normalizedUid,
          card_label: input.cardLabel ?? `Card ${normalizedUid}`,
          card_tech: input.cardTech,
          status: "active",
          created_by: auth.userId,
        })
        .select("*")
        .single();

      if (error || !createdCard) {
        return c.json({ error: error?.message ?? "Failed to register RFID card." }, 500);
      }

      const cardId = String((createdCard as { id: string }).id);
      if (input.replaceCardId && input.replaceCardId !== cardId) {
        await db
          .from("project_rfid_cards")
          .update({
            status: "replaced",
            replaced_by_card_id: cardId,
            deactivated_at: nowIso,
          })
          .eq("id", input.replaceCardId)
          .eq("project_id", projectId);
      }

      await Promise.all([
        db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          actor_user_id: auth.userId,
          category: "rfid",
          action: "rfid.card_manual_registered",
          severity: "info",
          summary: `Registered RFID card ${normalizedUid}.`,
          metadata: { cardId, cardUid: normalizedUid, employeeId: input.employeeId },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { cardRegisteredId: cardId },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      // The set of authorized cards changed: refresh the board's cache.
      await syncProjectAuthorizationCache(db, c.env ?? {}, deps, auth.accountId, projectId);

      return c.json({ card: createdCard }, 201);
    }
  );

  /**
   * PATCH /api/projects/:projectId/attendly/cards/:cardId
   * Reassigns, renames, reactivates, deactivates, or marks a card lost.
   *
   * Root cause of "Invalid RFID card update.": the dashboard sent
   * `{ status: "inactive" }` while this schema only accepted
   * `active | deactivated | lost`, so every deactivation was rejected at the
   * validation step and never reached the database. The schema now accepts the
   * dashboard's `inactive` token as an alias for `deactivated`, and the handler
   * reports the *saved* row back so the UI can update only after confirmation.
   */
  app.patch(
    "/:projectId/attendly/cards/:cardId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = cardPatchSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: "Invalid RFID card update.",
            details: parsed.error.flatten(),
            allowedStatuses: ["active", "deactivated", "inactive", "lost"],
          },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const cardId = c.req.param("cardId");
      const input = parsed.data;

      if (input.cardId && input.cardId !== cardId) {
        return c.json(
          {
            error:
              "The cardId in the request body does not match the card in the URL. Deactivate by database record id, not by RFID UID.",
          },
          400
        );
      }

      const { data: projectRow } = await db
        .from("projects")
        .select("id,board_instance_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!projectRow) return c.json({ error: "Project not found." }, 404);
      const projectBoardId = (projectRow as { board_instance_id: string | null })
        .board_instance_id;

      // Ownership: the card must belong to this account AND this project.
      const { data: existingCard } = await db
        .from("project_rfid_cards")
        .select("*")
        .eq("id", cardId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!existingCard) return c.json({ error: "RFID card not found." }, 404);
      const card = existingCard as {
        id: string;
        card_uid: string;
        employee_id: string | null;
        status: AttendlyCardStatus;
      };

      const nowIso = new Date().toISOString();
      const targetStatus: AttendlyCardStatus = input.status ?? card.status;
      const targetEmployeeId =
        input.employeeId !== undefined ? input.employeeId : card.employee_id;

      if (targetEmployeeId) {
        const { data: empRow } = await db
          .from("project_employees")
          .select("id")
          .eq("id", targetEmployeeId)
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId)
          .is("deleted_at", null)
          .maybeSingle();
        if (!empRow) return c.json({ error: "Employee not found." }, 404);
      }

      if (targetStatus === "active") {
        const { data: dupUid } = await db
          .from("project_rfid_cards")
          .select("id")
          .eq("project_id", projectId)
          .eq("card_uid", card.card_uid)
          .eq("status", "active")
          .neq("id", cardId)
          .is("deleted_at", null)
          .maybeSingle();

        if (dupUid) {
          return c.json(
            {
              error: `Another active card entry already uses UID ${card.card_uid}.`,
            },
            409
          );
        }

        // Reactivation keeps the 1-active-card-per-employee invariant.
        if (targetEmployeeId) {
          await db
            .from("project_rfid_cards")
            .update({ status: "deactivated", deactivated_at: nowIso })
            .eq("project_id", projectId)
            .eq("employee_id", targetEmployeeId)
            .eq("status", "active")
            .neq("id", cardId)
            .is("deleted_at", null);
        }
      }

      const updates: Record<string, unknown> = {};
      if (input.employeeId !== undefined) updates.employee_id = input.employeeId;
      if (input.cardLabel !== undefined) updates.card_label = input.cardLabel;
      if (input.status !== undefined) {
        updates.status = targetStatus;
        updates.deactivated_at = targetStatus === "active" ? null : nowIso;
      }

      const { data: updated, error: updateError } = await db
        .from("project_rfid_cards")
        .update(updates)
        .eq("id", cardId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .select("*")
        .maybeSingle();

      if (updateError || !updated) {
        return c.json(
          { error: updateError?.message ?? "RFID card could not be updated." },
          500
        );
      }

      const statusChanged = card.status !== targetStatus;
      const managementEventType =
        statusChanged && targetStatus === "active"
          ? ("card_activated" as const)
          : statusChanged && targetStatus !== "active"
            ? ("card_deactivated" as const)
            : null;

      await Promise.all([
        db.from("projects").update({ last_activity_at: nowIso }).eq("id", projectId),
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: projectBoardId,
          actor_user_id: auth.userId,
          category: "rfid",
          action:
            managementEventType === "card_activated"
              ? "rfid.card_activated"
              : managementEventType === "card_deactivated"
                ? "rfid.card_deactivated"
                : "rfid.card_updated",
          severity: targetStatus === "lost" ? "warn" : "info",
          summary:
            managementEventType === "card_activated"
              ? `Reactivated RFID card ${card.card_uid}.`
              : managementEventType === "card_deactivated"
                ? `Deactivated RFID card ${card.card_uid} (${targetStatus}).`
                : `Updated RFID card ${card.card_uid} (status: ${targetStatus}).`,
          metadata: { cardId, status: targetStatus, employeeId: targetEmployeeId },
        }),
        // Activation / deactivation is card management, not attendance: it is
        // logged with a management event type so the Attendance Log can show it
        // without ever implying a check-in or check-out happened.
        managementEventType
          ? db.from("project_attendance_events").insert({
              account_id: auth.accountId,
              project_id: projectId,
              board_instance_id: projectBoardId,
              employee_id: targetEmployeeId,
              card_id: cardId,
              event_id: `mgmt:${managementEventType}:${cardId}:${nowIso}`,
              card_uid: card.card_uid,
              card_tech: "iso14443a_uid",
              event_type: managementEventType,
              accepted: true,
              rejection_reason: null,
              response_payload: {
                source: "dashboard",
                cardId,
                status: targetStatus,
                actorUserId: auth.userId,
              },
              server_received_at: nowIso,
            })
          : Promise.resolve({ data: null, error: null }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { cardUpdatedId: cardId, cardStatus: targetStatus },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      // Activation, deactivation or reassignment changes who the board may
      // authorize offline: refresh the reader's cache.
      if (managementEventType !== null || input.employeeId !== undefined) {
        await syncProjectAuthorizationCache(db, c.env ?? {}, deps, auth.accountId, projectId);
      }

      return c.json({
        ok: true,
        card: updated,
        message:
          managementEventType === "card_activated"
            ? "RFID card reactivated."
            : managementEventType === "card_deactivated"
              ? "RFID card deactivated."
              : "RFID card updated.",
      });
    }
  );

  /**
   * DELETE /api/projects/:projectId/attendly/cards/:cardId
   */
  app.delete(
    "/:projectId/attendly/cards/:cardId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const cardId = c.req.param("cardId");
      const nowIso = new Date().toISOString();

      await db
        .from("project_rfid_cards")
        .update({ status: "deactivated", deactivated_at: nowIso, deleted_at: nowIso })
        .eq("id", cardId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId);

      await publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
        makeRealtimeEvent(
          "project",
          "updated",
          projectId,
          { cardDeletedId: cardId },
          "confirmed",
          nowIso
        ),
      ]);

      // A deleted card must stop working offline too: refresh the cache.
      await syncProjectAuthorizationCache(db, c.env ?? {}, deps, auth.accountId, projectId);

      return c.json({ ok: true });
    }
  );

  // =========================================================================
  // ATTENDANCE RECORDS, MANUAL ADJUSTMENTS (AUDIT LOGGED), & REPORTS / EXPORT
  // =========================================================================

  /**
   * GET /api/projects/:projectId/attendly/records
   * Filterable daily attendance records + raw scan events + manual adjustment audit trail.
   */
  app.get("/:projectId/attendly/records", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("id,timezone,settings")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();

    if (!projRow) return c.json({ error: "Project not found." }, 404);
    const proj = projRow as {
      id: string;
      timezone: string;
      settings: Record<string, unknown> | null;
    };

    const todayKey = resolveLocalWallTime(new Date(), proj.timezone || "UTC").dateKey;
    const fromDate = c.req.query("from") || todayKey;
    const toDate = c.req.query("to") || fromDate;
    const filterEmployeeId = c.req.query("employeeId") || "";
    const filterDepartment = c.req.query("department") || "";
    const filterStatus = c.req.query("status") || "";

    const [empsRes, recsRes, eventsRes, adjsRes] = await Promise.all([
      db
        .from("project_employees")
        .select("id,employee_code,full_name,department,designation,status")
        .eq("project_id", projectId)
        .is("deleted_at", null)
        .order("full_name", { ascending: true }),
      db
        .from("project_attendance_records")
        .select("*")
        .eq("project_id", projectId)
        .gte("attendance_date", fromDate)
        .lte("attendance_date", toDate)
        .order("attendance_date", { ascending: false }),
      db
        .from("project_attendance_events")
        .select("*")
        .eq("project_id", projectId)
        .order("server_received_at", { ascending: false })
        .limit(100),
      db
        .from("project_events")
        .select("*")
        .eq("project_id", projectId)
        .eq("action", "attendance.manual_adjustment")
        .order("created_at", { ascending: false })
        .limit(50),
    ]);

    const employees = (empsRes.data ?? []) as Array<{
      id: string;
      employee_code: string;
      full_name: string;
      department: string | null;
      designation: string | null;
      status: string;
    }>;
    const empMap = new Map(employees.map((e) => [e.id, e]));
    const workingDays = extractWorkingDays(proj.settings);
    const holidays = extractHolidays(proj.settings);
    const holidaySet = new Set(holidays.map((h) => h.holidayDate));

    const dbRecords = (recsRes.data ?? []) as Array<Record<string, unknown>>;
    const dbRecKeyMap = new Map<string, Record<string, unknown>>();
    for (const r of dbRecords) {
      dbRecKeyMap.set(`${String(r.employee_id)}:${String(r.attendance_date)}`, r);
    }

    const dates = enumerateIsoDates(fromDate, toDate, 62);
    const combinedRows: Array<Record<string, unknown>> = [];

    for (const dateStr of dates.slice().reverse()) {
      const weekday = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
      const isWorkingDay = workingDays.includes(weekday) && !holidaySet.has(dateStr);

      for (const emp of employees) {
        const dept = emp.department ?? "General";
        if (filterEmployeeId && emp.id !== filterEmployeeId) continue;
        if (filterDepartment && dept !== filterDepartment) continue;

        const existing = dbRecKeyMap.get(`${emp.id}:${dateStr}`);
        if (existing) {
          if (filterStatus && String(existing.status) !== filterStatus) continue;
          combinedRows.push({
            ...existing,
            employeeCode: emp.employee_code,
            employeeName: emp.full_name,
            department: dept,
            roleTitle: emp.designation ?? "",
            is_manually_adjusted: Boolean(existing.notes),
            synthesized: false,
          });
        } else if (emp.status === "active" && isWorkingDay) {
          if (filterStatus && filterStatus !== "absent") continue;
          combinedRows.push({
            id: `synth:${emp.id}:${dateStr}`,
            project_id: projectId,
            employee_id: emp.id,
            attendance_date: dateStr,
            status: "absent",
            first_check_in_at: null,
            last_check_out_at: null,
            late_minutes: 0,
            early_departure: false,
            worked_minutes: 0,
            scan_count: 0,
            is_manually_adjusted: false,
            employeeCode: emp.employee_code,
            employeeName: emp.full_name,
            department: dept,
            roleTitle: emp.designation ?? "",
            synthesized: true,
          });
        }
      }
    }

    const enrichedEvents = ((eventsRes.data ?? []) as Array<Record<string, unknown>>)
      .filter((ev) => !filterEmployeeId || String(ev.employee_id) === filterEmployeeId)
      .map((ev) => {
        const emp = ev.employee_id ? empMap.get(String(ev.employee_id)) : undefined;
        return {
          ...ev,
          employeeName: emp?.full_name ?? null,
          employeeCode: emp?.employee_code ?? null,
          department: emp?.department ?? null,
        };
      });

    return c.json({
      from: fromDate,
      to: toDate,
      records: combinedRows,
      scanEvents: enrichedEvents,
      adjustments: adjsRes.data ?? [],
    });
  });

  /**
   * GET /api/projects/:projectId/attendly/employees/search
   * Server-side employee search for the Attendance Explorer: name, employee
   * code, department, designation, or RFID card UID — with an exact total so
   * the browser only ever receives the page it is displaying (never the full
   * roster, which matters at 1,000+ employees).
   */
  app.get("/:projectId/attendly/employees/search", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");
    const q = c.req.query("q") ?? "";
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 20, 1), 50);
    const offset = Math.max(Number(c.req.query("offset")) || 0, 0);

    // Same 404 as the other Attendly endpoints for foreign/unknown projects —
    // an empty result set must not leak whether the project exists.
    const { data: projectRow } = await db
      .from("projects")
      .select("id")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!projectRow) return c.json({ error: "Project not found." }, 404);

    const { employees, total } = await queryExplorerEmployees({
      db,
      accountId: auth.accountId,
      projectId,
      q,
      limit,
      offset,
    });
    return c.json({ employees, total, limit, offset, q });
  });

  /**
   * GET /api/projects/:projectId/attendly/explorer
   * Attendance Explorer rows with server-side date filtering (max 93 days),
   * server-side employee search + pagination, and an optional per-row status
   * filter (on_time | late | absent | incomplete). When `employeeId` is set
   * the response is that employee's daily history for the range; otherwise it
   * is the requested page of employees with one row per date.
   */
  app.get("/:projectId/attendly/explorer", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("id,timezone,settings")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!projRow) return c.json({ error: "Project not found." }, 404);
    const proj = projRow as {
      timezone: string;
      settings: Record<string, unknown> | null;
    };

    const timezone = proj.timezone || "UTC";
    const todayKey = resolveLocalWallTime(new Date(), timezone).dateKey;
    const fromDate = c.req.query("from") || todayKey;
    const toDate = c.req.query("to") || fromDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      return c.json({ error: "Invalid date range. Use YYYY-MM-DD." }, 400);
    }
    const dates = enumerateIsoDates(fromDate, toDate, 94);
    if (fromDate > toDate || dates.length > 93) {
      return c.json({ error: "Date range must be within 93 days." }, 400);
    }

    const q = c.req.query("q") ?? "";
    const employeeId = c.req.query("employeeId") || undefined;
    const statusFilter = (c.req.query("status") || "").trim();
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 25, 1), 100);
    const offset = Math.max(Number(c.req.query("offset")) || 0, 0);

    const { employees, total } = await queryExplorerEmployees({
      db,
      accountId: auth.accountId,
      projectId,
      q,
      employeeId,
      limit,
      offset,
    });
    if (employeeId && employees.length === 0) {
      return c.json({ error: "Employee not found." }, 404);
    }

    const rows = await buildAttendanceExplorerRows({
      db,
      projectId,
      employees,
      fromDate,
      toDate,
      timezone,
      policy: proj.settings,
      todayKey,
    });

    const filtered =
      statusFilter && statusFilter !== "all"
        ? rows.filter((row) => explorerRowMatchesStatus(row, statusFilter))
        : rows;

    return c.json({
      from: fromDate,
      to: toDate,
      timezone,
      q,
      employeeId: employeeId ?? null,
      status: statusFilter || null,
      limit,
      offset,
      totalEmployees: total,
      employees,
      rows: filtered,
    });
  });

  /**
   * GET /api/projects/:projectId/attendly/employees/:employeeId/summary
   * Individual Attendance Explorer report: identification (name, code,
   * department, active card), aggregates for the range (present/late/absent/
   * incomplete days, total worked and late minutes), and the full daily
   * history — all computed server-side for the requested range only.
   */
  app.get("/:projectId/attendly/employees/:employeeId/summary", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");
    const employeeId = c.req.param("employeeId");

    const { data: projRow } = await db
      .from("projects")
      .select("id,timezone,settings")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!projRow) return c.json({ error: "Project not found." }, 404);
    const proj = projRow as {
      timezone: string;
      settings: Record<string, unknown> | null;
    };

    const timezone = proj.timezone || "UTC";
    const todayKey = resolveLocalWallTime(new Date(), timezone).dateKey;
    const fromDate = c.req.query("from") || todayKey;
    const toDate = c.req.query("to") || fromDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      return c.json({ error: "Invalid date range. Use YYYY-MM-DD." }, 400);
    }
    const dates = enumerateIsoDates(fromDate, toDate, 94);
    if (fromDate > toDate || dates.length > 93) {
      return c.json({ error: "Date range must be within 93 days." }, 400);
    }

    const { employees } = await queryExplorerEmployees({
      db,
      accountId: auth.accountId,
      projectId,
      employeeId,
      limit: 1,
      offset: 0,
    });
    const employee = employees[0];
    if (!employee) return c.json({ error: "Employee not found." }, 404);

    const [{ data: cardRow }, rows] = await Promise.all([
      db
        .from("project_rfid_cards")
        .select("card_uid,status")
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .eq("employee_id", employeeId)
        .eq("status", "active")
        .limit(1)
        .maybeSingle(),
      buildAttendanceExplorerRows({
        db,
        projectId,
        employees: [employee],
        fromDate,
        toDate,
        timezone,
        policy: proj.settings,
        todayKey,
      }),
    ]);

    const statusFilter = (c.req.query("status") || "").trim();
    const filtered =
      statusFilter && statusFilter !== "all"
        ? rows.filter((row) => explorerRowMatchesStatus(row, statusFilter))
        : rows;

    let presentDays = 0;
    let lateDays = 0;
    let absentDays = 0;
    let incompleteDays = 0;
    let weekendDays = 0;
    let holidayDays = 0;
    let totalWorkedMinutes = 0;
    let totalLateMinutes = 0;
    for (const row of rows) {
      if (row.status === "weekend") weekendDays += 1;
      else if (row.status === "holiday") holidayDays += 1;
      else if (row.status === "absent") absentDays += 1;
      else {
        presentDays += 1;
        if (row.status === "late" || row.late_minutes > 0) lateDays += 1;
        totalWorkedMinutes += row.worked_minutes;
        totalLateMinutes += row.late_minutes;
      }
      if (row.incomplete) incompleteDays += 1;
    }

    return c.json({
      from: fromDate,
      to: toDate,
      timezone,
      employee: {
        ...employee,
        card_uid: (cardRow as { card_uid?: string } | null)?.card_uid ?? null,
      },
      summary: {
        presentDays,
        lateDays,
        absentDays,
        incompleteDays,
        weekendDays,
        holidayDays,
        totalWorkedMinutes,
        totalWorkedHours: (totalWorkedMinutes / 60).toFixed(2),
        totalLateMinutes,
        daysInRange: rows.length,
      },
      status: statusFilter || null,
      rows: filtered,
    });
  });

  /**
   * POST /api/projects/:projectId/attendly/records/adjust
   * Admin manual attendance create/edit with mandatory reason & immutable audit log in project_events.
   */
  app.post(
    "/:projectId/attendly/records/adjust",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = manualAdjustSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: "Invalid manual attendance adjustment.",
            details: parsed.error.flatten(),
          },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: empRow } = await db
        .from("project_employees")
        .select("id,full_name,employee_code")
        .eq("id", input.employeeId)
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .maybeSingle();

      if (!empRow) return c.json({ error: "Employee not found." }, 404);
      const emp = empRow as { id: string; full_name: string; employee_code: string };

      const { data: existingRow } = await db
        .from("project_attendance_records")
        .select("*")
        .eq("project_id", projectId)
        .eq("employee_id", input.employeeId)
        .eq("attendance_date", input.attendanceDate)
        .maybeSingle();

      const nowIso = new Date().toISOString();
      const defaultCheckIn =
        input.firstCheckInAt ?? `${input.attendanceDate}T09:00:00.000Z`;
      let workedMinutes = input.workedMinutes ?? 0;
      if (
        input.workedMinutes === undefined &&
        input.firstCheckInAt &&
        input.lastCheckOutAt
      ) {
        workedMinutes = Math.max(
          0,
          Math.round(
            (Date.parse(input.lastCheckOutAt) - Date.parse(input.firstCheckInAt)) /
              60_000
          )
        );
      }

      let savedRecord: Record<string, unknown>;
      const previousState = (existingRow as Record<string, unknown> | null) ?? null;

      if (existingRow) {
        const recId = String((existingRow as { id: string }).id);
        const { data: updated } = await db
          .from("project_attendance_records")
          .update({
            status: input.status,
            first_check_in_at:
              input.firstCheckInAt !== undefined && input.firstCheckInAt !== null
                ? input.firstCheckInAt
                : (existingRow as { first_check_in_at: string }).first_check_in_at,
            last_check_out_at:
              input.lastCheckOutAt !== undefined
                ? input.lastCheckOutAt
                : (existingRow as { last_check_out_at: string | null })
                    .last_check_out_at,
            late_minutes:
              input.lateMinutes ??
              (existingRow as { late_minutes: number }).late_minutes,
            worked_minutes: workedMinutes,
            notes: input.reason,
          })
          .eq("id", recId)
          .select("*")
          .single();
        savedRecord = (updated ?? existingRow) as Record<string, unknown>;
      } else {
        const { data: created } = await db
          .from("project_attendance_records")
          .insert({
            account_id: auth.accountId,
            project_id: projectId,
            employee_id: input.employeeId,
            attendance_date: input.attendanceDate,
            status: input.status,
            first_check_in_at: defaultCheckIn,
            last_check_out_at: input.lastCheckOutAt ?? null,
            late_minutes: input.lateMinutes ?? 0,
            worked_minutes: workedMinutes,
            notes: input.reason,
          })
          .select("*")
          .single();
        savedRecord = (created ?? {}) as Record<string, unknown>;
      }

      const recordId = String(savedRecord.id);

      await Promise.all([
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          actor_user_id: auth.userId,
          category: "attendance",
          action: "attendance.manual_adjustment",
          severity: "info",
          summary: `Manually adjusted ${emp.full_name} (${input.attendanceDate}) to "${input.status}": ${input.reason}`,
          metadata: {
            attendanceRecordId: recordId,
            employeeId: emp.id,
            employeeName: emp.full_name,
            employeeCode: emp.employee_code,
            attendanceDate: input.attendanceDate,
            status: input.status,
            reason: input.reason,
            previousState,
            newState: savedRecord,
          },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { adjustedRecordId: recordId, attendanceDate: input.attendanceDate },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({ record: savedRecord });
    }
  );

  /**
   * POST /api/projects/:projectId/attendly/records/reset
   * Resets attendance scan events and daily records for a project while preserving
   * all registered users (project_employees) and RFID card assignments (project_rfid_cards).
   */
  app.post(
    "/:projectId/attendly/records/reset",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = (await c.req.json().catch(() => null)) as { confirm?: string } | null;
      if (!body || body.confirm !== "RESET") {
        return c.json(
          { error: 'Explicit confirmation required. Pass { confirm: "RESET" }.' },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,name")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);

      const nowIso = new Date().toISOString();
      await Promise.all([
        db
          .from("project_attendance_events")
          .delete()
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId),
        db
          .from("project_attendance_records")
          .delete()
          .eq("project_id", projectId)
          .eq("account_id", auth.accountId),
      ]);

      await Promise.all([
        db.from("project_events").insert({
          project_id: projectId,
          account_id: auth.accountId,
          actor_user_id: auth.userId,
          category: "attendance",
          action: "attendance_log_reset",
          severity: "warn",
          summary:
            "Attendance scan logs and daily records were reset. Registered users and RFID cards were preserved.",
          metadata: { resetAt: nowIso },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { attendanceResetAt: nowIso },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      return c.json({ ok: true, resetAt: nowIso });
    }
  );

  /**
   * GET /api/projects/:projectId/attendly/reports/export
   * Exports CSV (`format=csv`), PDF (`format=pdf`), or structured summary
   * JSON (`format=json`) for daily/weekly/monthly/custom ranges. `employeeId`
   * limits the export to one employee (individual report); every format is
   * filtered to the requested date range server-side.
   */
  app.get("/:projectId/attendly/reports/export", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("id,name,timezone,settings")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();

    if (!projRow) return c.json({ error: "Project not found." }, 404);
    const proj = projRow as {
      id: string;
      name: string;
      timezone: string;
      settings: Record<string, unknown> | null;
    };

    const todayKey = resolveLocalWallTime(new Date(), proj.timezone || "UTC").dateKey;
    const fromDate = c.req.query("from") || todayKey;
    const toDate = c.req.query("to") || fromDate;
    const format = (c.req.query("format") || "json").toLowerCase();
    const employeeIdFilter = c.req.query("employeeId") || null;

    const [empsRes, recsRes] = await Promise.all([
      db
        .from("project_employees")
        .select("id,employee_code,full_name,department,designation,status")
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .order("full_name", { ascending: true }),
      db
        .from("project_attendance_records")
        .select("*")
        .eq("project_id", projectId)
        .eq("account_id", auth.accountId)
        .gte("attendance_date", fromDate)
        .lte("attendance_date", toDate)
        .order("attendance_date", { ascending: true }),
    ]);

    const allEmployees = (empsRes.data ?? []) as Array<{
      id: string;
      employee_code: string;
      full_name: string;
      department: string | null;
      designation: string | null;
      status: string;
    }>;
    const employees = employeeIdFilter
      ? allEmployees.filter((emp) => emp.id === employeeIdFilter)
      : allEmployees;
    if (employeeIdFilter && employees.length === 0) {
      return c.json({ error: "Employee not found." }, 404);
    }
    const records = (recsRes.data ?? []) as Array<{
      employee_id: string;
      attendance_date: string;
      status: AttendlyDailyStatus;
      first_check_in_at: string | null;
      last_check_out_at: string | null;
      late_minutes: number;
      worked_minutes: number;
      notes: string | null;
    }>;

    const recMap = new Map<string, (typeof records)[number]>();
    for (const r of records) {
      recMap.set(`${r.employee_id}:${r.attendance_date}`, r);
    }

    const workingDays = extractWorkingDays(proj.settings);
    const holidaySet = new Set(
      extractHolidays(proj.settings).map((h) => h.holidayDate)
    );
    const dates = enumerateIsoDates(fromDate, toDate, 93);

    const detailedRows: Array<{
      date: string;
      employeeCode: string;
      employeeName: string;
      department: string;
      status: AttendlyDailyStatus;
      checkIn: string;
      checkOut: string;
      lateMinutes: number;
      workedMinutes: number;
      workedHours: string;
      manuallyAdjusted: boolean;
      /** Present/late with no checkout on a day that has already ended. */
      incomplete: boolean;
      notes: string;
    }> = [];

    const employeeSummaries = employees.map((emp) => {
      let presentDays = 0;
      let lateDays = 0;
      let absentDays = 0;
      let totalWorkedMinutes = 0;
      let totalLateMinutes = 0;
      const dept = emp.department ?? "General";

      for (const d of dates) {
        const weekday = new Date(`${d}T12:00:00Z`).getUTCDay();
        const isWorkingDay = workingDays.includes(weekday) && !holidaySet.has(d);
        const rec = recMap.get(`${emp.id}:${d}`);

        if (rec) {
          if (
            rec.status === "present" ||
            rec.status === "late" ||
            rec.status === "checked_out"
          ) {
            presentDays += 1;
          }
          if (rec.status === "late") lateDays += 1;
          if (rec.status === "absent") absentDays += 1;
          totalWorkedMinutes += rec.worked_minutes ?? 0;
          totalLateMinutes += rec.late_minutes ?? 0;

          detailedRows.push({
            date: d,
            employeeCode: emp.employee_code,
            employeeName: emp.full_name,
            department: dept,
            status: rec.status,
            checkIn:
              rec.first_check_in_at && rec.status !== "absent"
                ? resolveLocalWallTime(new Date(rec.first_check_in_at), proj.timezone)
                    .timeLabel
                : "",
            checkOut: rec.last_check_out_at
              ? resolveLocalWallTime(new Date(rec.last_check_out_at), proj.timezone)
                  .timeLabel
              : "",
            lateMinutes: rec.late_minutes ?? 0,
            workedMinutes: rec.worked_minutes ?? 0,
            workedHours: ((rec.worked_minutes ?? 0) / 60).toFixed(2),
            manuallyAdjusted: Boolean(rec.notes),
            incomplete:
              (rec.status === "present" || rec.status === "late") &&
              !rec.last_check_out_at &&
              d < todayKey,
            notes: rec.notes ?? "",
          });
        } else if (emp.status === "active" && isWorkingDay) {
          absentDays += 1;
          detailedRows.push({
            date: d,
            employeeCode: emp.employee_code,
            employeeName: emp.full_name,
            department: dept,
            status: "absent",
            checkIn: "",
            checkOut: "",
            lateMinutes: 0,
            workedMinutes: 0,
            workedHours: "0.00",
            manuallyAdjusted: false,
            incomplete: false,
            notes: "",
          });
        }
      }

      return {
        employeeId: emp.id,
        employeeCode: emp.employee_code,
        employeeName: emp.full_name,
        department: dept,
        presentDays,
        lateDays,
        absentDays,
        totalWorkedMinutes,
        totalWorkedHours: (totalWorkedMinutes / 60).toFixed(2),
        totalLateMinutes,
      };
    });

    if (format === "pdf") {
      const pdfBytes = buildPdfTable({
        title: employeeIdFilter
          ? `Individual Attendance Report — ${employees[0]?.full_name ?? ""}`
          : "All-Employee Attendance Report",
        subtitle: `${proj.name} · ${fromDate} to ${toDate} · ${proj.timezone || "UTC"} · generated ${new Date().toISOString().slice(0, 10)}`,
        columns: [
          { header: "Date", width: 62 },
          { header: "Employee", width: 108 },
          { header: "Department", width: 80 },
          { header: "Status", width: 58 },
          { header: "Check In", width: 58 },
          { header: "Check Out", width: 58 },
          { header: "Late", width: 34 },
          { header: "Hours", width: 40 },
          { header: "Missing Checkout", width: 66 },
          { header: "Notes", width: 90 },
        ],
        rows: detailedRows.map((row) => [
          row.date,
          `${row.employeeName} (${row.employeeCode})`,
          row.department,
          row.status,
          row.checkIn,
          row.checkOut,
          String(row.lateMinutes),
          row.workedHours,
          row.incomplete ? "Yes" : "No",
          row.notes,
        ]),
        footer: `${detailedRows.length} rows · Attendly · ${proj.name}`,
      });
      const suffix = employeeIdFilter ? "employee" : "report";
      return new Response(Buffer.from(pdfBytes), {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="attendly-${suffix}-${fromDate}-to-${toDate}.pdf"`,
        },
      });
    }

    if (format === "csv") {
      const headers = [
        "Date",
        "Employee ID",
        "Employee Name",
        "Department",
        "Status",
        "Check In",
        "Check Out",
        "Late Minutes",
        "Worked Hours",
        "Manually Adjusted",
        "Missing Checkout",
        "Notes",
      ];
      const csvLines = [
        headers.join(","),
        ...detailedRows.map((row) =>
          [
            row.date,
            row.employeeCode,
            row.employeeName,
            row.department,
            row.status,
            row.checkIn,
            row.checkOut,
            row.lateMinutes,
            row.workedHours,
            row.manuallyAdjusted ? "Yes" : "No",
            row.incomplete ? "Yes" : "No",
            row.notes,
          ]
            .map(escapeCsvCell)
            .join(",")
        ),
      ];
      return new Response(csvLines.join("\r\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="attendly-${employeeIdFilter ? "employee" : "report"}-${fromDate}-to-${toDate}.csv"`,
        },
      });
    }

    return c.json({
      projectName: proj.name,
      timezone: proj.timezone,
      from: fromDate,
      to: toDate,
      generatedAt: new Date().toISOString(),
      employeeSummaries,
      detailedRows,
    });
  });

  // =========================================================================
  // SHIFTS, DEPARTMENTS & HOLIDAYS (Stored cleanly in project settings JSONB)
  // =========================================================================

  /**
   * GET /api/projects/:projectId/attendly/policy
   * The workspace attendance policy as the board caches it, with its version and
   * a fingerprint. Admin-only view includes the version history.
   */
  app.get("/:projectId/attendly/policy", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const { data: projRow } = await db
      .from("projects")
      .select("id,timezone,settings,updated_at,board_instance_id")
      .eq("id", projectId)
      .eq("account_id", auth.accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (!projRow) return c.json({ error: "Project not found." }, 404);

    const row = projRow as {
      id: string;
      timezone: string;
      settings: Record<string, unknown> | null;
      board_instance_id: string | null;
    };
    const policy = sanitizeAttendlyPolicy(row.settings);
    const version = currentPolicyVersion(row.settings);
    const fingerprint = computeAttendancePolicyFingerprint(policy);

    const [{ data: history }, { data: boardRow }] = await Promise.all([
      db
        .from("project_attendance_policy_versions")
        .select("version,fingerprint,policy,created_at,changed_by")
        .eq("project_id", projectId)
        .order("version", { ascending: false })
        .limit(25),
      row.board_instance_id
        ? db
            .from("board_instances")
            .select("status,mqtt_connected,pending_config_sync,last_config_published_at")
            .eq("id", row.board_instance_id)
            .eq("account_id", auth.accountId)
            .is("deleted_at", null)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    const board = boardRow as {
      status: string | null;
      mqtt_connected: boolean | null;
      pending_config_sync: boolean | null;
      last_config_published_at: string | null;
    } | null;

    return c.json({
      policy,
      version,
      fingerprint,
      timezone: row.timezone,
      workingDays: extractWorkingDays(row.settings),
      history: history ?? [],
      // Where the assigned reader stands right now, so Settings can show the
      // real synchronization state instead of a hopeful guess.
      boardSync: {
        assigned: Boolean(row.board_instance_id && board),
        online: Boolean(board && (board.status === "online" || board.mqtt_connected === true)),
        pendingConfigSync: Boolean(board?.pending_config_sync),
        lastPublishedAt: board?.last_config_published_at ?? null,
      },
    });
  });

  /**
   * PUT /api/projects/:projectId/attendly/policy
   * Saves the attendance policy the workspace owner configured.
   *
   * Only the policy fields are accepted: an unknown key is a 400 rather than a
   * silent no-op, because a typo in a settings key would otherwise look like a
   * saved setting that does nothing.
   */
  app.put(
    "/:projectId/attendly/policy",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = attendlyPolicyPatchSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: "Invalid attendance policy.",
            details: parsed.error.flatten(),
          },
          400
        );
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,settings,timezone,board_instance_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!projRow) return c.json({ error: "Project not found." }, 404);

      const existing = projRow as {
        id: string;
        settings: Record<string, unknown> | null;
        timezone: string;
        board_instance_id: string | null;
      };

      const patch: Record<string, unknown> = { ...parsed.data };
      // The workspace timezone lives on the project row *and* inside the policy
      // (the board only caches settings). Keep both in step.
      if (parsed.data.timezone !== undefined) patch.timezone = parsed.data.timezone;

      const mergedSettings = mergeProjectSettings(existing.settings, patch);
      const previousVersion = currentPolicyVersion(existing.settings);
      const nextVersion = currentPolicyVersion(mergedSettings);
      const changed = previousVersion !== nextVersion;

      const nowIso = new Date().toISOString();
      const { data: updated, error: updateErr } = await db
        .from("projects")
        .update({
          settings: mergedSettings,
          ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone } : {}),
          last_activity_at: nowIso,
        })
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .select("id,settings,timezone")
        .single();

      if (updateErr || !updated) {
        return c.json(
          { error: updateErr?.message ?? "Failed to save the attendance policy." },
          500
        );
      }

      await recordPolicyVersion(db, {
        accountId: auth.accountId,
        projectId,
        settings: mergedSettings,
        changedBy: auth.userId,
      });

      // Push the new policy + card cache to the board right away when it is
      // connected; a board that is offline picks it up on reconnect. The
      // outcome is reported back to Settings so the operator sees whether the
      // reader actually received the change — a failed push is surfaced, not
      // swallowed, and can be retried without re-saving the policy.
      let boardSync: Record<string, unknown>;
      if (!existing.board_instance_id) {
        boardSync = {
          assigned: false,
          attempted: false,
          published: false,
          queuedForReconnect: false,
          skippedReason: "no_board",
          error: null,
        };
      } else if (!changed) {
        boardSync = {
          assigned: true,
          attempted: false,
          published: false,
          queuedForReconnect: false,
          skippedReason: "unchanged",
          error: null,
        };
      } else {
        try {
          const result = await syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
            accountId: auth.accountId,
            boardInstanceId: existing.board_instance_id,
            reason: "explicit_sync",
          });
          boardSync = {
            assigned: true,
            attempted: true,
            published: result.published,
            queuedForReconnect: result.queuedForReconnect,
            skippedReason: result.skippedReason ?? null,
            error: null,
          };
        } catch (err) {
          boardSync = {
            assigned: true,
            attempted: true,
            published: false,
            queuedForReconnect: false,
            skippedReason: null,
            error:
              err instanceof Error ? err.message : "Could not push the policy to the reader.",
          };
        }
      }

      await Promise.all([
        db.from("project_events").insert({
          account_id: auth.accountId,
          project_id: projectId,
          board_instance_id: existing.board_instance_id,
          actor_user_id: auth.userId,
          category: "settings",
          action: changed ? "attendance.policy_updated" : "attendance.policy_saved",
          severity: "info",
          summary: changed
            ? `Attendance policy updated to version ${nextVersion}.`
            : "Attendance policy saved (no behavioural change).",
          metadata: {
            version: nextVersion,
            previousVersion,
            fingerprint: computeAttendancePolicyFingerprint(
              sanitizeAttendlyPolicy(mergedSettings)
            ),
          },
        }),
        publishRealtimeEvents(c.env ?? {}, deps, auth.accountId, [
          makeRealtimeEvent(
            "project",
            "updated",
            projectId,
            { attendancePolicyVersion: nextVersion },
            "confirmed",
            nowIso
          ),
        ]),
      ]);

      const policy = sanitizeAttendlyPolicy(mergedSettings);
      return c.json({
        ok: true,
        policy,
        version: nextVersion,
        fingerprint: computeAttendancePolicyFingerprint(policy),
        changed,
        timezone: (updated as { timezone: string }).timezone,
        boardSync,
      });
    }
  );

  /**
   * POST /api/projects/:projectId/attendly/policy/sync
   *
   * Re-pushes the current config snapshot to the assigned reader. Settings
   * uses this as the "Retry" after a failed or queued policy sync, so the
   * operator does not have to re-save an unchanged policy just to trigger a
   * delivery attempt. The outcome (published / queued / error) is returned
   * rather than thrown, because a completed attempt with a bad outcome is a
   * reportable result, not a transport failure.
   */
  app.post(
    "/:projectId/attendly/policy/sync",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const deps = c.get("deps") ?? {};
      const projectId = c.req.param("projectId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,board_instance_id")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!projRow) return c.json({ error: "Project not found." }, 404);

      const boardInstanceId = (projRow as { board_instance_id: string | null })
        .board_instance_id;
      if (!boardInstanceId) {
        return c.json({
          boardSync: {
            assigned: false,
            attempted: false,
            published: false,
            queuedForReconnect: false,
            skippedReason: "no_board",
            error: null,
          },
        });
      }

      try {
        const result = await syncControllerConfigSnapshot(db, c.env ?? {}, deps, {
          accountId: auth.accountId,
          boardInstanceId,
          reason: "explicit_sync",
        });
        return c.json({
          boardSync: {
            assigned: true,
            attempted: true,
            published: result.published,
            queuedForReconnect: result.queuedForReconnect,
            skippedReason: result.skippedReason ?? null,
            error: null,
          },
        });
      } catch (err) {
        return c.json({
          boardSync: {
            assigned: true,
            attempted: true,
            published: false,
            queuedForReconnect: false,
            skippedReason: null,
            error: err instanceof Error ? err.message : "Could not push the policy to the reader.",
          },
        });
      }
    }
  );

  app.get("/:projectId/attendly/schedules", async (c) => {
    const auth = c.get("userAuth")!;
    const db = c.get("db");
    const projectId = c.req.param("projectId");

    const [projRes, empsRes] = await Promise.all([
      db
        .from("projects")
        .select("id,timezone,settings")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle(),
      db
        .from("project_employees")
        .select("department")
        .eq("project_id", projectId)
        .is("deleted_at", null),
    ]);

    if (!projRes.data) return c.json({ error: "Project not found." }, 404);
    const settings = (projRes.data as { settings: Record<string, unknown> | null })
      .settings;
    const departments = Array.from(
      new Set(
        ((empsRes.data ?? []) as Array<{ department: string | null }>)
          .map((e) => e.department)
          .filter((v): v is string => Boolean(v))
      )
    ).sort();

    return c.json({
      timezone: (projRes.data as { timezone: string }).timezone,
      policy: sanitizeAttendlyPolicy(settings),
      workingDays: extractWorkingDays(settings),
      shifts: extractShifts(settings),
      holidays: extractHolidays(settings),
      departments,
    });
  });

  app.post(
    "/:projectId/attendly/shifts",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = shiftCreateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "Invalid shift schedule." }, 400);
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: projRow } = await db
        .from("projects")
        .select("id,settings")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const prevSettings = (projRow as { settings: Record<string, unknown> | null })
        .settings;
      let shifts = extractShifts(prevSettings);
      if (input.isDefault) {
        shifts = shifts.map((s) => ({ ...s, isDefault: false }));
      }
      const newShift: StoredShiftDefinition = {
        id: `shift-${Date.now().toString(36)}`,
        name: input.name,
        startTime: input.startTime,
        endTime: input.endTime,
        gracePeriodMinutes: input.gracePeriodMinutes,
        earlyCheckoutMinutes: input.earlyCheckoutMinutes,
        workingDays: input.workingDays,
        isDefault: input.isDefault,
      };
      shifts.push(newShift);

      const nextSettings = mergeProjectSettings(prevSettings, {
        shifts,
        ...(input.isDefault
          ? {
              workStartTime: input.startTime,
              workEndTime: input.endTime,
              lateGraceMinutes: input.gracePeriodMinutes,
              earlyDepartureGraceMinutes: input.earlyCheckoutMinutes,
              workingDays: input.workingDays,
            }
          : {}),
      });

      await db
        .from("projects")
        .update({ settings: nextSettings, last_activity_at: new Date().toISOString() })
        .eq("id", projectId);

      return c.json({ shift: newShift }, 201);
    }
  );

  app.delete(
    "/:projectId/attendly/shifts/:shiftId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const shiftId = c.req.param("shiftId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,settings")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const prevSettings = (projRow as { settings: Record<string, unknown> | null })
        .settings;
      const shifts = extractShifts(prevSettings).filter((s) => s.id !== shiftId);
      const nextSettings = mergeProjectSettings(prevSettings, { shifts });

      await db.from("projects").update({ settings: nextSettings }).eq("id", projectId);

      return c.json({ ok: true });
    }
  );

  app.post(
    "/:projectId/attendly/holidays",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = holidayCreateSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "Invalid holiday entry." }, 400);
      }

      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const input = parsed.data;

      const { data: projRow } = await db
        .from("projects")
        .select("id,settings")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const prevSettings = (projRow as { settings: Record<string, unknown> | null })
        .settings;
      const holidays = extractHolidays(prevSettings);
      if (holidays.some((h) => h.holidayDate === input.holidayDate)) {
        return c.json({ error: "Holiday already exists on that date." }, 409);
      }

      const newHoliday: StoredHolidayDefinition = {
        id: `hol-${Date.now().toString(36)}`,
        holidayDate: input.holidayDate,
        name: input.name,
        isRecurringAnnual: input.isRecurringAnnual,
      };
      holidays.push(newHoliday);
      holidays.sort((a, b) => a.holidayDate.localeCompare(b.holidayDate));

      const nextSettings = mergeProjectSettings(prevSettings, { holidays });
      await db.from("projects").update({ settings: nextSettings }).eq("id", projectId);

      return c.json({ holiday: newHoliday }, 201);
    }
  );

  app.delete(
    "/:projectId/attendly/holidays/:holidayId",
    requireStaffRole("owner", "administrator"),
    async (c) => {
      const auth = c.get("userAuth")!;
      const db = c.get("db");
      const projectId = c.req.param("projectId");
      const holidayId = c.req.param("holidayId");

      const { data: projRow } = await db
        .from("projects")
        .select("id,settings")
        .eq("id", projectId)
        .eq("account_id", auth.accountId)
        .is("deleted_at", null)
        .maybeSingle();

      if (!projRow) return c.json({ error: "Project not found." }, 404);
      const prevSettings = (projRow as { settings: Record<string, unknown> | null })
        .settings;
      const holidays = extractHolidays(prevSettings).filter((h) => h.id !== holidayId);
      const nextSettings = mergeProjectSettings(prevSettings, { holidays });
      await db.from("projects").update({ settings: nextSettings }).eq("id", projectId);

      return c.json({ ok: true });
    }
  );

  return app;
}
