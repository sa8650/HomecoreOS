import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import { WaterTankVisualization } from "./WaterTankVisualization";

afterEach(() => cleanup());

describe("WaterTankVisualization", () => {
  it("renders uncalibrated learning without fabricating a percentage or volume", () => {
    render(<WaterTankVisualization name="Roof Tank" isOnline distanceMm={2410} lastReadingAt={null} tank={{ calibrationStatus: "learning", levelPct: null, volumeLiters: null }} />);
    expect(screen.getByText("Learning · raw distance only")).toBeInTheDocument();
    expect(screen.getByText("2410 mm")).toBeInTheDocument();
    expect(screen.getByText("Not calibrated")).toBeInTheDocument();
    expect(screen.queryByText(/%$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ L$/)).not.toBeInTheDocument();
    expect(screen.getByText("Level not yet established")).toBeInTheDocument();
  });

  it("shows provisional and learned relative levels, volume and threshold warnings", () => {
    const { rerender } = render(<WaterTankVisualization name="Roof Tank" isOnline distanceMm={890} lastReadingAt="2026-01-01T12:00:00Z" tank={{ calibrationStatus: "provisional", levelPct: 72.5, relativeEstimate: true, volumeLiters: 217.5 }} config={{ alertsEnabled: true, lowWaterThresholdPct: 20, highWaterThresholdPct: 90, shape: "vertical_cylinder" }} />);
    expect(screen.getByText(/Provisional · relative estimate/)).toBeInTheDocument();
    expect(screen.getByLabelText("Tank water level 72.5%")).toBeInTheDocument();
    expect(screen.getByText("Relative estimate; physical endpoints unconfirmed")).toBeInTheDocument();
    expect(screen.getByText("Estimated remaining")).toBeInTheDocument();
    expect(screen.getByText("217.5 L")).toBeInTheDocument();
    rerender(<WaterTankVisualization name="Roof Tank" isOnline={false} distanceMm={890} lastReadingAt={null} tank={{ calibrationStatus: "learned", levelPct: 95, volumeLiters: null }} config={{ alertsEnabled: true, lowWaterThresholdPct: 20, highWaterThresholdPct: 90 }} />);
    expect(screen.getByText("Learned · relative estimate")).toBeInTheDocument();
    expect(screen.getByText("High water / overflow")).toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();
  });

  it("offers backend manual recalibration for authorized managers", async () => {
    const onRecalibrate = vi.fn().mockResolvedValue(undefined);
    render(<WaterTankVisualization name="Tank" isOnline distanceMm={1200} lastReadingAt={null} tank={{ calibrationStatus: "provisional", levelPct: 20 }} canManage onRecalibrate={onRecalibrate} />);
    fireEvent.click(screen.getByRole("button", { name: "Recalibrate" }));
    await vi.waitFor(() => expect(onRecalibrate).toHaveBeenCalledOnce());
  });
});
