export type WaterTankShape = "vertical_cylinder" | "rectangular" | "horizontal_cylinder" | "custom_unknown";
export type WaterCalibrationStatus = "learning" | "provisional" | "learned";

export interface WaterTankConfig {
  automaticMode: boolean;
  shape: WaterTankShape;
  capacityLiters?: number | null;
  internalHeightMm?: number | null;
  diameterMm?: number | null;
  internalLengthMm?: number | null;
  internalWidthMm?: number | null;
  mountingOffsetMm?: number | null;
  alertsEnabled: boolean;
  lowWaterThresholdPct?: number | null;
  highWaterThresholdPct?: number | null;
}

export interface WaterTankCalibration {
  version: 1;
  status: WaterCalibrationStatus;
  observedEmptyDistanceMm: number | null;
  observedFullDistanceMm: number | null;
  confirmedEmptyDistanceMm: number | null;
  confirmedFullDistanceMm: number | null;
  stableSamples: number;
  filteredSamples: number[];
  pendingOutlierSamples: number[];
  stableWindow: number[];
  previousStableDistanceMm: number | null;
  direction: -1 | 0 | 1;
  directionTravelMm: number;
  reversals: number;
  lowAlertActive: boolean;
  highAlertActive: boolean;
  updatedAt: string | null;
}

export interface WaterTankDerived {
  calibrationStatus: WaterCalibrationStatus;
  distanceMm: number;
  levelPct: number | null;
  relativeEstimate: boolean;
  volumeLiters: number | null;
  observedEmptyDistanceMm: number | null;
  observedFullDistanceMm: number | null;
  lastUpdatedAt: string;
}

export interface WaterTankProcessResult {
  calibration: WaterTankCalibration;
  derived: WaterTankDerived | null;
  accepted: boolean;
  alerts: Array<"low_water" | "high_water">;
}

export function initialWaterTankCalibration(): WaterTankCalibration {
  return {
    version: 1,
    status: "learning",
    observedEmptyDistanceMm: null,
    observedFullDistanceMm: null,
    confirmedEmptyDistanceMm: null,
    confirmedFullDistanceMm: null,
    stableSamples: 0,
    filteredSamples: [],
    pendingOutlierSamples: [],
    stableWindow: [],
    previousStableDistanceMm: null,
    direction: 0,
    directionTravelMm: 0,
    reversals: 0,
    lowAlertActive: false,
    highAlertActive: false,
    updatedAt: null,
  };
}

