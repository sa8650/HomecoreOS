import { describe, expect, it } from "vitest";
import {
  calculateWaterTankVolumeLiters,
  initialWaterTankCalibration,
  processWaterTankReading,
  type WaterTankConfig,
} from "../src/lib/water-tank";

const autoConfig: WaterTankConfig = {
  automaticMode: true,
  shape: "custom_unknown",
  alertsEnabled: false,
};

function feedPlateau(state: unknown, distance: number, config = autoConfig) {
  let result = processWaterTankReading(state, distance, config);
  for (let i = 1; i < 9; i++) result = processWaterTankReading(result.calibration, distance, config);
  return result;
}

describe("HC-SR04 adaptive water-tank calibration and volume", () => {
  it("keeps first readings in learning and does not invent a level or volume", () => {
    let state: unknown = initialWaterTankCalibration();
    for (let i = 0; i < 8; i++) state = processWaterTankReading(state, 2400, autoConfig).calibration;
    const reading = processWaterTankReading(state, 2400, autoConfig);
    expect(reading.derived?.calibrationStatus).toBe("learning");
    expect(reading.derived?.levelPct).toBeNull();
    expect(reading.derived?.volumeLiters).toBeNull();
    expect(reading.derived?.distanceMm).toBe(2400);
  });

  it("requires a stable range for provisional estimates and expands boundaries only from stable readings", () => {
    let result = feedPlateau(initialWaterTankCalibration(), 3000);
    result = feedPlateau(result.calibration, 2000);
    expect(result.derived?.calibrationStatus).toBe("provisional");
    expect(result.derived?.relativeEstimate).toBe(true);
    expect(result.derived?.levelPct).toBeGreaterThan(0);
    const expanded = feedPlateau(result.calibration, 1500);
    expect(expanded.calibration.observedFullDistanceMm).toBeLessThan(result.calibration.observedFullDistanceMm!);
    expect(expanded.derived?.levelPct).toBe(100);
  });

  it("rejects spikes, invalid distances and preserves accepted calibration", () => {
    const result = feedPlateau(initialWaterTankCalibration(), 2600);
    const before = result.calibration.observedEmptyDistanceMm;
    const spike = processWaterTankReading(result.calibration, 3900, autoConfig);
    expect(spike.accepted).toBe(false);
    expect(spike.calibration.observedEmptyDistanceMm).toBe(before);
    expect(processWaterTankReading(result.calibration, 12, autoConfig).accepted).toBe(false);
    expect(processWaterTankReading(result.calibration, 4200, autoConfig).accepted).toBe(false);
  });

  it("reaches learned after sufficient stable observations and repeated level reversals", () => {
    let state: unknown = initialWaterTankCalibration();
    for (const d of [3200, 2700, 2200, 1700, 2200, 2700, 3200, 2700, 2200, 1700, 2200, 2700]) {
      state = feedPlateau(state, d).calibration;
    }
    const final = processWaterTankReading(state, 2200, autoConfig);
    expect(final.calibration.stableSamples).toBeGreaterThanOrEqual(30);
    expect(final.calibration.reversals).toBeGreaterThanOrEqual(2);
    expect(final.calibration.status).toBe("learned");
  });

  it("calculates shape-aware physical volume from sensor-to-top offset and dimensions", () => {
    const vertical = calculateWaterTankVolumeLiters(500, {
      ...autoConfig, shape: "vertical_cylinder", mountingOffsetMm: 0, internalHeightMm: 1000, diameterMm: 1000,
    });
    expect(vertical).toBeCloseTo(Math.PI * 0.5 ** 2 * 0.5 * 1000, 1);
    expect(calculateWaterTankVolumeLiters(750, {
      ...autoConfig, shape: "rectangular", mountingOffsetMm: 0, capacityLiters: 400, internalHeightMm: 1000,
      internalLengthMm: 1000, internalWidthMm: 1000,
    })).toBe(100);
    const quarterDepth = calculateWaterTankVolumeLiters(750, {
      ...autoConfig, shape: "horizontal_cylinder", mountingOffsetMm: 0, diameterMm: 1000, internalLengthMm: 2000,
    });
    expect(quarterDepth).not.toBeCloseTo(250, 0);
    expect(quarterDepth).toBeGreaterThan(0);
    expect(calculateWaterTankVolumeLiters(50, { ...autoConfig, shape: "vertical_cylinder", internalHeightMm: 1000, diameterMm: 1000 })).toBeNull();
    expect(calculateWaterTankVolumeLiters(500, autoConfig)).toBeNull();
  });

  it("applies alert thresholds only after calibration and uses persisted hysteresis flags", () => {
    const config: WaterTankConfig = {
      ...autoConfig, shape: "vertical_cylinder", alertsEnabled: true,
      lowWaterThresholdPct: 20, highWaterThresholdPct: 90,
    };
    let result = feedPlateau(initialWaterTankCalibration(), 3000, config);
    result = feedPlateau(result.calibration, 2000, config);
    let state: unknown = result.calibration;
    let lowFired = false;
    for (let i = 0; i < 9; i++) {
      result = processWaterTankReading(state, 3000, config);
      state = result.calibration;
      lowFired ||= result.alerts.includes("low_water");
    }
    // The long-distance endpoint is observed empty (0%); low alert fires once.
    expect(result.derived?.levelPct).toBe(0);
    expect(lowFired).toBe(true);
    expect(result.calibration.lowAlertActive).toBe(true);
    const repeated = feedPlateau(result.calibration, 3000, config);
    expect(repeated.alerts).not.toContain("low_water");
  });
});
