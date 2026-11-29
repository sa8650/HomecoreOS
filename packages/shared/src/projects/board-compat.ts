import { BOARD_CAPABILITIES } from "../board-capabilities";
import { validateGpioAssignment } from "../board-validation";
import { buildGpioPinSelectorModel } from "../gpio-pin-selector";
import {
  chipFamilyLabel,
  type BoardHeaderPin,
  type BoardProfileSpec,
  type GpioPinDefinition,
} from "../index";
import { readBoardLayoutFacts } from "../planner/board-capability";
import type {
  AttendlyDisplayType,
  AttendlyPinRole,
  ProjectBoardCompatibilityResult,
  ProjectBoardWiringPlan,
  ProjectPinConfig,
  ProjectPinRoleSpec,
  ProjectPinValidationIssue,
  ProjectResolvedWireConnection,
  ProjectTemplateDefinition,
} from "./types";

/**
 * Maps obsolete UI pin keys to canonical Attendly template pin role keys.
 * Used to migrate previously saved configurations without losing GPIO selections.
 */
export const LEGACY_ATTENDLY_PIN_KEY_ALIASES: Readonly<Record<string, AttendlyPinRole>> = {
  rfidSck: "rc522_sck",
  rfidMosi: "rc522_mosi",
  rfidMiso: "rc522_miso",
  rfidSda: "rc522_cs",
  rfidRst: "rc522_rst",
  buzzerPin: "buzzer",
  i2cSda: "display_sda",
  i2cScl: "display_scl",
};

function isValidGpioNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 54;
}

/**
 * Normalizes a saved or incoming project pin map onto canonical template pin role keys.
 * - Preserves valid canonical assignments.
 * - Migrates legacy UI alias keys into their canonical counterparts when the canonical
 *   key is absent or null.
 * - Strips obsolete legacy alias keys so they are never persisted again.
 */
export function normalizeProjectPinConfig(
  pinConfigInput?: ProjectPinConfig | Record<string, unknown> | null,
  template?: Pick<ProjectTemplateDefinition, "pinRoles"> | null
): ProjectPinConfig {
  if (!pinConfigInput || typeof pinConfigInput !== "object") {
    return {};
  }

  const normalized: ProjectPinConfig = {};
  const allowedRoles = template ? new Set(template.pinRoles.map((r) => r.role)) : null;

  // 1. Copy canonical / non-legacy keys first
  for (const [key, rawValue] of Object.entries(pinConfigInput)) {
    if (key in LEGACY_ATTENDLY_PIN_KEY_ALIASES) continue;
    if (allowedRoles && !allowedRoles.has(key)) continue;
    if (isValidGpioNumber(rawValue)) {
      normalized[key] = rawValue;
    } else if (rawValue === null) {
      normalized[key] = null;
    }
  }

  // 2. Migrate legacy aliases into canonical keys when canonical key is unset or null
  for (const [legacyKey, canonicalKey] of Object.entries(LEGACY_ATTENDLY_PIN_KEY_ALIASES)) {
    if (!(legacyKey in pinConfigInput)) continue;
    if (allowedRoles && !allowedRoles.has(canonicalKey)) continue;
    const legacyValue = pinConfigInput[legacyKey];
    const existingCanonical = normalized[canonicalKey];
    if (typeof existingCanonical === "number") continue;
    if (isValidGpioNumber(legacyValue)) {
      normalized[canonicalKey] = legacyValue;
    } else if (legacyValue === null && !(canonicalKey in normalized)) {
      normalized[canonicalKey] = null;
    }
  }

  return normalized;
}

interface LocatedHeaderPin {
  hp: BoardHeaderPin;
  side: "left" | "right" | "onboard";
  headerKey: string | null;
}

interface BoardLayoutIndex {
  byGpio: Map<number, LocatedHeaderPin>;
  rail3v3: LocatedHeaderPin | null;
  rail5v: LocatedHeaderPin | null;
  groundPins: LocatedHeaderPin[];
  powerRailsAvailable: string[];
  onboardFeaturesByPin: Map<number, { label: string; kind: string }>;
}

