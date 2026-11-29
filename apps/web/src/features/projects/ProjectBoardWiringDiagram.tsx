import { useMemo, useState } from "react";
import {
  RiAlertLine,
  RiCheckboxCircleLine,
  RiCpuLine,
  RiInformationLine,
} from "@remixicon/react";
import type {
  AttendlyDisplayType,
  BoardProfileSpec,
  ProjectBoardWiringPlan,
  ProjectResolvedWireConnection,
} from "@homecoreos/shared";
import {
  BoardVectorSvg,
  getBoardVectorVerticalLayout,
} from "@/components/boards/BoardVectorSvg";
import { Badge } from "@/components/reui/badge";
import type { BoardProfileItem } from "@/features/types";
import { cn } from "cn";

function toBoardProfileItem(spec: BoardProfileSpec): BoardProfileItem {
  return {
    id: spec.slug,
    slug: spec.slug,
    manufacturer: spec.manufacturer,
    model: spec.model,
    revision: spec.revision,
    chip_family: spec.chip_family,
    chip_variant: spec.chip_variant,
    flash_size_mb: spec.flash_size_mb,
    psram_size_mb: spec.psram_size_mb,
    usb_vid: spec.usb_vid ?? null,
    usb_pid: spec.usb_pid ?? null,
    description: `${spec.manufacturer} ${spec.model}`,
    is_available: true,
    catalog_category: spec.catalog_category,
    series: spec.series ?? null,
    image_url: spec.image_url ?? null,
    pinout_image_url: spec.pinout_image_url ?? null,
    docs_url: spec.docs_url ?? null,
    datasheet_url: spec.datasheet_url ?? null,
    verification_status: spec.verification_status,
    firmware_status: spec.firmware_status,
    board_layout: spec.board_layout,
    partition_scheme: spec.partition_scheme,
    psram_mode: spec.psram_mode,
    flash_mode: spec.flash_mode,
    flash_freq: spec.flash_freq,
    bootloader_offset: spec.bootloader_offset,
    ota_app_offset: spec.ota_app_offset,
    boot_button_gpio: spec.boot_button_gpio ?? undefined,
    usb_interface: spec.usb_interface,
    supports_wifi: spec.supports_wifi,
    supports_ble: spec.supports_ble,
    supports_ble_wifi_provisioning: spec.supports_ble_wifi_provisioning,
    supports_ota_rollback: spec.supports_ota_rollback,
    firmware_compat_key: spec.firmware_compat_key ?? null,
    connectivity_note: spec.connectivity_note ?? null,
    gpio_definitions: spec.gpio_definitions,
  };
}

export interface ProjectBoardWiringDiagramProps {
  boardSpec: BoardProfileSpec;
  wiringPlan: ProjectBoardWiringPlan;
  compact?: boolean;
}

function displayLabel(displayType: AttendlyDisplayType): string {
  if (displayType === "ssd1306_oled") return '0.96" SSD1306 I2C OLED';
  if (displayType === "hd44780_i2c") return "16x2 I2C LCD (PCF8574)";
  return "No External Display";
}