export function normalizeWaterTankCalibration(value: unknown): WaterTankCalibration {
  const initial = initialWaterTankCalibration();
  if (!value || typeof value !== "object") return initial;
  const raw = value as Partial<WaterTankCalibration>;
  const n = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : null;
  return {
    ...initial,
    ...raw,
    version: 1,
    status: raw.status === "learned" || raw.status === "provisional" ? raw.status : "learning",
    observedEmptyDistanceMm: n(raw.observedEmptyDistanceMm),
    observedFullDistanceMm: n(raw.observedFullDistanceMm),
    confirmedEmptyDistanceMm: n(raw.confirmedEmptyDistanceMm),
    confirmedFullDistanceMm: n(raw.confirmedFullDistanceMm),
    stableSamples: Math.max(0, Number(raw.stableSamples) || 0),
    filteredSamples: Array.isArray(raw.filteredSamples) ? raw.filteredSamples.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).slice(-5) : [],
    pendingOutlierSamples: Array.isArray(raw.pendingOutlierSamples) ? raw.pendingOutlierSamples.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).slice(-2) : [],
    stableWindow: Array.isArray(raw.stableWindow) ? raw.stableWindow.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).slice(-2) : [],
    previousStableDistanceMm: n(raw.previousStableDistanceMm),
    direction: raw.direction === -1 || raw.direction === 1 ? raw.direction : 0,
    directionTravelMm: Math.max(0, Number(raw.directionTravelMm) || 0),
    reversals: Math.max(0, Number(raw.reversals) || 0),
    lowAlertActive: raw.lowAlertActive === true,
    highAlertActive: raw.highAlertActive === true,
  };
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export function calculateWaterTankVolumeLiters(distanceMm: number, config: WaterTankConfig): number | null {
  const offset = config.mountingOffsetMm;
  // Without the measured distance from the sensor face to the tank's internal
  // top, relative AWLC bounds cannot be treated as physical endpoints.
  if (!Number.isFinite(distanceMm) || typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) return null;
  const headspaceMm = Math.max(0, distanceMm - offset);
  const capacity = positive(config.capacityLiters);
  const height = positive(config.internalHeightMm);
  const diameter = positive(config.diameterMm);
  const length = positive(config.internalLengthMm);

  if (config.shape === "vertical_cylinder" && height && diameter) {
    const fillHeight = Math.min(height, Math.max(0, height - headspaceMm));
    const geometricCapacityL = Math.PI * (diameter / 2) ** 2 * height / 1_000_000;
    return roundLiters((capacity ?? geometricCapacityL) * fillHeight / height);
  }
  if (config.shape === "rectangular" && height && positive(config.internalLengthMm) && positive(config.internalWidthMm)) {
    const fillHeight = Math.min(height, Math.max(0, height - headspaceMm));
    const geometricCapacityL = config.internalLengthMm! * config.internalWidthMm! * height / 1_000_000;
    return roundLiters((capacity ?? geometricCapacityL) * fillHeight / height);
  }
  if (config.shape === "horizontal_cylinder" && diameter && length) {
    const radius = diameter / 2;
    const waterDepth = Math.min(diameter, Math.max(0, diameter - headspaceMm));
    const radicand = Math.max(0, 2 * radius * waterDepth - waterDepth ** 2);
    const segmentArea = radius ** 2 * Math.acos((radius - waterDepth) / radius) - (radius - waterDepth) * Math.sqrt(radicand);
    const fullVolumeL = Math.PI * radius ** 2 * length / 1_000_000;
    const geometricFraction = segmentArea / (Math.PI * radius ** 2);
    return roundLiters((capacity ?? fullVolumeL) * geometricFraction);
  }
  // Unknown or incomplete geometry cannot yield a defensible physical volume.
  return null;
}