function boardDisplayName(board: BoardProfileSpec & { name?: string }): string {
  if (typeof board.name === "string" && board.name.trim().length > 0) {
    return board.name.trim();
  }
  const mfg = (board.manufacturer ?? "").trim();
  const model = (board.model ?? "").trim();
  if (mfg && model && !model.toLowerCase().startsWith(mfg.toLowerCase())) {
    return `${mfg} ${model}`;
  }
  return model || board.slug;
}

function indexBoardLayout(board: BoardProfileSpec): BoardLayoutIndex {
  const layout = board.board_layout ?? null;
  const byGpio = new Map<number, LocatedHeaderPin>();
  const groundPins: LocatedHeaderPin[] = [];
  let rail3v3: LocatedHeaderPin | null = null;
  let rail5v: LocatedHeaderPin | null = null;

  const visitHeader = (
    pins: BoardHeaderPin[] | undefined,
    side: "left" | "right"
  ) => {
    if (!pins) return;
    for (const hp of pins) {
      const headerKey = `${hp.headerName}:${hp.position}`;
      const entry: LocatedHeaderPin = { hp, side, headerKey };
      if (typeof hp.gpioPin === "number" && !byGpio.has(hp.gpioPin)) {
        byGpio.set(hp.gpioPin, entry);
      }
      if (hp.kind === "ground") {
        groundPins.push(entry);
      } else if (hp.kind === "power") {
        const label = `${hp.voltage ?? ""} ${hp.pinName ?? ""}`.toUpperCase();
        if (!rail3v3 && /(3\.3|3V3)/.test(label)) {
          rail3v3 = entry;
        }
        if (!rail5v && /(5V|VBUS|VIN)/.test(label)) {
          rail5v = entry;
        }
      }
    }
  };

  visitHeader(layout?.leftHeader?.pins, "left");
  visitHeader(layout?.rightHeader?.pins, "right");

  for (const hp of layout?.extraPads?.pins ?? []) {
    const entry: LocatedHeaderPin = { hp, side: "onboard", headerKey: null };
    if (typeof hp.gpioPin === "number" && !byGpio.has(hp.gpioPin)) {
      byGpio.set(hp.gpioPin, entry);
    }
    if (hp.kind === "ground") {
      groundPins.push(entry);
    } else if (hp.kind === "power") {
      const label = `${hp.voltage ?? ""} ${hp.pinName ?? ""}`.toUpperCase();
      if (!rail3v3 && /(3\.3|3V3)/.test(label)) {
        rail3v3 = entry;
      }
      if (!rail5v && /(5V|VBUS|VIN)/.test(label)) {
        rail5v = entry;
      }
    }
  }

  const onboardFeaturesByPin = new Map<
    number,
    { label: string; kind: string }
  >();
  for (const feat of layout?.onboardFeatures ?? []) {
    if (typeof feat.gpioPin === "number") {
      onboardFeaturesByPin.set(feat.gpioPin, {
        label: feat.label,
        kind: feat.kind,
      });
    }
  }

  const facts = readBoardLayoutFacts(board);
  return {
    byGpio,
    rail3v3,
    rail5v,
    groundPins,
    powerRailsAvailable: facts.powerRails,
    onboardFeaturesByPin,
  };
}

function isUartConsolePin(
  board: BoardProfileSpec,
  def: GpioPinDefinition,
  located?: LocatedHeaderPin
): boolean {
  const combined = `${def.label ?? ""} ${def.board_pin_name ?? ""} ${def.board_note ?? ""} ${
    located?.hp.pinName ?? ""
  } ${(located?.hp.aliases ?? []).join(" ")}`.toUpperCase();
  if (/\b(U0TXD|U0RXD|TXD0|RXD0|TX0|RX0|UART0)\b/.test(combined)) {
    return true;
  }
  if (board.chip_family === "esp32" && (def.pin === 1 || def.pin === 3)) {
    return true;
  }
  return false;
}