export function ProjectBoardWiringDiagram({
  boardSpec,
  wiringPlan,
  compact = false,
}: ProjectBoardWiringDiagramProps) {
  const [hoveredWireId, setHoveredWireId] = useState<string | null>(null);

  const boardItem = useMemo(() => toBoardProfileItem(boardSpec), [boardSpec]);
  const vectorLayout = useMemo(
    () => getBoardVectorVerticalLayout(boardItem),
    [boardItem]
  );

  const pinAnchorByKey = useMemo(() => {
    const map = new Map<
      string,
      { cx: number; cy: number; edgeX: number; side: "left" | "right" }
    >();
    for (const p of vectorLayout.pins) {
      map.set(p.key, {
        cx: p.cx,
        cy: p.cy,
        edgeX: p.edgeX,
        side: p.side,
      });
    }
    return map;
  }, [vectorLayout]);

  const usedGpioSet = useMemo(() => {
    const set = new Set<number>();
    for (const c of wiringPlan.connections) {
      if (typeof c.gpioPin === "number") set.add(c.gpioPin);
    }
    return set;
  }, [wiringPlan.connections]);

  const connectedHeaderKeys = useMemo(() => {
    const set = new Set<string>();
    for (const c of wiringPlan.connections) {
      if (c.headerKey) set.add(c.headerKey);
    }
    return set;
  }, [wiringPlan.connections]);

  const highlightedHeaderKeys = useMemo(() => {
    if (!hoveredWireId) return connectedHeaderKeys;
    const match = wiringPlan.connections.find((c) => c.id === hoveredWireId);
    if (match?.headerKey) return new Set([match.headerKey]);
    return connectedHeaderKeys;
  }, [connectedHeaderKeys, hoveredWireId, wiringPlan.connections]);

  // Schematic coordinate space
  const canvasW = 860;
  const boardOffsetX = Math.round((canvasW - vectorLayout.viewWidth) / 2);
  const boardOffsetY = 28;
  const canvasH = Math.max(vectorLayout.viewHeight + 56, 460);

  const rc522Wires = wiringPlan.connections.filter(
    (c) => c.componentId === "rc522_reader"
  );
  const rightWires = wiringPlan.connections.filter(
    (c) => c.componentId !== "rc522_reader"
  );

  // Module card boxes in schematic SVG
  const leftCard = {
    x: 22,
    y: 48,
    w: 204,
    headerH: 52,
    rowH: 30,
  };
  const rightBuzzerWires = rightWires.filter(
    (c) => c.componentId === "buzzer" || c.componentId === "piezo_buzzer"
  );
  const rightDisplayWires = rightWires.filter(
    (c) => c.componentId !== "buzzer" && c.componentId !== "piezo_buzzer"
  );

  const rightCardX = canvasW - 226;
  const buzzerCard = {
    x: rightCardX,
    y: 48,
    w: 204,
    headerH: 46,
    rowH: 30,
  };
  const displayCard = {
    x: rightCardX,
    y: 48 + buzzerCard.headerH + Math.max(1, rightBuzzerWires.length) * buzzerCard.rowH + 30,
    w: 204,
    headerH: 46,
    rowH: 30,
  };

  function buildWirePath(
    startX: number,
    startY: number,
    conn: ProjectResolvedWireConnection,
    laneIndex: number,
    originSide: "left" | "right"
  ): { d: string; endX: number; endY: number } | null {
    if (!conn.headerKey) return null;
    const anchor = pinAnchorByKey.get(conn.headerKey);
    if (!anchor) return null;

    const targetX = boardOffsetX + anchor.cx;
    const targetY = boardOffsetY + anchor.cy;
    const boardLeftEdge = boardOffsetX + vectorLayout.pcbX;
    const boardRightEdge = boardOffsetX + vectorLayout.pcbX + vectorLayout.pcbW;

    if (originSide === "left" && anchor.side === "left") {
      const midX = startX + 26 + (laneIndex % 5) * 9;
      return {
        d: `M ${startX} ${startY} H ${midX} V ${targetY} H ${targetX}`,
        endX: targetX,
        endY: targetY,
      };
    }

    if (originSide === "right" && anchor.side === "right") {
      const midX = startX - 26 - (laneIndex % 5) * 9;
      return {
        d: `M ${startX} ${startY} H ${midX} V ${targetY} H ${targetX}`,
        endX: targetX,
        endY: targetY,
      };
    }

    // Cross-board routing cleanly above or below PCB keepout
    const crossY =
      laneIndex % 2 === 0
        ? boardOffsetY + 12 + (laneIndex % 3) * 5
        : boardOffsetY + vectorLayout.viewHeight - 10 - (laneIndex % 3) * 5;

    if (originSide === "left" && anchor.side === "right") {
      const channelLeft = startX + 20 + (laneIndex % 4) * 7;
      const channelRight = boardRightEdge + 26 + (laneIndex % 4) * 7;
      return {
        d: `M ${startX} ${startY} H ${channelLeft} V ${crossY} H ${channelRight} V ${targetY} H ${targetX}`,
        endX: targetX,
        endY: targetY,
      };
    }

    const channelRight = startX - 20 - (laneIndex % 4) * 7;
    const channelLeft = boardLeftEdge - 26 - (laneIndex % 4) * 7;
    return {
      d: `M ${startX} ${startY} H ${channelRight} V ${crossY} H ${channelLeft} V ${targetY} H ${targetX}`,
      endX: targetX,
      endY: targetY,
    };
  }

  return (
    <div className="space-y-4" data-testid="project-board-wiring-diagram">
      {/* Safety Callout Banner */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
        <div className="flex items-center gap-2 font-medium">
          <RiAlertLine className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            <strong>CRITICAL VOLTAGE RULE:</strong> Power the RC522 module from{" "}
            <code className="rounded bg-amber-500/20 px-1 py-0.5 font-mono font-bold">
              3.3V
            </code>{" "}
            only — never connect RC522 VCC to 5V/VIN.
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {wiringPlan.valid ? (
            <Badge variant="success" size="sm">
              <RiCheckboxCircleLine className="mr-1 size-3" />
              Conflict-Free Pinout
            </Badge>
          ) : (
            <Badge variant="destructive" size="sm">
              {wiringPlan.errors.length} Pin Conflict
              {wiringPlan.errors.length === 1 ? "" : "s"}
            </Badge>
          )}
        </div>
      </div>

      {/* Interactive SVG Engineering Schematic */}
      <div className="relative overflow-x-auto rounded-2xl border border-border bg-slate-950 p-3 shadow-xs">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-2 pt-1 text-[11px] text-slate-300">
          <div className="flex items-center gap-2">
            <RiCpuLine className="size-3.5 text-teal-400" />
            <span className="font-semibold text-white">{wiringPlan.boardName}</span>
            <span className="text-slate-400">({wiringPlan.chipLabel})</span>
          </div>
          <span className="text-slate-400">
            Hover any wire or connection row below to trace exact pin location
          </span>
        </div>

        <svg
          viewBox={`0 0 ${canvasW} ${canvasH}`}
          className={cn(
            "mx-auto block w-full select-none",
            compact ? "max-h-[420px]" : "max-h-[560px]"
          )}
          role="img"
          aria-label={`Hardware wiring schematic for ${wiringPlan.boardName}`}
        >
          {/* Subtle engineering blueprint grid */}
          <defs>
            <pattern
              id="hc-proj-grid"
              width="24"
              height="24"
              patternUnits="userSpaceOnUse"
            >
              <path
                d="M 24 0 L 0 0 0 24"
                fill="none"
                stroke="rgba(148,163,184,0.08)"
                strokeWidth="1"
              />
            </pattern>
          </defs>
          <rect width={canvasW} height={canvasH} rx="12" fill="url(#hc-proj-grid)" />

          {/* Center ESP32 Vector Board */}
          <g transform={`translate(${boardOffsetX}, ${boardOffsetY})`}>
            <foreignObject
              x={0}
              y={0}
              width={vectorLayout.viewWidth}
              height={vectorLayout.viewHeight}
            >
              <BoardVectorSvg
                board={boardItem}
                orientation="vertical"
                usedPins={usedGpioSet}
                connectedHeaderKeys={connectedHeaderKeys}
                highlightedHeaderKeys={highlightedHeaderKeys}
                className="h-full w-full"
              />
            </foreignObject>
          </g>

          {/* Left Peripheral Box: RC522 13.56 MHz SPI Reader */}
          {rc522Wires.length > 0 && (
            <g>
              <rect
                x={leftCard.x}
                y={leftCard.y}
                width={leftCard.w}
                height={leftCard.headerH + rc522Wires.length * leftCard.rowH + 10}
                rx={10}
                fill="#0f172a"
                stroke="#334155"
                strokeWidth={1.5}
              />
              <rect
                x={leftCard.x}
                y={leftCard.y}
                width={leftCard.w}
                height={leftCard.headerH}
                rx={10}
                fill="#134e4a"
              />
              <text
                x={leftCard.x + 12}
                y={leftCard.y + 21}
                fill="#f8fafc"
                fontSize={12}
                fontWeight={700}
              >
                MFRC522 RFID Reader
              </text>
              <text
                x={leftCard.x + 12}
                y={leftCard.y + 39}
                fill="#99f6e4"
                fontSize={10}
                fontFamily="monospace"
              >
                13.56 MHz SPI · 3.3V ONLY
              </text>

              {rc522Wires.map((conn, idx) => {
                const termY =
                  leftCard.y + leftCard.headerH + 18 + idx * leftCard.rowH;
                const termX = leftCard.x + leftCard.w;
                const isHovered = hoveredWireId === conn.id;
                const isDimmed = hoveredWireId !== null && !isHovered;
                const route = buildWirePath(termX, termY, conn, idx, "left");

                return (
                  <g
                    key={conn.id}
                    onMouseEnter={() => setHoveredWireId(conn.id)}
                    onMouseLeave={() => setHoveredWireId(null)}
                    style={{ cursor: "pointer" }}
                    opacity={isDimmed ? 0.25 : 1}
                  >
                    <text
                      x={leftCard.x + 12}
                      y={termY + 4}
                      fill="#e2e8f0"
                      fontSize={11}
                      fontFamily="monospace"
                      fontWeight={600}
                    >
                      {conn.terminalLabel}
                    </text>
                    <text
                      x={leftCard.x + leftCard.w - 14}
                      y={termY + 4}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize={10}
                      fontFamily="monospace"
                    >
                      {conn.boardPinName}
                    </text>
                    <circle
                      cx={termX}
                      cy={termY}
                      r={4}
                      fill={conn.wireColor}
                      stroke="#0f172a"
                      strokeWidth={1.5}
                    />
                    {route && (
                      <>
                        <path
                          d={route.d}
                          fill="none"
                          stroke={conn.wireColor}
                          strokeWidth={isHovered ? 3.2 : 2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <circle
                          cx={route.endX}
                          cy={route.endY}
                          r={isHovered ? 5 : 3.5}
                          fill={conn.wireColor}
                          stroke="#ffffff"
                          strokeWidth={1.2}
                        />
                      </>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Right Peripheral Box 1: Piezo Buzzer */}
          {rightBuzzerWires.length > 0 && (
            <g>
              <rect
                x={buzzerCard.x}
                y={buzzerCard.y}
                width={buzzerCard.w}
                height={
                  buzzerCard.headerH + rightBuzzerWires.length * buzzerCard.rowH + 10
                }
                rx={10}
                fill="#0f172a"
                stroke="#334155"
                strokeWidth={1.5}
              />
              <rect
                x={buzzerCard.x}
                y={buzzerCard.y}
                width={buzzerCard.w}
                height={buzzerCard.headerH}
                rx={10}
                fill="#3b0764"
              />
              <text
                x={buzzerCard.x + 12}
                y={buzzerCard.y + 20}
                fill="#f8fafc"
                fontSize={12}
                fontWeight={700}
              >
                Piezo Buzzer
              </text>
              <text
                x={buzzerCard.x + 12}
                y={buzzerCard.y + 35}
                fill="#e9d5ff"
                fontSize={10}
                fontFamily="monospace"
              >
                Scan Audio Feedback (PWM)
              </text>

              {rightBuzzerWires.map((conn, idx) => {
                const termY =
                  buzzerCard.y + buzzerCard.headerH + 18 + idx * buzzerCard.rowH;
                const termX = buzzerCard.x;
                const isHovered = hoveredWireId === conn.id;
                const isDimmed = hoveredWireId !== null && !isHovered;
                const route = buildWirePath(termX, termY, conn, idx, "right");

                return (
                  <g
                    key={conn.id}
                    onMouseEnter={() => setHoveredWireId(conn.id)}
                    onMouseLeave={() => setHoveredWireId(null)}
                    style={{ cursor: "pointer" }}
                    opacity={isDimmed ? 0.25 : 1}
                  >
                    <circle
                      cx={termX}
                      cy={termY}
                      r={4}
                      fill={conn.wireColor}
                      stroke="#0f172a"
                      strokeWidth={1.5}
                    />
                    <text
                      x={buzzerCard.x + 14}
                      y={termY + 4}
                      fill="#e2e8f0"
                      fontSize={11}
                      fontFamily="monospace"
                      fontWeight={600}
                    >
                      {conn.terminalLabel}
                    </text>
                    <text
                      x={buzzerCard.x + buzzerCard.w - 12}
                      y={termY + 4}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize={10}
                      fontFamily="monospace"
                    >
                      {conn.side === "onboard" ? "Onboard" : conn.boardPinName}
                    </text>
                    {route && (
                      <>
                        <path
                          d={route.d}
                          fill="none"
                          stroke={conn.wireColor}
                          strokeWidth={isHovered ? 3.2 : 2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <circle
                          cx={route.endX}
                          cy={route.endY}
                          r={isHovered ? 5 : 3.5}
                          fill={conn.wireColor}
                          stroke="#ffffff"
                          strokeWidth={1.2}
                        />
                      </>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Right Peripheral Box 2: Optional I2C Display */}
          {rightDisplayWires.length > 0 && (
            <g>
              <rect
                x={displayCard.x}
                y={displayCard.y}
                width={displayCard.w}
                height={
                  displayCard.headerH +
                  rightDisplayWires.length * displayCard.rowH +
                  10
                }
                rx={10}
                fill="#0f172a"
                stroke="#334155"
                strokeWidth={1.5}
              />
              <rect
                x={displayCard.x}
                y={displayCard.y}
                width={displayCard.w}
                height={displayCard.headerH}
                rx={10}
                fill="#1e3a8a"
              />
              <text
                x={displayCard.x + 12}
                y={displayCard.y + 20}
                fill="#f8fafc"
                fontSize={12}
                fontWeight={700}
              >
                {displayLabel(wiringPlan.displayType)}
              </text>
              <text
                x={displayCard.x + 12}
                y={displayCard.y + 35}
                fill="#bfdbfe"
                fontSize={10}
                fontFamily="monospace"
              >
                I2C Status Screen
              </text>

              {rightDisplayWires.map((conn, idx) => {
                const termY =
                  displayCard.y + displayCard.headerH + 18 + idx * displayCard.rowH;
                const termX = displayCard.x;
                const isHovered = hoveredWireId === conn.id;
                const isDimmed = hoveredWireId !== null && !isHovered;
                const route = buildWirePath(
                  termX,
                  termY,
                  conn,
                  idx + rightBuzzerWires.length,
                  "right"
                );

                return (
                  <g
                    key={conn.id}
                    onMouseEnter={() => setHoveredWireId(conn.id)}
                    onMouseLeave={() => setHoveredWireId(null)}
                    style={{ cursor: "pointer" }}
                    opacity={isDimmed ? 0.25 : 1}
                  >
                    <circle
                      cx={termX}
                      cy={termY}
                      r={4}
                      fill={conn.wireColor}
                      stroke="#0f172a"
                      strokeWidth={1.5}
                    />
                    <text
                      x={displayCard.x + 14}
                      y={termY + 4}
                      fill="#e2e8f0"
                      fontSize={11}
                      fontFamily="monospace"
                      fontWeight={600}
                    >
                      {conn.terminalLabel}
                    </text>
                    <text
                      x={displayCard.x + displayCard.w - 12}
                      y={termY + 4}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize={10}
                      fontFamily="monospace"
                    >
                      {conn.boardPinName}
                    </text>
                    {route && (
                      <>
                        <path
                          d={route.d}
                          fill="none"
                          stroke={conn.wireColor}
                          strokeWidth={isHovered ? 3.2 : 2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <circle
                          cx={route.endX}
                          cy={route.endY}
                          r={isHovered ? 5 : 3.5}
                          fill={conn.wireColor}
                          stroke="#ffffff"
                          strokeWidth={1.2}
                        />
                      </>
                    )}
                  </g>
                );
              })}
            </g>
          )}
        </svg>
      </div>

      {/* Validation Errors / Warnings */}
      {wiringPlan.errors.length > 0 && (
        <div className="space-y-1.5 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          {wiringPlan.errors.map((err, i) => (
            <div key={`${err.role}-${i}`} className="flex items-start gap-2">
              <RiAlertLine className="mt-0.5 size-3.5 shrink-0" />
              <span>{err.message}</span>
            </div>
          ))}
        </div>
      )}
      {wiringPlan.warnings.length > 0 && (
        <div className="space-y-1 rounded-xl border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          {wiringPlan.warnings.map((warn, i) => (
            <div key={`${warn.role}-${i}`} className="flex items-start gap-2">
              <RiInformationLine className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
              <span>{warn.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Pin-by-Pin Hardware Connection Table */}
      {!compact && (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border bg-muted/30 px-4 py-2.5 text-xs font-semibold text-foreground">
            Exact Pin-to-Pin Wiring Schedule ({wiringPlan.boardName})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/20 text-[11px] uppercase tracking-wider text-muted-foreground">
                  <th className="px-3.5 py-2">Module</th>
                  <th className="px-3.5 py-2">Module Pin</th>
                  <th className="px-3.5 py-2">Wire</th>
                  <th className="px-3.5 py-2">ESP32 Target Pin</th>
                  <th className="px-3.5 py-2">Rail / Signal</th>
                  <th className="px-3.5 py-2">Connection Instruction</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {wiringPlan.connections.map((conn) => (
                  <tr
                    key={conn.id}
                    onMouseEnter={() => setHoveredWireId(conn.id)}
                    onMouseLeave={() => setHoveredWireId(null)}
                    className={cn(
                      "transition-colors hover:bg-muted/40",
                      hoveredWireId === conn.id && "bg-muted/60"
                    )}
                  >
                    <td className="px-3.5 py-2 font-medium text-foreground">
                      {conn.componentName}
                    </td>
                    <td className="px-3.5 py-2 font-mono font-semibold text-foreground">
                      {conn.terminalLabel}
                    </td>
                    <td className="px-3.5 py-2">
                      <span
                        className="inline-block size-3 rounded-full border border-black/20 align-middle"
                        style={{ backgroundColor: conn.wireColor }}
                      />
                    </td>
                    <td className="px-3.5 py-2 font-mono font-semibold text-foreground">
                      {conn.boardPinName}
                      {conn.gpioPin !== null &&
                      !conn.boardPinName.includes(String(conn.gpioPin))
                        ? ` (GPIO${conn.gpioPin})`
                        : ""}
                    </td>
                    <td className="px-3.5 py-2 text-muted-foreground">
                      {conn.signalLabel} · {conn.voltage}
                    </td>
                    <td className="px-3.5 py-2 text-muted-foreground">
                      {conn.instruction}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