function positive(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
function percentageThreshold(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}
function roundLiters(value: number): number {
  return Math.round(value * 10) / 10;
}

export function processWaterTankReading(
  previous: unknown,
  distanceMm: number,
  config: WaterTankConfig,
  now = new Date().toISOString(),
): WaterTankProcessResult {
  const calibration = normalizeWaterTankCalibration(previous);
  if (!Number.isFinite(distanceMm) || distanceMm < 20 || distanceMm > 4000) {
    return { calibration, derived: null, accepted: false, alerts: [] };
  }

  let recent = [...calibration.filteredSamples, distanceMm].slice(-5);
  let filtered = median(recent);
  if (recent.length >= 4) {
    const priorMedian = median(recent.slice(0, -1));
    const outsideNoiseBand = Math.abs(distanceMm - priorMedian) > Math.max(250, priorMedian * 0.2);
    if (outsideNoiseBand) {
      const pending = [...calibration.pendingOutlierSamples, distanceMm].slice(-3);
      const pendingMedian = median(pending);
      const stableCandidate = pending.length >= 3 && pending.every((value) => Math.abs(value - pendingMedian) <= Math.max(35, pendingMedian * 0.025));
      if (!stableCandidate) {
        calibration.pendingOutlierSamples = pending;
        return { calibration, derived: null, accepted: false, alerts: [] };
      }
      // Three consecutive, mutually stable readings distinguish a real level
      // change from an isolated echo spike. Re-seed the short filter to move
      // promptly while preserving the learned extremes for validated expansion.
      recent = pending;
      filtered = pendingMedian;
      calibration.pendingOutlierSamples = [];
    } else {
      calibration.pendingOutlierSamples = [];
    }
  }
  calibration.filteredSamples = recent;
  calibration.stableWindow = [...calibration.stableWindow, filtered].slice(-3);
  if (calibration.stableWindow.length === 3) {
    const windowMin = Math.min(...calibration.stableWindow);
    const windowMax = Math.max(...calibration.stableWindow);
    const tolerance = Math.max(35, median(calibration.stableWindow) * 0.025);
    if (windowMax - windowMin <= tolerance) {
      const stableDistance = median(calibration.stableWindow);
      calibration.stableSamples += 3;
      calibration.stableWindow = [];
      const oldMin = calibration.observedFullDistanceMm;
      const oldMax = calibration.observedEmptyDistanceMm;
      calibration.observedFullDistanceMm = oldMin === null ? stableDistance : Math.min(oldMin, stableDistance);
      calibration.observedEmptyDistanceMm = oldMax === null ? stableDistance : Math.max(oldMax, stableDistance);

      if (calibration.previousStableDistanceMm !== null) {
        const delta = stableDistance - calibration.previousStableDistanceMm;
        const threshold = Math.max(20, ((calibration.observedEmptyDistanceMm ?? stableDistance) - (calibration.observedFullDistanceMm ?? stableDistance)) * 0.05);
        const nextDirection: -1 | 0 | 1 = delta > threshold ? 1 : delta < -threshold ? -1 : 0;
        if (nextDirection !== 0) {
          if (calibration.direction !== 0 && nextDirection !== calibration.direction && calibration.directionTravelMm >= Math.max(150, threshold * 4)) {
            calibration.reversals += 1;
            calibration.directionTravelMm = 0;
          } else if (calibration.direction === nextDirection) {
            calibration.directionTravelMm += Math.abs(delta);
          } else {
            calibration.directionTravelMm = Math.abs(delta);
          }
          calibration.direction = nextDirection;
        }
      }
      calibration.previousStableDistanceMm = stableDistance;
      const span = (calibration.observedEmptyDistanceMm ?? 0) - (calibration.observedFullDistanceMm ?? 0);
      calibration.status = span >= 150 && calibration.stableSamples >= 6
        ? calibration.stableSamples >= 30 && calibration.reversals >= 2 ? "learned" : "provisional"
        : "learning";
      calibration.updatedAt = now;
    } else {
      calibration.stableWindow = calibration.stableWindow.slice(-2);
    }
  }

  const empty = calibration.observedEmptyDistanceMm;
  const full = calibration.observedFullDistanceMm;
  const span = empty !== null && full !== null ? empty - full : 0;
  const usable = span >= 150 && calibration.status !== "learning";
  const levelPct = usable ? Math.round(Math.min(100, Math.max(0, ((empty! - filtered) / span) * 100)) * 10) / 10 : null;
  const alerts: Array<"low_water" | "high_water"> = [];
  if (levelPct !== null && config.alertsEnabled) {
    const low = percentageThreshold(config.lowWaterThresholdPct);
    const high = percentageThreshold(config.highWaterThresholdPct);
    if (low !== null) {
      if (!calibration.lowAlertActive && levelPct <= low) { alerts.push("low_water"); calibration.lowAlertActive = true; }
      else if (calibration.lowAlertActive && levelPct >= Math.min(100, low + 5)) calibration.lowAlertActive = false;
    }
    if (high !== null) {
      if (!calibration.highAlertActive && levelPct >= high) { alerts.push("high_water"); calibration.highAlertActive = true; }
      else if (calibration.highAlertActive && levelPct <= Math.max(0, high - 5)) calibration.highAlertActive = false;
    }
  }
  calibration.updatedAt = now;
  return {
    calibration,
    accepted: true,
    alerts,
    derived: {
      calibrationStatus: calibration.status,
      distanceMm: Math.round(filtered),
      levelPct,
      relativeEstimate: levelPct !== null && calibration.confirmedEmptyDistanceMm === null && calibration.confirmedFullDistanceMm === null,
      volumeLiters: calculateWaterTankVolumeLiters(filtered, config),
      observedEmptyDistanceMm: empty,
      observedFullDistanceMm: full,
      lastUpdatedAt: now,
    },
  };
}