function scoreCandidatePinForRole(
  board: BoardProfileSpec,
  roleSpec: ProjectPinRoleSpec,
  pin: number,
  def: GpioPinDefinition,
  layoutIdx: BoardLayoutIndex
): number {
  let score = 100;
  const located = layoutIdx.byGpio.get(pin);
  const feat = layoutIdx.onboardFeaturesByPin.get(pin);

  // Dedicated onboard buzzer match (e.g., Waveshare 6CH Relay GPIO21 BUZZ)
  if (roleSpec.allowOnboardFeatureKind && feat?.kind === roleSpec.allowOnboardFeatureKind) {
    return 250;
  }

  if (located?.side === "left" || located?.side === "right") {
    score += 40;
  } else if (located?.side === "onboard") {
    score += 5;
  }

  const hay = [
    def.label ?? "",
    def.board_pin_name ?? "",
    def.board_note ?? "",
    located?.hp.pinName ?? "",
    ...(located?.hp.aliases ?? []),
  ]
    .join(" ")
    .toUpperCase();

  for (const alias of roleSpec.preferredAliases) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(hay)) {
      score += 55;
      break;
    }
  }

  if (roleSpec.busGroup === "spi" && def.capabilities.spi) {
    score += 20;
  }
  if (roleSpec.busGroup === "i2c" && def.capabilities.i2c) {
    score += 25;
  }

  if (def.restrictions.strapping_pin) score -= 45;
  if (isUartConsolePin(board, def, located)) score -= 50;
  if (feat && feat.kind !== roleSpec.allowOnboardFeatureKind) {
    score -= feat.kind === "relay" ? 120 : 60;
  }

  return score;
}

export function resolveDefaultProjectPinMap(
  board: BoardProfileSpec,
  template: ProjectTemplateDefinition,
  options?: { includeOptionalDisplay?: boolean }
): ProjectPinConfig {
  const includeDisplay = options?.includeOptionalDisplay ?? false;
  const layoutIdx = indexBoardLayout(board);
  const defByPin = new Map<number, GpioPinDefinition>(
    (board.gpio_definitions ?? []).map((d) => [d.pin, d])
  );

  const usedPins = new Set<number>();
  const result: ProjectPinConfig = {};

  const activeRoles = template.pinRoles.filter(
    (r) => r.required || (r.enabledWhenDisplay && includeDisplay)
  );
  const orderedRoles = [...activeRoles].sort((a, b) => {
    const weight = (r: ProjectPinRoleSpec): number => {
      if (r.allowOnboardFeatureKind) return 0;
      if (r.busGroup === "i2c") return 1;
      if (r.busGroup === "spi" && r.preferredAliases.length > 0) return 2;
      return 3;
    };
    return weight(a) - weight(b);
  });

  for (const roleSpec of orderedRoles) {
    let chosen: number | null = null;
    if (roleSpec.allowOnboardFeatureKind) {
      for (const [featPin, feat] of layoutIdx.onboardFeaturesByPin.entries()) {
        if (feat.kind !== roleSpec.allowOnboardFeatureKind || usedPins.has(featPin)) continue;
        const v = validateGpioAssignment({
          board,
          pin: featPin,
          requirement: roleSpec.requirement,
          usedPinsOnController: Array.from(usedPins),
        });
        if (v.valid) {
          chosen = featPin;
          break;
        }
      }
    }

    if (chosen === null) {
      const model = buildGpioPinSelectorModel({
        board,
        requirement: roleSpec.requirement,
        usedPins: Array.from(usedPins),
      });

      const selectable = model.entries.filter(
        (opt) => opt.selectable && !usedPins.has(opt.pin)
      );
      let bestScore = -Infinity;
      for (const opt of selectable) {
        const def = defByPin.get(opt.pin);
        if (!def) continue;
        const feat = layoutIdx.onboardFeaturesByPin.get(opt.pin);
        if (feat?.kind === "relay") continue;

        const sc = scoreCandidatePinForRole(board, roleSpec, opt.pin, def, layoutIdx);
        if (sc > bestScore) {
          bestScore = sc;
          chosen = opt.pin;
        }
      }
    }

    result[roleSpec.role] = chosen;
    if (chosen !== null) {
      usedPins.add(chosen);
    }
  }

  for (const roleSpec of template.pinRoles) {
    if (!(roleSpec.role in result)) {
      result[roleSpec.role] = null;
    }
  }

  return result;
}

