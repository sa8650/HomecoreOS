import { useState } from "react";
import { RiRefreshLine, RiWaterFlashLine } from "@remixicon/react";
import { toast } from "sonner";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import { formatTimestamp, useEffectiveTimezone } from "@/lib/timezone";
import { ApiError } from "@/lib/api";

export interface WaterTankViewData {
  calibrationStatus?: "learning" | "provisional" | "learned";
  distanceMm?: number | null;
  levelPct?: number | null;
  relativeEstimate?: boolean;
  volumeLiters?: number | null;
  lastUpdatedAt?: string | null;
  observedEmptyDistanceMm?: number | null;
  observedFullDistanceMm?: number | null;
}

export interface WaterTankConfigurationView {
  shape?: string;
  alertsEnabled?: boolean;
  lowWaterThresholdPct?: number | null;
  highWaterThresholdPct?: number | null;
}

export function WaterTankVisualization({
  name,
  isOnline,
  distanceMm,
  lastReadingAt,
  tank,
  config,
  canManage = false,
  onRecalibrate,
}: {
  name: string;
  isOnline: boolean;
  distanceMm: number | null;
  lastReadingAt: string | null;
  tank: WaterTankViewData | null;
  config?: WaterTankConfigurationView;
  canManage?: boolean;
  onRecalibrate?: () => Promise<void>;
}) {
  const timezone = useEffectiveTimezone();
  const [recalibrating, setRecalibrating] = useState(false);
  const level = typeof tank?.levelPct === "number" && Number.isFinite(tank.levelPct)
    ? Math.max(0, Math.min(100, tank.levelPct)) : null;
  const calibration = tank?.calibrationStatus ?? "learning";
  const thresholdLow = config?.lowWaterThresholdPct;
  const thresholdHigh = config?.highWaterThresholdPct;
  const warning = config?.alertsEnabled && level !== null
    ? typeof thresholdLow === "number" && level <= thresholdLow
      ? "Low water"
      : typeof thresholdHigh === "number" && level >= thresholdHigh
        ? "High water / overflow"
        : null
    : null;
  const statusLabel = calibration === "learned" ? "Learned · relative estimate" : calibration === "provisional" ? "Provisional · relative estimate" : "Learning · raw distance only";

  async function recalibrate() {
    if (!onRecalibrate || recalibrating) return;
    setRecalibrating(true);
    try {
      await onRecalibrate();
      toast.success("Calibration restarted. The sensor will learn a new stable range.");
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : "Could not restart calibration.");
    } finally {
      setRecalibrating(false);
    }
  }

  return (
    <section className="space-y-3 border-t pt-3" aria-label={`${name} water tank`} data-testid="water-tank-visualization">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{name}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <RiWaterFlashLine className="size-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
            Water tank · HC-SR04
          </p>
        </div>
        <Badge variant={isOnline ? "success-light" : "warning-light"} radius="full">{isOnline ? "Online" : "Offline"}</Badge>
      </div>

      <div className="flex items-center gap-4 rounded-xl border bg-gradient-to-b from-cyan-50/70 to-background p-3 dark:from-cyan-950/25" data-shape={config?.shape ?? "custom_unknown"}>
        <div className="relative mx-auto h-40 w-28 shrink-0 overflow-hidden rounded-[1.3rem_1.3rem_0.9rem_0.9rem] border-2 border-slate-400/65 bg-slate-100/70 shadow-[inset_5px_0_10px_rgba(15,23,42,.08),inset_-5px_0_10px_rgba(15,23,42,.05),0_7px_18px_rgba(15,23,42,.08)] dark:border-slate-500/70 dark:bg-slate-900/60" aria-label={level === null ? "Tank level not calibrated" : `Tank water level ${level}%`}>
          <div className="absolute inset-x-2 top-2 bottom-2 overflow-hidden rounded-[0.8rem_0.8rem_0.55rem_0.55rem] border border-white/60 bg-white/25 dark:border-white/10 dark:bg-slate-950/20">
            {level !== null ? (
              <div className="water-tank-fill absolute inset-x-0 bottom-0 bg-gradient-to-b from-cyan-400/90 via-sky-500/90 to-blue-700/95 transition-[height] duration-1000 ease-out" style={{ height: `${level}%` }}>
                <div className="water-tank-wave absolute -top-2 left-[-30%] h-5 w-[160%] rounded-[45%] bg-cyan-100/65 dark:bg-cyan-100/45" />
                <div className="absolute inset-0 bg-gradient-to-r from-white/20 via-transparent to-slate-900/10" />
              </div>
            ) : (
              <div className="absolute inset-x-1 bottom-2 rounded-md border border-dashed border-slate-400/50 bg-slate-300/20 px-1 py-2 text-center text-[9px] leading-tight text-muted-foreground dark:bg-slate-500/10">Level not yet established</div>
            )}
            <div className="absolute inset-y-0 left-1/2 border-l border-white/25" />
          </div>
          <div className="absolute inset-x-0 top-0 h-2 rounded-full border border-slate-400/60 bg-slate-200/80 shadow-sm dark:border-slate-500/70 dark:bg-slate-700/80" />
          <div className="absolute inset-x-1 bottom-0 h-1 rounded-b-xl bg-slate-400/60 dark:bg-slate-600/70" />
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Water level</p>
            {level === null ? <p className="mt-0.5 text-lg font-semibold text-foreground">Not calibrated</p> : <p className="mt-0.5 text-2xl font-bold tabular-nums text-cyan-800 dark:text-cyan-300">{level}<span className="text-base">%</span></p>}
            {tank?.relativeEstimate && level !== null && <p className="text-[10px] text-muted-foreground">Relative estimate; physical endpoints unconfirmed</p>}
          </div>
          <div className="space-y-1 text-xs">
            <p className="text-muted-foreground">Distance <span className="font-semibold tabular-nums text-foreground">{typeof distanceMm === "number" ? `${distanceMm} mm` : "—"}</span></p>
            {typeof tank?.volumeLiters === "number" && <p className="text-muted-foreground">Estimated remaining <span className="font-semibold tabular-nums text-foreground">{tank.volumeLiters} L</span></p>}
            {warning && <Badge variant="warning" radius="full">{warning}</Badge>}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <Badge variant={calibration === "learned" ? "success-light" : calibration === "provisional" ? "warning-light" : "outline"} radius="full">{statusLabel}</Badge>
          <p className="text-[10px] text-muted-foreground">Last updated: {lastReadingAt ? formatTimestamp(lastReadingAt, timezone) : "No valid reading yet"}</p>
        </div>
        {canManage && onRecalibrate && <Button size="xs" variant="outline" onClick={() => void recalibrate()} disabled={recalibrating}>
          <RiRefreshLine className={`size-3.5 ${recalibrating ? "animate-spin" : ""}`} aria-hidden="true" />
          {recalibrating ? "Restarting…" : "Recalibrate"}
        </Button>}
      </div>
    </section>
  );
}