export function evaluateBoardForProjectTemplate(
  board: BoardProfileSpec & {
    id?: string;
    is_available?: boolean | null;
    build_platform?: string | null;
  },
  template: ProjectTemplateDefinition
): ProjectBoardCompatibilityResult {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const req = template.boardRequirements;

  if (req.excludedChipFamilies.includes(board.chip_family)) {
    reasons.push(
      `${chipFamilyLabel(board.chip_family)} is excluded for ${template.name} (${template.firmware.displayName} requires native ESP32-family Wi-Fi + ESP-IDF support).`
    );
  }

  if (req.requiresWifi && board.supports_wifi === false) {
    reasons.push("Board lacks integrated Wi-Fi required for live MQTT cloud verification.");
  }

  if (board.build_platform && req.requiresEspIdf && board.build_platform !== "esp_idf") {
    reasons.push(
      `Build framework '${board.build_platform}' is incompatible with ${template.firmware.displayName} (requires esp_idf).`
    );
  }

  if (board.firmware_status === "unsupported") {
    reasons.push("Board firmware status is marked unsupported in the HomecoreOS catalog.");
  }

  if (board.verification_status === "needs_verification") {
    reasons.push("Board pinout verification is incomplete.");
  }

  const capEntry = BOARD_CAPABILITIES[board.slug];
  if (capEntry) {
    if (req.requiresWifi && !capEntry.radio.wifi) {
      reasons.push("Board capability profile disables Wi-Fi.");
    }
    if (req.requiresMqtt && !capEntry.radio.mqtt) {
      reasons.push("Board capability profile disables direct MQTT connectivity.");
    }
    if (req.requiresEspIdf && capEntry.firmware.framework !== "esp_idf") {
      reasons.push(
        `Capability registry specifies ${capEntry.firmware.framework} instead of esp_idf.`
      );
    }
  }

  const outSelector = buildGpioPinSelectorModel({
    board,
    requirement: "digital_out",
  });
  const layoutIdx = indexBoardLayout(board);
  const nonRelaySelectableCount = outSelector.entries.filter(
    (o) => o.selectable && layoutIdx.onboardFeaturesByPin.get(o.pin)?.kind !== "relay"
  ).length;

  const defaultPins = resolveDefaultProjectPinMap(board, template, {
    includeOptionalDisplay: false,
  });
  const missingRequiredRoles = template.pinRoles
    .filter((r) => r.required)
    .filter((r) => typeof defaultPins[r.role] !== "number");

  if (missingRequiredRoles.length > 0) {
    reasons.push(
      `Insufficient safe exposed GPIOs for required ${template.name} peripherals (${missingRequiredRoles
        .map((r) => r.terminalLabel)
        .join(", ")}).`
    );
  }

  const defaultPinsWithDisplay = resolveDefaultProjectPinMap(board, template, {
    includeOptionalDisplay: true,
  });
  const missingDisplayRoles = template.pinRoles
    .filter((r) => r.required || r.enabledWhenDisplay)
    .filter((r) => typeof defaultPinsWithDisplay[r.role] !== "number");
  const supportsOptionalDisplay = reasons.length === 0 && missingDisplayRoles.length === 0;

  if (reasons.length === 0 && !supportsOptionalDisplay) {
    warnings.push(
      "Compact header count supports RC522 + Buzzer cleanly, without extra free header pins for an optional I2C display."
    );
  }

  if (reasons.length === 0) {
    const defByPin = new Map((board.gpio_definitions ?? []).map((d) => [d.pin, d]));
    const strapUsed = template.pinRoles
      .filter((r) => r.required)
      .some((r) => {
        const p = defaultPins[r.role];
        return typeof p === "number" && Boolean(defByPin.get(p)?.restrictions.strapping_pin);
      });
    if (strapUsed) {
      warnings.push(
        "Compact header layout uses one or more boot strapping pins—avoid external pull-up/down conflicts during power-on."
      );
    }
  }

  const compatible = reasons.length === 0;
  const tier: ProjectBoardCompatibilityResult["tier"] = !compatible
    ? "incompatible"
    : supportsOptionalDisplay && nonRelaySelectableCount >= 10 && warnings.length === 0
      ? "recommended"
      : "compatible";

  return {
    boardSlug: board.slug,
    boardId: board.id,
    compatible,
    supportsOptionalDisplay,
    tier,
    reasons,
    warnings,
    safePinCount: nonRelaySelectableCount,
    defaultPins,
    defaultPinsWithDisplay,
    supportsBleProvisioning: Boolean(
      capEntry ? capEntry.radio.ble_provisioning : board.supports_ble
    ),
    supportsOta: board.supports_ota_rollback !== false,
  };
}

export function validateProjectPinAssignments(
  board: BoardProfileSpec & { name?: string },
  template: ProjectTemplateDefinition,
  pinConfig: ProjectPinConfig,
  displayType: AttendlyDisplayType = "none"
): {
  valid: boolean;
  errors: ProjectPinValidationIssue[];
  warnings: ProjectPinValidationIssue[];
} {
  const normalizedPinConfig = normalizeProjectPinConfig(pinConfig, template);
  const errors: ProjectPinValidationIssue[] = [];
  const warnings: ProjectPinValidationIssue[] = [];
  const includeDisplay = displayType !== "none";
  const layoutIdx = indexBoardLayout(board);
  const layoutFacts = readBoardLayoutFacts(board);
  const bName = boardDisplayName(board);

  const activeRoles = template.pinRoles.filter(
    (r) => r.required || (r.enabledWhenDisplay && includeDisplay)
  );

  const assignedRolesByPin = new Map<number, ProjectPinRoleSpec[]>();
  for (const roleSpec of activeRoles) {
    const raw = normalizedPinConfig[roleSpec.role];
    if (typeof raw !== "number" || !Number.isInteger(raw)) {
      errors.push({
        role: roleSpec.role,
        pin: null,
        severity: "error",
        message: `${roleSpec.componentName} (${roleSpec.terminalLabel}) requires a valid GPIO assignment.`,
      });
      continue;
    }
    const existing = assignedRolesByPin.get(raw) ?? [];
    existing.push(roleSpec);
    assignedRolesByPin.set(raw, existing);
  }

  for (const roleSpec of activeRoles) {
    const pin = normalizedPinConfig[roleSpec.role];
    if (typeof pin !== "number" || !Number.isInteger(pin)) continue;

    const claimants = assignedRolesByPin.get(pin) ?? [];
    if (claimants.length > 1) {
      const others = claimants
        .filter((c) => c.role !== roleSpec.role)
        .map((c) => `${c.componentName} ${c.terminalLabel}`)
        .join(", ");
      errors.push({
        role: roleSpec.role,
        pin,
        severity: "error",
        message: `GPIO${pin} conflict: assigned to both ${roleSpec.componentName} ${roleSpec.terminalLabel} and ${others}.`,
      });
      continue;
    }

    const otherUsed = new Set<number>();
    for (const [otherPin] of assignedRolesByPin.entries()) {
      if (otherPin !== pin) otherUsed.add(otherPin);
    }

    const check = validateGpioAssignment({
      board,
      pin,
      requirement: roleSpec.requirement,
      usedPinsOnController: Array.from(otherUsed),
    });
    if (!check.valid) {
      for (const errMsg of check.errors) {
        errors.push({
          role: roleSpec.role,
          pin,
          severity: "error",
          message: `${roleSpec.componentName} ${roleSpec.terminalLabel}: ${errMsg}`,
        });
      }
      continue;
    }

    const feat = layoutIdx.onboardFeaturesByPin.get(pin);
    const isAllowedOnboard =
      Boolean(roleSpec.allowOnboardFeatureKind) &&
      feat?.kind === roleSpec.allowOnboardFeatureKind;

    if (
      layoutFacts.headerPins &&
      !layoutFacts.headerPins.has(pin) &&
      !isAllowedOnboard
    ) {
      errors.push({
        role: roleSpec.role,
        pin,
        severity: "error",
        message: `GPIO${pin} is not exposed on ${bName}'s external headers for ${roleSpec.componentName} ${roleSpec.terminalLabel}.`,
      });
      continue;
    }

    if (feat?.kind === "relay") {
      errors.push({
        role: roleSpec.role,
        pin,
        severity: "error",
        message: `GPIO${pin} drives onboard ${feat.label} on ${bName} and cannot be wired to ${roleSpec.componentName}.`,
      });
      continue;
    }

    for (const w of check.warnings) {
      warnings.push({
        role: roleSpec.role,
        pin,
        severity: "warning",
        message: `${roleSpec.componentName} ${roleSpec.terminalLabel}: ${w}`,
      });
    }

    if (feat && !isAllowedOnboard) {
      warnings.push({
        role: roleSpec.role,
        pin,
        severity: "warning",
        message: `GPIO${pin} shares onboard ${feat.label} on ${bName}.`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

export function buildProjectBoardWiringPlan(
  board: BoardProfileSpec & { name?: string },
  template: ProjectTemplateDefinition,
  pinConfigInput?: ProjectPinConfig | null,
  displayType: AttendlyDisplayType = "none"
): ProjectBoardWiringPlan {
  const includeDisplay = displayType !== "none";
  const bName = boardDisplayName(board);
  const defaults = resolveDefaultProjectPinMap(board, template, {
    includeOptionalDisplay: includeDisplay,
  });

  const normalizedInput = normalizeProjectPinConfig(pinConfigInput, template);
  const mergedPins: ProjectPinConfig = { ...defaults };
  if (pinConfigInput) {
    for (const roleSpec of template.pinRoles) {
      if (roleSpec.role in normalizedInput && normalizedInput[roleSpec.role] !== undefined) {
        mergedPins[roleSpec.role] = normalizedInput[roleSpec.role] ?? null;
      }
    }
  }
  if (!includeDisplay) {
    for (const roleSpec of template.pinRoles) {
      if (roleSpec.enabledWhenDisplay && !roleSpec.required) {
        mergedPins[roleSpec.role] = null;
      }
    }
  }

  const validation = validateProjectPinAssignments(board, template, mergedPins, displayType);
  const layoutIdx = indexBoardLayout(board);
  const connections: ProjectResolvedWireConnection[] = [];

  const activePower = template.powerConnections.filter(
    (p) => p.required || (p.enabledWhenDisplay && includeDisplay)
  );
  let gndCursor = 0;
  for (const pSpec of activePower) {
    if (pSpec.rail === "GND") {
      const gnd =
        layoutIdx.groundPins.length > 0
          ? layoutIdx.groundPins[gndCursor % layoutIdx.groundPins.length]!
          : null;
      gndCursor += 1;
      const pinName = gnd?.hp.pinName ?? "GND";
      const posInfo =
        gnd && gnd.hp.headerName
          ? `${gnd.hp.headerName} pin ${gnd.hp.position} (${pinName})`
          : pinName;
      connections.push({
        id: pSpec.id,
        kind: "ground",
        role: pSpec.id,
        componentId: pSpec.componentId,
        componentName: pSpec.componentName,
        terminalLabel: pSpec.terminalLabel,
        signalLabel: "Common Ground (GND)",
        gpioPin: null,
        boardPinName: pinName,
        headerName: gnd?.hp.headerName ?? null,
        headerPosition: gnd?.hp.position ?? null,
        headerKey: gnd?.headerKey ?? null,
        side: gnd?.side ?? null,
        voltage: "0V GND",
        wireColor: pSpec.wireColor,
        instruction: `Connect ${pSpec.componentName} ${pSpec.terminalLabel} to ${bName} ${posInfo}.`,
        warnings: pSpec.safetyNote ? [pSpec.safetyNote] : [],
        valid: Boolean(gnd),
      });
    } else {
      const railAnchor = pSpec.rail === "3.3V" ? layoutIdx.rail3v3 : layoutIdx.rail5v;
      const pinName = railAnchor?.hp.pinName ?? pSpec.rail;
      const posInfo =
        railAnchor && railAnchor.hp.headerName
          ? `${railAnchor.hp.headerName} pin ${railAnchor.hp.position} (${pinName})`
          : `${pinName} rail`;
      connections.push({
        id: pSpec.id,
        kind: "power",
        role: pSpec.id,
        componentId: pSpec.componentId,
        componentName: pSpec.componentName,
        terminalLabel: pSpec.terminalLabel,
        signalLabel: `${pSpec.rail} Supply Rail`,
        gpioPin: null,
        boardPinName: pinName,
        headerName: railAnchor?.hp.headerName ?? null,
        headerPosition: railAnchor?.hp.position ?? null,
        headerKey: railAnchor?.headerKey ?? null,
        side: railAnchor?.side ?? null,
        voltage: pSpec.rail,
        wireColor: pSpec.wireColor,
        instruction: `Connect ${pSpec.componentName} ${pSpec.terminalLabel} to ${bName} ${posInfo}.`,
        warnings: pSpec.safetyNote ? [pSpec.safetyNote] : [],
        valid: Boolean(railAnchor),
      });
    }
  }

  const activeRoles = template.pinRoles.filter(
    (r) => r.required || (r.enabledWhenDisplay && includeDisplay)
  );
  for (const roleSpec of activeRoles) {
    const gpioPin = mergedPins[roleSpec.role] ?? null;
    const roleErrors = validation.errors.filter((e) => e.role === roleSpec.role);
    const roleWarnings = validation.warnings
      .filter((w) => w.role === roleSpec.role)
      .map((w) => w.message);

    const located = typeof gpioPin === "number" ? layoutIdx.byGpio.get(gpioPin) ?? null : null;
    const onboardFeat =
      typeof gpioPin === "number" ? layoutIdx.onboardFeaturesByPin.get(gpioPin) ?? null : null;
    const isOnboardDedicated =
      Boolean(roleSpec.allowOnboardFeatureKind) &&
      onboardFeat?.kind === roleSpec.allowOnboardFeatureKind;

    const boardPinName = isOnboardDedicated
      ? `Onboard ${onboardFeat?.label ?? "Buzzer"} (GPIO${gpioPin})`
      : located?.hp.pinName
        ? `${located.hp.pinName} (GPIO${gpioPin})`
        : typeof gpioPin === "number"
          ? `GPIO${gpioPin}`
          : "Unassigned";

    const instruction =
      typeof gpioPin !== "number"
        ? `Select a valid GPIO on ${bName} for ${roleSpec.componentName} ${roleSpec.terminalLabel}.`
        : isOnboardDedicated
          ? `Uses ${bName}'s built-in ${onboardFeat?.label ?? "buzzer"} on GPIO${gpioPin} (no external jumper required).`
          : located?.hp.headerName
            ? `Connect ${roleSpec.componentName} ${roleSpec.terminalLabel} to ${bName} ${located.hp.headerName} pin ${located.hp.position} (${located.hp.pinName} / GPIO${gpioPin}).`
            : `Connect ${roleSpec.componentName} ${roleSpec.terminalLabel} to ${bName} pad ${boardPinName}.`;

    connections.push({
      id: roleSpec.role,
      kind: "gpio",
      role: roleSpec.role,
      componentId: roleSpec.componentId,
      componentName: roleSpec.componentName,
      terminalLabel: roleSpec.terminalLabel,
      signalLabel: roleSpec.signalLabel,
      gpioPin,
      boardPinName,
      headerName: located?.hp.headerName ?? null,
      headerPosition: located?.hp.position ?? null,
      headerKey: located?.headerKey ?? null,
      side: isOnboardDedicated ? "onboard" : located?.side ?? null,
      voltage: "3.3V CMOS",
      wireColor: roleSpec.wireColor,
      instruction,
      warnings: [...roleErrors.map((e) => e.message), ...roleWarnings],
      valid: roleErrors.length === 0 && typeof gpioPin === "number",
    });
  }

  return {
    boardSlug: board.slug,
    boardName: bName,
    chipLabel: chipFamilyLabel(board.chip_family),
    valid: validation.valid,
    displayType,
    pinConfig: mergedPins,
    connections,
    errors: validation.errors,
    warnings: validation.warnings,
    powerRailsAvailable: layoutIdx.powerRailsAvailable,
  };
}
