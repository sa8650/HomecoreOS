/**
 * Onboarding illustrations — a four-scene isometric set.
 *
 * Each scene is a custom SVG built from shared isometric primitives (grid
 * projection, extruded boxes, floating panels, glowing indicators) so the
 * artwork stays crisp at every size and keeps one visual language across the
 * tour: HomecoreOS blue, emerald, cyan, amber and warm neutrals, layered
 * depth with soft drop shadows, and small status details that make each
 * environment feel alive.
 *
 * The scenes are decorative: every illustration carries a single `aria-label`
 * with `role="img"`, and motion (LED glow, signal flow, drift, ping) lives in
 * `.hc-art-*` classes that only exist under `prefers-reduced-motion:
 * no-preference`.
 */

import type { ReactNode } from "react";

type Pt = [number, number];

const round1 = (n: number) => Math.round(n * 10) / 10;

/**2:1 isometric projection: grid (x east, y north, z up) → screen point. */
function iso(x: number, y: number, z: number, o: Pt, s: number): Pt {
  return [o[0] + (x - y) * s, o[1] + (x + y) * s * 0.5 - z * s];
}

/** Closed polygon path through screen-space points. */
function poly(points: Pt[]): string {
  return `M${points.map(([px, py]) => `${round1(px)} ${round1(py)}`).join("L")}Z`;
}

/** Projected quad on a constant-z plane (floor decals, wall panels, pads). */
function planeQuad(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  z: number,
  o: Pt,
  s: number
): string {
  return poly([
    iso(x0, y0, z, o, s),
    iso(x1, y0, z, o, s),
    iso(x1, y1, z, o, s),
    iso(x0, y1, z, o, s),
  ]);
}

interface IsoBoxProps {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  z0?: number;
  z1: number;
  o: Pt;
  s: number;
  /** classNames for the top, viewer-right (+x) and viewer-left (+y) faces */
  top: string;
  right: string;
  left: string;
  className?: string;
}

/** An extruded isometric box with three shaded faces. */
function IsoBox({ x0, y0, x1, y1, z0 = 0, z1, o, s, top, right, left, className }: IsoBoxProps) {
  const topFace = poly([
    iso(x0, y0, z1, o, s),
    iso(x1, y0, z1, o, s),
    iso(x1, y1, z1, o, s),
    iso(x0, y1, z1, o, s),
  ]);
  const rightFace = poly([
    iso(x1, y0, z0, o, s),
    iso(x1, y1, z0, o, s),
    iso(x1, y1, z1, o, s),
    iso(x1, y0, z1, o, s),
  ]);
  const leftFace = poly([
    iso(x0, y1, z0, o, s),
    iso(x1, y1, z0, o, s),
    iso(x1, y1, z1, o, s),
    iso(x0, y1, z1, o, s),
  ]);
  return (
    <g className={className}>
      <path className={left} d={leftFace} />
      <path className={right} d={rightFace} />
      <path className={top} d={topFace} />
    </g>
  );
}

function ArtFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <svg
      aria-label={label}
      className="h-auto w-full"
      role="img"
      viewBox="0 0 480 320"
      xmlns="http://www.w3.org/2000/svg"
    >
      {children}
    </svg>
  );
}

/** Shared soft drop-shadow for floating panels (unique id per scene). */
function ShadowDef({ id }: { id: string }) {
  return (
    <filter id={id} x="-25%" y="-25%" width="150%" height="160%">
      <feDropShadow dx="0" dy="7" stdDeviation="9" floodColor="#0f172a" floodOpacity="0.16" />
    </filter>
  );
}

/** Radial glow used behind LEDs and lamps. */
function GlowDef({ id, color }: { id: string; color: string }) {
  return (
    <radialGradient id={id}>
      <stop offset="0%" stopColor={color} stopOpacity="0.85" />
      <stop offset="55%" stopColor={color} stopOpacity="0.32" />
      <stop offset="100%" stopColor={color} stopOpacity="0" />
    </radialGradient>
  );
}

/** Scene backdrop: theme-aware base plus a soft fixed light wash. */
function Backdrop({ base, wash }: { base: string; wash: string }) {
  return (
    <>
      <rect className={base} height="320" rx="0" width="480" />
      <rect fill={`url(#${wash})`} height="320" rx="0" width="480" />
    </>
  );
}

// ---------------------------------------------------------------------------
// Step 1 — Welcome to Your Smart Home
// ---------------------------------------------------------------------------

const W1: Pt = [152, 50];
const S1 = 4.6;

/** Step 1 — an isometric home cutaway, alive with devices, plus a live dashboard. */
export function WelcomeHomeArt() {
  const o = W1;
  const s = S1;
  const roomLabel = (x: number, y: number, text: string) => {
    const [tx, ty] = iso(x, y, 0.1, o, s);
    return (
      <text
        className="fill-slate-400 dark:fill-slate-500"
        fontSize="8.5"
        fontWeight="600"
        letterSpacing="0.08em"
        textAnchor="middle"
        x={tx}
        y={ty}
      >
        {text}
      </text>
    );
  };
  const pendant = (x: number, y: number) => {
    const [gx, gy] = iso(x, y, 6.4, o, s);
    return (
      <g>
        <path
          className="stroke-slate-400 dark:stroke-slate-500"
          d={`M${round1(gx)} ${round1(gy - 14)}V${round1(gy - 5)}`}
          fill="none"
          strokeWidth="1.4"
        />
        <rect
          className="fill-slate-500"
          height="3"
          rx="1.5"
          width="10"
          x={gx - 5}
          y={gy - 15}
        />
        <circle className="fill-amber-300" cx={gx} cy={gy} r="5.5" />
        <circle className="fill-white/70" cx={gx - 1.6} cy={gy - 1.8} r="1.8" />
        <circle
          className="hc-art-glow"
          cx={gx}
          cy={gy}
          fill="url(#w1-warm-glow)"
          r="20"
        />
      </g>
    );
  };

  return (
    <ArtFrame label="An isometric cutaway home with glowing lights, switches and sensors reporting live status to a floating HomecoreOS dashboard">
      <defs>
        <ShadowDef id="w1-shadow" />
        <GlowDef id="w1-warm-glow" color="#f59e0b" />
        <linearGradient id="w1-wash" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#dbeafe" stopOpacity="0.9" />
          <stop offset="55%" stopColor="#eff6ff" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#f8fafc" stopOpacity="0" />
        </linearGradient>
      </defs>
      <Backdrop base="fill-blue-50 dark:fill-slate-950" wash="w1-wash" />

      {/* Floor slab with a warm interior */}
      <IsoBox
        left="fill-[#cfc2ad]"
        o={o}
        right="fill-[#ddd2bf]"
        s={s}
        top="fill-[#efe7d9]"
        x0={0}
        x1={34}
        y0={0}
        y1={26}
        z1={0.7}
      />
      {/* Rugs give each room its own colour */}
      <path className="fill-blue-200/70" d={planeQuad(3, 15.5, 13, 24, 0.72, o, s)} />
      <path className="fill-emerald-100/80" d={planeQuad(19, 3.5, 31, 11, 0.72, o, s)} />
      <path className="fill-amber-100/70" d={planeQuad(19, 16.5, 31, 24, 0.72, o, s)} />

      {/* Back walls (cutaway: front edges stay open) */}
      <IsoBox
        left="fill-slate-300 dark:fill-slate-700"
        o={o}
        right="fill-white dark:fill-slate-200"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={1.2}
        y0={0}
        y1={26}
        z1={7}
      />
      <IsoBox
        left="fill-white dark:fill-slate-200"
        o={o}
        right="fill-slate-300 dark:fill-slate-700"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={34}
        y0={0}
        y1={1.2}
        z1={7}
      />
      {/* Interior partitions with doorways */}
      <IsoBox
        left="fill-slate-200 dark:fill-slate-600"
        o={o}
        right="fill-slate-100 dark:fill-slate-500"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={15}
        x1={16.2}
        y0={1.2}
        y1={9.6}
        z1={5}
      />
      <IsoBox
        left="fill-slate-200 dark:fill-slate-600"
        o={o}
        right="fill-slate-100 dark:fill-slate-500"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={15}
        x1={16.2}
        y0={14.4}
        y1={26}
        z1={5}
      />
      <IsoBox
        left="fill-slate-100 dark:fill-slate-500"
        o={o}
        right="fill-slate-200 dark:fill-slate-600"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={16.2}
        x1={34}
        y0={13}
        y1={14.2}
        z1={5}
      />

      {/* Windows on the right wall */}
      <path
        className="fill-cyan-100 stroke-cyan-300"
        d={poly([
          iso(5.5, 1.2, 3, o, s),
          iso(10, 1.2, 3, o, s),
          iso(10, 1.2, 5.6, o, s),
          iso(5.5, 1.2, 5.6, o, s),
        ])}
        strokeWidth="1.2"
      />
      <path
        className="fill-cyan-100 stroke-cyan-300"
        d={poly([
          iso(27, 1.2, 3, o, s),
          iso(31.5, 1.2, 3, o, s),
          iso(31.5, 1.2, 5.6, o, s),
          iso(27, 1.2, 5.6, o, s),
        ])}
        strokeWidth="1.2"
      />

      {/* Smart switch on the living-room wall */}
      <path
        className="fill-blue-500"
        d={poly([
          iso(11.6, 1.2, 3.1, o, s),
          iso(13.6, 1.2, 3.1, o, s),
          iso(13.6, 1.2, 4.7, o, s),
          iso(11.6, 1.2, 4.7, o, s),
        ])}
      />
      {(() => {
        const [sx, sy] = iso(12.6, 1.2, 3.9, o, s);
        return <circle className="fill-white/85" cx={sx} cy={sy} r="1.6" />;
      })()}

      {/* Motion sensor on the left wall */}
      <path
        className="fill-white stroke-slate-300"
        d={poly([
          iso(1.2, 17.6, 4.3, o, s),
          iso(1.2, 19.6, 4.3, o, s),
          iso(1.2, 19.6, 5.7, o, s),
          iso(1.2, 17.6, 5.7, o, s),
        ])}
        strokeWidth="1"
      />
      {(() => {
        const [lx, ly] = iso(1.2, 18.6, 5, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={lx} cy={ly} fill="url(#w1-cyan-glow)" r="14" />
            <circle className="fill-cyan-400" cx={lx} cy={ly} r="2.4" />
          </g>
        );
      })()}

      {/* Furniture */}
      <IsoBox
        left="fill-blue-500"
        o={o}
        right="fill-blue-400"
        s={s}
        top="fill-blue-300"
        x0={3}
        x1={10}
        y0={17}
        y1={21}
        z0={0.7}
        z1={2.1}
      />
      <IsoBox
        left="fill-blue-600"
        o={o}
        right="fill-blue-500"
        s={s}
        top="fill-blue-400"
        x0={3}
        x1={10}
        y0={17}
        y1={18.4}
        z0={2.1}
        z1={3.4}
      />
      <IsoBox
        left="fill-amber-400"
        o={o}
        right="fill-amber-300"
        s={s}
        top="fill-amber-100"
        x0={4.5}
        x1={9}
        y0={22.4}
        y1={24.4}
        z0={0.7}
        z1={1.7}
      />
      <IsoBox
        left="fill-slate-400"
        o={o}
        right="fill-slate-300"
        s={s}
        top="fill-white"
        x0={19}
        x1={26}
        y0={4}
        y1={10}
        z0={0.7}
        z1={1.9}
      />
      <IsoBox
        left="fill-emerald-600"
        o={o}
        right="fill-emerald-500"
        s={s}
        top="fill-emerald-400"
        x0={19}
        x1={26}
        y0={6.6}
        y1={10}
        z0={1.9}
        z1={2.3}
      />
      <IsoBox
        left="fill-slate-200"
        o={o}
        right="fill-slate-100"
        s={s}
        top="fill-white"
        x0={19.7}
        x1={22.2}
        y0={4.5}
        y1={6.2}
        z0={1.9}
        z1={2.6}
      />
      <IsoBox
        left="fill-slate-500"
        o={o}
        right="fill-slate-400"
        s={s}
        top="fill-slate-300"
        x0={17.6}
        x1={19.4}
        y0={21.6}
        y1={24.6}
        z0={0.7}
        z1={2.6}
      />

      {/* Ceiling pendants */}
      {pendant(7, 14)}
      {pendant(25, 8)}
      {pendant(25, 19)}

      {/* Room labels */}
      {roomLabel(8, 13, "LIVING")}
      {roomLabel(30.5, 6, "BEDROOM")}
      {roomLabel(23, 22.5, "HALL")}

      {/* Signal lines into the dashboard */}
      <g fill="none" opacity="0.85">
        <path
          className="hc-art-flow stroke-blue-400"
          d={`M${round1(iso(7, 14, 6.4, o, s)[0])} ${round1(iso(7, 14, 6.4, o, s)[1] - 8)}C240 96 268 104 314 118`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
        <path
          className="hc-art-flow stroke-cyan-400"
          d={`M${round1(iso(1.2, 18.6, 5, o, s)[0] + 6)} ${round1(iso(1.2, 18.6, 5, o, s)[1])}C150 180 240 190 314 164`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
        <path
          className="hc-art-flow stroke-emerald-400"
          d={`M${round1(iso(25, 8, 6.4, o, s)[0])} ${round1(iso(25, 8, 6.4, o, s)[1] - 6)}C296 60 300 74 314 86`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
      </g>

      {/* Floating dashboard */}
      <g className="hc-art-float" filter="url(#w1-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="172" rx="18" width="154" x="314" y="58" />
        <rect className="fill-blue-600" height="17" rx="5" width="17" x="328" y="72" />
        <path
          className="stroke-white"
          d="M332.5 81.5v-4.2l3-2.4 3 2.4v4.2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="9" fontWeight="700" x="351" y="85">
          HomecoreOS
        </text>
        <g>
          <rect className="fill-emerald-100 dark:fill-emerald-950/70" height="14" rx="7" width="40" x="418" y="73" />
          <circle className="hc-art-glow fill-emerald-500" cx="426" cy="80" r="3" />
          <text className="fill-emerald-700 dark:fill-emerald-300" fontSize="7" fontWeight="700" letterSpacing="0.1em" x="432" y="83">
            LIVE
          </text>
        </g>
        <rect className="fill-slate-100 dark:fill-slate-700" height="1" width="140" x="321" y="98" />

        {[
          { y: 110, dot: "fill-amber-400", label: "Living room", pill: "3 lights on", pillBg: "fill-amber-100 dark:fill-amber-950/60", pillInk: "fill-amber-700 dark:fill-amber-300" },
          { y: 136, dot: "fill-cyan-400", label: "Hallway", pill: "Motion", pillBg: "fill-cyan-100 dark:fill-cyan-950/60", pillInk: "fill-cyan-700 dark:fill-cyan-300" },
          { y: 162, dot: "fill-emerald-400", label: "Bedroom", pill: "22.1 °C", pillBg: "fill-emerald-100 dark:fill-emerald-950/60", pillInk: "fill-emerald-700 dark:fill-emerald-300" },
        ].map((row) => (
          <g key={row.label}>
            <circle className={row.dot} cx="330" cy={row.y} r="4" />
            <text className="fill-slate-600 dark:fill-slate-300" fontSize="9" fontWeight="600" x="340" y={row.y + 3.2}>
              {row.label}
            </text>
            <rect className={row.pillBg} height="13" rx="6.5" width="54" x="402" y={row.y - 6.5} />
            <text className={row.pillInk} fontSize="7" fontWeight="700" textAnchor="middle" x="429" y={row.y + 2.6}>
              {row.pill}
            </text>
          </g>
        ))}

        <rect className="fill-slate-50 dark:fill-slate-800" height="52" rx="10" width="64" x="326" y="180" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="16" fontWeight="700" x="334" y="204">
          22.4°
        </text>
        <text className="fill-slate-400" fontSize="7" letterSpacing="0.06em" x="334" y="218">
          TEMPERATURE
        </text>
        <rect className="fill-slate-50 dark:fill-slate-800" height="52" rx="10" width="64" x="396" y="180" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="16" fontWeight="700" x="404" y="204">
          12
        </text>
        <text className="fill-slate-400" fontSize="7" letterSpacing="0.06em" x="404" y="218">
          DEVICES
        </text>
        <g>
          <rect className="fill-emerald-400" height="10" rx="2" width="4" x="446" y="204" />
          <rect className="fill-emerald-300" height="16" rx="2" width="4" x="452" y="198" />
          <rect className="fill-emerald-500" height="22" rx="2" width="4" x="458" y="192" />
        </g>
      </g>

      {/* Floating temperature pill */}
      <g className="hc-art-float" filter="url(#w1-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="42" rx="14" width="158" x="26" y="262" />
        <circle className="fill-emerald-100 dark:fill-emerald-950/60" cx="49" cy="283" r="13" />
        <circle className="hc-art-glow fill-emerald-500" cx="49" cy="283" r="4.5" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="15" fontWeight="700" x="70" y="280">
          22.4 °C
        </text>
        <text className="fill-slate-400" fontSize="8" x="70" y="293">
          Living room · 48% humidity
        </text>
      </g>

      {/* All-systems pill */}
      <g filter="url(#w1-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="26" rx="13" width="148" x="24" y="18" />
        <circle className="hc-art-glow fill-emerald-500" cx="39" cy="31" r="4" />
        <text className="fill-slate-600 dark:fill-slate-300" fontSize="9" fontWeight="600" x="51" y="34.5">
          All systems normal
        </text>
      </g>

      <defs>
        <GlowDef id="w1-cyan-glow" color="#22d3ee" />
      </defs>
    </ArtFrame>
  );
}

// ---------------------------------------------------------------------------
// Step 2 — Connect Your Hardware
// ---------------------------------------------------------------------------

const W2: Pt = [138, 122];
const S2 = 5.1;

/** Step 2 — an electronics bench: ESP32 Node, modules, wires, Wi-Fi, cloud. */
export function HardwareChainArt() {
  const o = W2;
  const s = S2;

  // Gold pin pads along a module edge.
  const pads = (y: number, z: number, x0 = 9.6, count = 10) =>
    Array.from({ length: count }, (_, i) => {
      const x = x0 + i * 1.6;
      return (
        <path key={`${x}-${y}-${z}`} className="fill-amber-400" d={planeQuad(x, y, x + 0.9, y + 0.9, z, o, s)} />
      );
    });

  const boardLabel = (x: number, y: number, text: string, size = 8) => {
    const [tx, ty] = iso(x, y, 0.4, o, s);
    return (
      <text
        className="fill-slate-400 dark:fill-slate-500"
        fontSize={size}
        fontWeight="600"
        letterSpacing="0.1em"
        textAnchor="middle"
        x={tx}
        y={ty}
      >
        {text}
      </text>
    );
  };

  const wire = (d: string, color: string) => (
    <g fill="none" strokeLinecap="round">
      <path className="stroke-slate-900/15" d={d} strokeWidth="5" />
      <path className={color} d={d} strokeWidth="3" />
    </g>
  );

  return (
    <ArtFrame label="An isometric electronics bench with an ESP32 Node board, jumper wires, a motion sensor and a relay module reaching HomecoreOS over home Wi-Fi">
      <defs>
        <ShadowDef id="h2-shadow" />
        <GlowDef id="h2-green-glow" color="#34d399" />
        <GlowDef id="h2-blue-glow" color="#3b76f6" />
        <GlowDef id="h2-red-glow" color="#f87171" />
        <linearGradient id="h2-wash" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.85" />
          <stop offset="60%" stopColor="#f0f9ff" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#f8fafc" stopOpacity="0" />
        </linearGradient>
      </defs>
      <Backdrop base="fill-slate-50 dark:fill-slate-950" wash="h2-wash" />

      {/* Desk */}
      <IsoBox
        left="fill-[#c9b79c]"
        o={o}
        right="fill-[#d9c9ae]"
        s={s}
        top="fill-[#eadfcb]"
        x0={0}
        x1={40}
        y0={0}
        y1={26}
        z1={0.8}
      />
      <path className="fill-white/25" d={planeQuad(2, 2, 38, 24, 0.82, o, s)} />

      {/* Relay module (behind left) */}
      <IsoBox
        left="fill-blue-800"
        o={o}
        right="fill-blue-700"
        s={s}
        top="fill-blue-600"
        x0={2.4}
        x1={8.2}
        y0={2.2}
        y1={7.4}
        z0={0.8}
        z1={1.7}
      />
      <IsoBox
        left="fill-amber-200"
        o={o}
        right="fill-amber-100"
        s={s}
        top="fill-amber-50"
        x0={3.4}
        x1={6.6}
        y0={3}
        y1={6}
        z0={1.7}
        z1={3.5}
      />
      <IsoBox
        left="fill-slate-700"
        o={o}
        right="fill-slate-600"
        s={s}
        top="fill-slate-500"
        x0={6.9}
        x1={8.2}
        y0={3.2}
        y1={6.2}
        z0={1.7}
        z1={2.7}
      />
      {(() => {
        const a = iso(7.55, 4, 2.75, o, s);
        const b = iso(7.55, 5.4, 2.75, o, s);
        return (
          <g>
            <circle className="fill-slate-300" cx={a[0]} cy={a[1]} r="1.7" />
            <circle className="fill-slate-300" cx={b[0]} cy={b[1]} r="1.7" />
          </g>
        );
      })()}
      {(() => {
        const [lx, ly] = iso(3, 6.7, 1.85, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={lx} cy={ly} fill="url(#h2-red-glow)" r="12" />
            <circle className="fill-red-400" cx={lx} cy={ly} r="2.2" />
          </g>
        );
      })()}
      {boardLabel(4.6, 10, "RELAY")}

      {/* PIR sensor module (front left) */}
      <IsoBox
        left="fill-cyan-800"
        o={o}
        right="fill-cyan-700"
        s={s}
        top="fill-cyan-600"
        x0={1.6}
        x1={7.4}
        y0={17}
        y1={23}
        z0={0.8}
        z1={1.7}
      />
      {(() => {
        const [dx, dy] = iso(4.5, 20, 1.7, o, s);
        return (
          <g>
            <ellipse className="fill-white" cx={dx} cy={dy - 3} rx="8.5" ry="7" />
            <path className="fill-white" d={`M${dx - 8.5} ${dy - 3}a8.5 7 0 0 0 17 0z`} />
            <ellipse className="fill-cyan-100" cx={dx} cy={dy - 4.5} rx="5.5" ry="4.4" />
            <ellipse className="fill-cyan-300/80" cx={dx} cy={dy - 5.4} rx="3" ry="2.3" />
            <circle className="fill-white/70" cx={dx - 2} cy={dy - 6.4} rx="1.4" />
          </g>
        );
      })()}
      {pads(17.7, 1.74, 2.4, 4)}
      {boardLabel(4.5, 24.4, "PIR SENSOR")}

      {/* The Node: ESP32 development board */}
      <IsoBox
        left="fill-[#0a1530]"
        o={o}
        right="fill-[#12234d]"
        s={s}
        top="fill-[#172554]"
        x0={8}
        x1={26}
        y0={5}
        y1={16}
        z0={0.8}
        z1={1.9}
      />
      {/* Silkscreen strips */}
      <path className="fill-white/10" d={planeQuad(9, 5.6, 25, 6.4, 1.92, o, s)} />
      <path className="fill-white/10" d={planeQuad(9, 14.6, 25, 15.4, 1.92, o, s)} />
      {/* Gold pads */}
      {pads(5.7, 1.94)}
      {pads(14.7, 1.94)}
      {/* Shielded Wi-Fi module with antenna trace */}
      <IsoBox
        left="fill-slate-500"
        o={o}
        right="fill-slate-400"
        s={s}
        top="fill-slate-300"
        x0={10.6}
        x1={17}
        y0={8.4}
        y1={13.4}
        z0={1.9}
        z1={3.1}
      />
      <path
        className="stroke-slate-400"
        d={`M${round1(iso(11.4, 9.4, 3.12, o, s)[0])} ${round1(iso(11.4, 9.4, 3.12, o, s)[1])}L${round1(iso(16.2, 9.4, 3.12, o, s)[0])} ${round1(iso(16.2, 9.4, 3.12, o, s)[1])}`}
        fill="none"
        strokeWidth="1"
      />
      <path
        className="stroke-slate-400"
        d={`M${round1(iso(11.4, 12.4, 3.12, o, s)[0])} ${round1(iso(11.4, 12.4, 3.12, o, s)[1])}L${round1(iso(16.2, 12.4, 3.12, o, s)[0])} ${round1(iso(16.2, 12.4, 3.12, o, s)[1])}`}
        fill="none"
        strokeWidth="1"
      />
      {/* Antenna trace on the PCB */}
      <path
        className="stroke-amber-400"
        d={`M${round1(iso(18.4, 9, 1.95, o, s)[0])} ${round1(iso(18.4, 9, 1.95, o, s)[1])}L${round1(iso(20.2, 9, 1.95, o, s)[0])} ${round1(iso(20.2, 9, 1.95, o, s)[1])}L${round1(iso(20.2, 10.4, 1.95, o, s)[0])} ${round1(iso(20.2, 10.4, 1.95, o, s)[1])}L${round1(iso(22, 10.4, 1.95, o, s)[0])} ${round1(iso(22, 10.4, 1.95, o, s)[1])}L${round1(iso(22, 11.8, 1.95, o, s)[0])} ${round1(iso(22, 11.8, 1.95, o, s)[1])}L${round1(iso(23.8, 11.8, 1.95, o, s)[0])} ${round1(iso(23.8, 11.8, 1.95, o, s)[1])}`}
        fill="none"
        strokeLinecap="round"
        strokeWidth="1.6"
      />
      {/* Support components */}
      <IsoBox
        left="fill-slate-900"
        o={o}
        right="fill-slate-800"
        s={s}
        top="fill-slate-700"
        x0={19.4}
        x1={22}
        y0={12}
        y1={14}
        z0={1.9}
        z1={2.6}
      />
      <IsoBox
        left="fill-slate-600"
        o={o}
        right="fill-slate-500"
        s={s}
        top="fill-slate-300"
        x0={19.6}
        x1={20.9}
        y0={6.4}
        y1={7.7}
        z0={1.9}
        z1={3.4}
      />
      <IsoBox
        left="fill-slate-400"
        o={o}
        right="fill-slate-300"
        s={s}
        top="fill-slate-200"
        x0={9.4}
        x1={11.2}
        y0={14.6}
        y1={15.6}
        z0={1.9}
        z1={2.4}
      />
      <IsoBox
        left="fill-slate-400"
        o={o}
        right="fill-slate-300"
        s={s}
        top="fill-slate-200"
        x0={12.6}
        x1={14.4}
        y0={14.6}
        y1={15.6}
        z0={1.9}
        z1={2.4}
      />
      {/* USB-C connector */}
      <IsoBox
        left="fill-slate-400"
        o={o}
        right="fill-slate-300"
        s={s}
        top="fill-slate-200"
        x0={25.6}
        x1={28.8}
        y0={8.6}
        y1={13}
        z0={0.8}
        z1={2.9}
      />
      <path
        className="fill-slate-600"
        d={poly([
          iso(28.8, 9.4, 1.3, o, s),
          iso(28.8, 12.2, 1.3, o, s),
          iso(28.8, 12.2, 2.4, o, s),
          iso(28.8, 9.4, 2.4, o, s),
        ])}
      />
      {/* Status LED */}
      {(() => {
        const [lx, ly] = iso(24.2, 6.6, 2.05, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={lx} cy={ly} fill="url(#h2-green-glow)" r="15" />
            <circle className="fill-emerald-400" cx={lx} cy={ly} r="2.6" />
          </g>
        );
      })()}
      {boardLabel(17, 20.5, "NODE · ESP32 DEV BOARD", 8.5)}

      {/* Jumper wires */}
      {wire(
        `M${round1(iso(10.4, 15.4, 2.1, o, s)[0])} ${round1(iso(10.4, 15.4, 2.1, o, s)[1])}C${round1(iso(8, 19, 3.4, o, s)[0])} ${round1(iso(8, 19, 3.4, o, s)[1])} ${round1(iso(6.4, 17.6, 2.6, o, s)[0])} ${round1(iso(6.4, 17.6, 2.6, o, s)[1])} ${round1(iso(5.6, 17.4, 1.9, o, s)[0])} ${round1(iso(5.6, 17.4, 1.9, o, s)[1])}`,
        "stroke-red-500"
      )}
      {wire(
        `M${round1(iso(12, 15.4, 2.1, o, s)[0])} ${round1(iso(12, 15.4, 2.1, o, s)[1])}C${round1(iso(10.4, 20, 3.2, o, s)[0])} ${round1(iso(10.4, 20, 3.2, o, s)[1])} ${round1(iso(8.2, 21.4, 2.4, o, s)[0])} ${round1(iso(8.2, 21.4, 2.4, o, s)[1])} ${round1(iso(7.4, 21, 1.9, o, s)[0])} ${round1(iso(7.4, 21, 1.9, o, s)[1])}`,
        "stroke-slate-700"
      )}
      {wire(
        `M${round1(iso(9.4, 5.7, 2.1, o, s)[0])} ${round1(iso(9.4, 5.7, 2.1, o, s)[1])}C${round1(iso(7.4, 3.4, 3.6, o, s)[0])} ${round1(iso(7.4, 3.4, 3.6, o, s)[1])} ${round1(iso(8.8, 2.4, 3.2, o, s)[0])} ${round1(iso(8.8, 2.4, 3.2, o, s)[1])} ${round1(iso(8.3, 4.4, 2.4, o, s)[0])} ${round1(iso(8.3, 4.4, 2.4, o, s)[1])}`,
        "stroke-amber-500"
      )}

      {/* Wi-Fi signal rising toward the cloud */}
      <g fill="none" strokeLinecap="round">
        <path
          className="hc-art-flow stroke-blue-500"
          d="M268 96c14-13 36-13 50 0"
          strokeDasharray="7 7"
          strokeWidth="2.4"
        />
        <path
          className="hc-art-flow stroke-blue-400"
          d="M276 112c10-9 24-9 34 0"
          strokeDasharray="7 7"
          strokeWidth="2.4"
        />
        <path
          className="hc-art-flow stroke-blue-300"
          d="M285 127c5-5 13-5 18 0"
          strokeDasharray="7 7"
          strokeWidth="2.4"
        />
        <circle className="hc-art-glow fill-blue-500" cx="294" cy="138" r="3.6" />
      </g>
      <g filter="url(#h2-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="26" rx="13" width="94" x="248" y="150" />
        <path
          className="fill-blue-100 stroke-blue-500"
          d="M262 164.5a5.5 5.5 0 0 1 1.6-10.77 7 7 0 0 1 13.32-1.7 5.15 5.15 0 0 1-.92 12.47z"
          strokeWidth="1.2"
        />
        <text className="fill-slate-600 dark:fill-slate-300" fontSize="9" fontWeight="600" x="284" y="167.5">
          Home Wi-Fi
        </text>
      </g>

      {/* HomecoreOS cloud card */}
      <g className="hc-art-float" filter="url(#h2-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="108" rx="16" width="130" x="334" y="24" />
        <path
          className="fill-blue-100 stroke-blue-500"
          d="M364 62a13 13 0 0 0-24.4-5.7A9.5 9.5 0 0 0 343 74h30a8.5 8.5 0 0 0 0-17 11 11 0 0 0-9-5z"
          strokeWidth="1.6"
        />
        <circle className="hc-art-glow" cx="388" cy="44" fill="url(#h2-blue-glow)" r="18" />
        <circle className="fill-blue-500" cx="388" cy="44" r="4" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="11" fontWeight="700" x="346" y="94">
          HomecoreOS
        </text>
        <rect className="fill-emerald-100 dark:fill-emerald-950/70" height="17" rx="8.5" width="98" x="346" y="102" />
        <circle className="hc-art-glow fill-emerald-500" cx="357" cy="110.5" r="3.4" />
        <text className="fill-emerald-700 dark:fill-emerald-300" fontSize="8" fontWeight="700" x="366" y="113.5">
          Node connected
        </text>
      </g>

      {/* Legend chip */}
      <g filter="url(#h2-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="28" rx="14" width="192" x="24" y="278" />
        <circle className="fill-cyan-400" cx="42" cy="292" r="4.5" />
        <circle className="fill-amber-400" cx="56" cy="292" r="4.5" />
        <circle className="fill-blue-500" cx="70" cy="292" r="4.5" />
        <path className="stroke-slate-300 dark:stroke-slate-600" d="M82 292h14" fill="none" strokeWidth="1.6" />
        <path className="fill-slate-400" d="M96 288.5l5.5 3.5-5.5 3.5z" />
        <text className="fill-slate-600 dark:fill-slate-300" fontSize="8.5" fontWeight="600" x="110" y="295.5">
          Devices → Node → Cloud
        </text>
      </g>
    </ArtFrame>
  );
}

// ---------------------------------------------------------------------------
// Step 3 — Control and Automate Your Home
// ---------------------------------------------------------------------------

const W3: Pt = [132, 58];
const S3 = 6;

/** Step 3 — hallway scene with a working motion → sunset → light automation. */
export function ControlAutomateArt() {
  const o = W3;
  const s = S3;

  const [sensorX, sensorY] = iso(1.0, 6.5, 5.2, o, s);
  const [lampX, lampY] = iso(18.6, 2.1, 5.6, o, s);
  const [floorWarmX, floorWarmY] = iso(18.6, 5.4, 0.75, o, s);

  return (
    <ArtFrame label="A hallway where a motion sensor switches on a warm ceiling light, with a floating control panel and the automation sequence: motion detected, after sunset, hallway light on">
      <defs>
        <ShadowDef id="c3-shadow" />
        <GlowDef id="c3-warm-glow" color="#f59e0b" />
        <GlowDef id="c3-cyan-glow" color="#22d3ee" />
        <linearGradient id="c3-wash" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#e0e7ff" stopOpacity="0.75" />
          <stop offset="55%" stopColor="#eef2ff" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#f8fafc" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="c3-beam" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#fbbf24" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#fbbf24" stopOpacity="0.05" />
        </linearGradient>
        <linearGradient id="c3-detect" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.04" />
        </linearGradient>
      </defs>
      <Backdrop base="fill-indigo-50/60 dark:fill-slate-950" wash="c3-wash" />

      {/* Hall floor */}
      <IsoBox
        left="fill-[#cfc2ad]"
        o={o}
        right="fill-[#ddd2bf]"
        s={s}
        top="fill-[#ece4d6]"
        x0={0}
        x1={26}
        y0={0}
        y1={9}
        z1={0.7}
      />
      <path className="fill-blue-200/60" d={planeQuad(3.5, 3.2, 22.5, 7, 0.73, o, s)} />
      <path className="fill-blue-300/40" d={planeQuad(5.5, 4, 20.5, 6.2, 0.75, o, s)} />

      {/* Walls */}
      <IsoBox
        left="fill-slate-300 dark:fill-slate-700"
        o={o}
        right="fill-white dark:fill-slate-200"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={1}
        y0={0}
        y1={9}
        z1={7}
      />
      <IsoBox
        left="fill-white dark:fill-slate-200"
        o={o}
        right="fill-slate-300 dark:fill-slate-700"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={26}
        y0={0}
        y1={1}
        z1={7}
      />
      {/* End-of-hall door */}
      <path
        className="fill-slate-200 stroke-slate-300"
        d={poly([
          iso(1, 3.4, 0.7, o, s),
          iso(1, 6.2, 0.7, o, s),
          iso(1, 6.2, 5.4, o, s),
          iso(1, 3.4, 5.4, o, s),
        ])}
        strokeWidth="1.2"
      />
      {/* Light switch panel */}
      <path
        className="fill-blue-500"
        d={poly([
          iso(21.4, 1, 3, o, s),
          iso(23, 1, 3, o, s),
          iso(23, 1, 4.4, o, s),
          iso(21.4, 1, 4.4, o, s),
        ])}
      />

      {/* Motion sensor with detection cone */}
      <IsoBox
        left="fill-slate-200"
        o={o}
        right="fill-white"
        s={s}
        top="fill-white"
        x0={0.2}
        x1={1}
        y0={5.7}
        y1={7.3}
        z0={4.6}
        z1={5.9}
      />
      <path
        fill="url(#c3-detect)"
        d={poly([
          iso(1, 5.9, 5.7, o, s),
          iso(1, 7.1, 5.7, o, s),
          iso(24, 9, 0.72, o, s),
          iso(22, 3.4, 0.72, o, s),
        ])}
      />
      <g>
        <circle className="hc-art-glow" cx={sensorX} cy={sensorY} fill="url(#c3-cyan-glow)" r="18" />
        <circle className="fill-cyan-400" cx={sensorX} cy={sensorY} r="3.4" />
        <path
          className="hc-art-glow stroke-cyan-400"
          d={`M${round1(sensorX + 7)} ${round1(sensorY - 5)}a10 10 0 0 1 0 12`}
          fill="none"
          strokeLinecap="round"
          strokeWidth="1.8"
        />
        <path
          className="hc-art-glow stroke-cyan-300"
          d={`M${round1(sensorX + 12)} ${round1(sensorY - 9)}a16 16 0 0 1 0 20`}
          fill="none"
          strokeLinecap="round"
          strokeWidth="1.8"
        />
      </g>

      {/* Warm wall light with beam */}
      <path
        fill="url(#c3-beam)"
        d={poly([
          iso(17.6, 2.1, 5.6, o, s),
          iso(19.8, 2.1, 5.6, o, s),
          iso(23, 7.6, 0.72, o, s),
          iso(14.4, 7.6, 0.72, o, s),
        ])}
      />
      <ellipse
        className="fill-amber-300/40"
        cx={floorWarmX}
        cy={floorWarmY}
        rx="26"
        ry="12"
      />
      <IsoBox
        left="fill-amber-300"
        o={o}
        right="fill-amber-200"
        s={s}
        top="fill-amber-100"
        x0={17.6}
        x1={19.8}
        y0={1}
        y1={2.1}
        z0={5.4}
        z1={6.3}
      />
      <g>
        <circle className="hc-art-glow" cx={lampX} cy={lampY} fill="url(#c3-warm-glow)" r="30" />
        <circle className="fill-amber-300" cx={lampX} cy={lampY} r="5.5" />
        <circle className="fill-amber-100" cx={lampX - 1.5} cy={lampY - 1.5} r="2" />
      </g>

      {/* Abstract walking figure */}
      {(() => {
        const [fx, fy] = iso(13.6, 4.8, 0.75, o, s);
        return (
          <g>
            <path
              className="hc-art-glow stroke-cyan-400/70"
              d={`M${round1(fx - 20)} ${round1(fy - 16)}c6-4 6 6 12 2`}
              fill="none"
              strokeLinecap="round"
              strokeWidth="2.4"
            />
            <ellipse className="fill-slate-900/10 dark:fill-black/30" cx={fx} cy={fy + 2} rx="11" ry="4" />
            <path
              className="stroke-slate-600 dark:stroke-slate-400"
              d={`M${round1(fx - 3)} ${round1(fy - 14)}l-2 14M${round1(fx + 3)} ${round1(fy - 14)}l3 14`}
              fill="none"
              strokeLinecap="round"
              strokeWidth="3.4"
            />
            <rect
              className="fill-slate-700 dark:fill-slate-400"
              height="15"
              rx="6"
              width="12"
              x={fx - 6}
              y={fy - 30}
            />
            <circle className="fill-slate-700 dark:fill-slate-400" cx={fx} cy={fy - 35} r="5.5" />
          </g>
        );
      })()}

      {/* Floating control panel */}
      <g className="hc-art-float" filter="url(#c3-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="182" rx="18" width="158" x="304" y="18" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="12" fontWeight="700" x="320" y="44">
          Hallway
        </text>
        <text className="fill-slate-400" fontSize="8" x="320" y="57">
          Ground floor · Node 1
        </text>
        <circle className="hc-art-glow fill-emerald-500" cx="446" cy="40" r="4" />

        {/* Light toggle */}
        <rect className="fill-amber-50 dark:fill-amber-950/40" height="40" rx="10" width="126" x="320" y="66" />
        <circle className="fill-amber-400" cx="338" cy="86" r="7" />
        <circle className="fill-amber-200" cx="336.4" cy="84.4" r="2.4" />
        <text className="fill-slate-700 dark:fill-slate-200" fontSize="9" fontWeight="600" x="352" y="83">
          Ceiling light
        </text>
        <text className="fill-amber-600 dark:fill-amber-300" fontSize="7.5" fontWeight="700" x="352" y="95">
          ON · WARM
        </text>
        <rect className="fill-amber-500" height="18" rx="9" width="32" x="414" y="77" />
        <circle className="fill-white" cx="439" cy="86" r="7" />

        {/* Live readings */}
        <rect className="fill-slate-100 dark:fill-slate-700" height="1" width="126" x="320" y="118" />
        <circle className="hc-art-glow fill-cyan-400" cx="326" cy="134" r="4" />
        <text className="fill-slate-500 dark:fill-slate-400" fontSize="9" x="338" y="137.5">
          Motion
        </text>
        <rect className="fill-cyan-100 dark:fill-cyan-950/60" height="14" rx="7" width="52" x="394" y="127" />
        <text className="fill-cyan-700 dark:fill-cyan-300" fontSize="7.5" fontWeight="700" textAnchor="middle" x="420" y="136.5">
          DETECTED
        </text>
        <text className="fill-slate-500 dark:fill-slate-400" fontSize="9" x="320" y="162">
          Temperature
        </text>
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="10" fontWeight="700" textAnchor="end" x="446" y="162.5">
          22.4 °C
        </text>
        <text className="fill-slate-500 dark:fill-slate-400" fontSize="9" x="320" y="184">
          Light level
        </text>
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="10" fontWeight="700" textAnchor="end" x="446" y="184.5">
          12 lx
        </text>
      </g>

      {/* Automation sequence */}
      <g filter="url(#c3-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="92" rx="16" width="444" x="18" y="212" />
        <text
          className="fill-slate-400"
          fontSize="8"
          fontWeight="700"
          letterSpacing="0.16em"
          x="36"
          y="234"
        >
          AUTOMATION · HALLWAY LIGHT
        </text>
        <rect className="fill-emerald-100 dark:fill-emerald-950/70" height="15" rx="7.5" width="46" x="400" y="222" />
        <circle className="hc-art-glow fill-emerald-500" cx="410" cy="229.5" r="3" />
        <text className="fill-emerald-700 dark:fill-emerald-300" fontSize="7.5" fontWeight="700" x="418" y="232.5">
          ACTIVE
        </text>

        {/* Trigger */}
        <rect className="fill-sky-50 dark:fill-sky-950/50" height="50" rx="12" width="124" x="36" y="242" />
        <circle className="fill-sky-400" cx="56" cy="260" r="6" />
        <path
          className="stroke-white"
          d="M53.4 260h5.2M56 257.4v5.2"
          fill="none"
          strokeLinecap="round"
          strokeWidth="1.6"
        />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="9.5" fontWeight="700" x="70" y="262">
          Motion detected
        </text>
        <text className="fill-slate-400" fontSize="7.5" x="70" y="275">
          Hallway PIR sensor
        </text>

        {/* Arrow1 */}
        <path
          className="hc-art-flow stroke-slate-300 dark:stroke-slate-600"
          d="M168 267h24"
          fill="none"
          strokeDasharray="5 5"
          strokeLinecap="round"
          strokeWidth="2"
        />
        <path className="fill-slate-400 dark:fill-slate-500" d="M190 263l6.5 4-6.5 4z" />

        {/* Condition */}
        <rect className="fill-indigo-50 dark:fill-indigo-950/50" height="50" rx="12" width="116" x="198" y="242" />
        <path
          className="fill-indigo-500"
          d="M222 253.5a7.5 7.5 0 1 0 6.6 11.1A8.6 8.6 0 0 1 222 253.5z"
        />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="9.5" fontWeight="700" x="234" y="262">
          After sunset
        </text>
        <text className="fill-slate-400" fontSize="7.5" x="234" y="275">
          21:14 · clear sky
        </text>

        {/* Arrow 2 */}
        <path
          className="hc-art-flow stroke-slate-300 dark:stroke-slate-600"
          d="M320 267h22"
          fill="none"
          strokeDasharray="5 5"
          strokeLinecap="round"
          strokeWidth="2"
        />
        <path className="fill-slate-400 dark:fill-slate-500" d="M342 263l6.5 4-6.5 4z" />

        {/* Action */}
        <rect className="fill-amber-50 dark:fill-amber-950/50" height="50" rx="12" width="112" x="346" y="242" />
        <circle className="fill-amber-400" cx="366" cy="260" r="6.5" />
        <circle className="fill-amber-200" cx="364.4" cy="258.4" r="2.4" />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="9" fontWeight="700" x="378" y="262">
          Hallway light ON
        </text>
        <text className="fill-slate-400" fontSize="7" x="378" y="275">
          Warm white · 60%
        </text>
      </g>
    </ArtFrame>
  );
}

// ---------------------------------------------------------------------------
// Step 4 — Monitor, Manage and Expand
// ---------------------------------------------------------------------------

const W4: Pt = [142, 54];
const S4 = 4.4;

/** Step 4 — a growing home: online Nodes, activity timeline, add-another-Node. */
export function MonitorExpandArt() {
  const o = W4;
  const s = S4;

  const roomLabel = (x: number, y: number, text: string) => {
    const [tx, ty] = iso(x, y, 0.1, o, s);
    return (
      <text
        className="fill-slate-400 dark:fill-slate-500"
        fontSize="8.5"
        fontWeight="600"
        letterSpacing="0.08em"
        textAnchor="middle"
        x={tx}
        y={ty}
      >
        {text}
      </text>
    );
  };

  /** Wall-mounted Node with a glowing status LED. */
  const node = (x0: number, y0: number, x1: number, y1: number, z: number) => (
    <g>
      <IsoBox
        left="fill-blue-800"
        o={o}
        right="fill-blue-700"
        s={s}
        top="fill-blue-500"
        x0={x0}
        x1={x1}
        y0={y0}
        y1={y1}
        z0={z}
        z1={z + 1.8}
      />
      {(() => {
        const [lx, ly] = iso(x1, (y0 + y1) / 2, z + 0.9, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={lx} cy={ly} fill="url(#m4-green-glow)" r="13" />
            <circle className="fill-emerald-400" cx={lx} cy={ly} r="2.4" />
          </g>
        );
      })()}
    </g>
  );

  const node1 = iso(2, 7.4, 4.5, o, s);
  const node2 = iso(24, 2.3, 4.6, o, s);
  const node3 = iso(17, 17, 4.3, o, s);

  return (
    <ArtFrame label="A growing smart home with three online Nodes, a floating activity timeline and a card to add another Node">
      <defs>
        <ShadowDef id="m4-shadow" />
        <GlowDef id="m4-green-glow" color="#34d399" />
        <GlowDef id="m4-amber-glow" color="#f59e0b" />
        <GlowDef id="m4-cyan-glow" color="#22d3ee" />
        <linearGradient id="m4-wash" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#d1fae5" stopOpacity="0.7" />
          <stop offset="55%" stopColor="#ecfdf5" stopOpacity="0.38" />
          <stop offset="100%" stopColor="#f8fafc" stopOpacity="0" />
        </linearGradient>
      </defs>
      <Backdrop base="fill-slate-50 dark:fill-slate-950" wash="m4-wash" />

      {/* Floor */}
      <IsoBox
        left="fill-[#cfc2ad]"
        o={o}
        right="fill-[#ddd2bf]"
        s={s}
        top="fill-[#efe7d9]"
        x0={0}
        x1={38}
        y0={0}
        y1={24}
        z1={0.7}
      />
      <path className="fill-blue-200/60" d={planeQuad(3, 14, 14, 22, 0.72, o, s)} />
      <path className="fill-amber-100/70" d={planeQuad(20, 16, 35, 22.5, 0.72, o, s)} />
      <path className="fill-emerald-100/70" d={planeQuad(20, 3, 35, 10.5, 0.72, o, s)} />

      {/* Back walls */}
      <IsoBox
        left="fill-slate-300 dark:fill-slate-700"
        o={o}
        right="fill-white dark:fill-slate-200"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={1.2}
        y0={0}
        y1={24}
        z1={6.5}
      />
      <IsoBox
        left="fill-white dark:fill-slate-200"
        o={o}
        right="fill-slate-300 dark:fill-slate-700"
        s={s}
        top="fill-slate-200 dark:fill-slate-600"
        x0={0}
        x1={38}
        y0={0}
        y1={1.2}
        z1={6.5}
      />
      {/* Partitions with doorways */}
      <IsoBox
        left="fill-slate-200 dark:fill-slate-600"
        o={o}
        right="fill-slate-100 dark:fill-slate-500"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={16}
        x1={17}
        y0={1.2}
        y1={7.6}
        z1={4.8}
      />
      <IsoBox
        left="fill-slate-200 dark:fill-slate-600"
        o={o}
        right="fill-slate-100 dark:fill-slate-500"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={16}
        x1={17}
        y0={11}
        y1={24}
        z1={4.8}
      />
      <IsoBox
        left="fill-slate-100 dark:fill-slate-500"
        o={o}
        right="fill-slate-200 dark:fill-slate-600"
        s={s}
        top="fill-slate-300 dark:fill-slate-400"
        x0={17}
        x1={38}
        y0={12}
        y1={13}
        z1={4.8}
      />

      {/* Windows */}
      <path
        className="fill-cyan-100 stroke-cyan-300"
        d={poly([
          iso(21, 1.2, 2.8, o, s),
          iso(25, 1.2, 2.8, o, s),
          iso(25, 1.2, 5, o, s),
          iso(21, 1.2, 5, o, s),
        ])}
        strokeWidth="1.1"
      />
      <path
        className="fill-cyan-100 stroke-cyan-300"
        d={poly([
          iso(29, 1.2, 2.8, o, s),
          iso(33, 1.2, 2.8, o, s),
          iso(33, 1.2, 5, o, s),
          iso(29, 1.2, 5, o, s),
        ])}
        strokeWidth="1.1"
      />

      {/* Sensors */}
      {(() => {
        const [sx, sy] = iso(1.2, 16, 4.6, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={sx} cy={sy} fill="url(#m4-cyan-glow)" r="12" />
            <circle className="fill-cyan-400" cx={sx} cy={sy} r="2.6" />
          </g>
        );
      })()}
      {(() => {
        const [sx, sy] = iso(31, 1.2, 4.6, o, s);
        return (
          <g>
            <circle className="hc-art-glow" cx={sx} cy={sy} fill="url(#m4-cyan-glow)" r="12" />
            <circle className="fill-cyan-400" cx={sx} cy={sy} r="2.6" />
          </g>
        );
      })()}

      {/* Ceiling pendants */}
      {[
        [8, 13],
        [27, 8],
        [27, 18],
      ].map(([px, py]) => {
        const [gx, gy] = iso(px, py, 6, o, s);
        return (
          <g key={`${px}-${py}`}>
            <path
              className="stroke-slate-400"
              d={`M${round1(gx)} ${round1(gy - 12)}V${round1(gy - 5)}`}
              fill="none"
              strokeWidth="1.3"
            />
            <circle className="fill-amber-300" cx={gx} cy={gy} r="4.6" />
            <circle className="hc-art-glow" cx={gx} cy={gy} fill="url(#m4-amber-glow)" r="17" />
          </g>
        );
      })}

      {/* Furniture hints */}
      <IsoBox
        left="fill-blue-500"
        o={o}
        right="fill-blue-400"
        s={s}
        top="fill-blue-300"
        x0={3.4}
        x1={9}
        y0={16.6}
        y1={19.6}
        z0={0.7}
        z1={1.9}
      />
      <IsoBox
        left="fill-white"
        o={o}
        right="fill-slate-200"
        s={s}
        top="fill-slate-100"
        x0={21}
        x1={27}
        y0={4.4}
        y1={8.6}
        z0={0.7}
        z1={1.8}
      />
      <IsoBox
        left="fill-emerald-600"
        o={o}
        right="fill-emerald-500"
        s={s}
        top="fill-emerald-400"
        x0={21}
        x1={27}
        y0={6.4}
        y1={8.6}
        z0={1.8}
        z1={2.15}
      />
      <IsoBox
        left="fill-amber-400"
        o={o}
        right="fill-amber-300"
        s={s}
        top="fill-amber-100"
        x0={22}
        x1={26}
        y0={17.6}
        y1={20.4}
        z0={0.7}
        z1={1.6}
      />

      {/* Three online Nodes */}
      {node(1.2, 5.6, 2.2, 9.2, 3.6)}
      {node(22, 1.2, 25.6, 2.2, 3.8)}
      {node(16.2, 15.4, 17, 18.8, 3.4)}

      {/* Room labels */}
      {roomLabel(8.5, 13.5, "LIVING")}
      {roomLabel(31, 8.5, "KITCHEN")}
      {roomLabel(31.5, 19.5, "BEDROOM")}

      {/* Health chip */}
      <g className="hc-art-float" filter="url(#m4-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="30" rx="15" width="154" x="316" y="16" />
        <circle className="hc-art-glow fill-emerald-500" cx="333" cy="31" r="4.5" />
        <text className="fill-slate-700 dark:fill-slate-200" fontSize="9.5" fontWeight="700" x="345" y="34.5">
          3 Nodes · All online
        </text>
      </g>

      {/* Connections into the timeline */}
      <g fill="none">
        <path
          className="hc-art-flow stroke-emerald-400"
          d={`M${round1(node1[0] + 8)} ${round1(node1[1])}C270 60 292 66 316 74`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
        <path
          className="hc-art-flow stroke-blue-400"
          d={`M${round1(node2[0] + 8)} ${round1(node2[1])}C290 44 300 56 316 64`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
        <path
          className="hc-art-flow stroke-emerald-300"
          d={`M${round1(node3[0] + 8)} ${round1(node3[1])}C260 130 292 122 316 112`}
          strokeDasharray="6 6"
          strokeWidth="2"
        />
      </g>

      {/* Activity timeline */}
      <g filter="url(#m4-shadow)">
        <rect className="fill-white dark:fill-slate-900" height="156" rx="16" width="154" x="316" y="56" />
        <text
          className="fill-slate-400"
          fontSize="8"
          fontWeight="700"
          letterSpacing="0.16em"
          x="332"
          y="78"
        >
          ACTIVITY
        </text>
        <rect className="fill-slate-100 dark:fill-slate-700" height="80" rx="1" width="2" x="335" y="92" />
        {[
          { y: 96, dot: "fill-emerald-500", text: "Hallway motion", time: "now" },
          { y: 122, dot: "fill-amber-400", text: "Porch light on", time: "2m" },
          { y: 148, dot: "fill-blue-500", text: "Firmware updated", time: "1h" },
          { y: 174, dot: "fill-slate-300 dark:fill-slate-600", text: "Sensor online", time: "3h" },
        ].map((row) => (
          <g key={row.text}>
            <circle className={`fill-white dark:fill-slate-900`} cx="336" cy={row.y} r="5.5" />
            <circle className={row.dot} cx="336" cy={row.y} r="3.2" />
            <text className="fill-slate-600 dark:fill-slate-300" fontSize="8.5" fontWeight="600" x="348" y={row.y + 3}>
              {row.text}
            </text>
            <text
              className="fill-slate-400"
              fontSize="7.5"
              textAnchor="end"
              x="456"
              y={row.y + 3}
            >
              {row.time}
            </text>
          </g>
        ))}
      </g>

      {/* Flying ghost node toward the add card */}
      <path
        className="stroke-blue-300 dark:stroke-blue-700"
        d="M282 236c18 4 28 10 36 18"
        fill="none"
        strokeDasharray="4 5"
        strokeWidth="1.6"
      />
      <g className="hc-art-float">
        <rect
          className="fill-blue-100 stroke-blue-400 dark:fill-blue-950/70"
          height="16"
          rx="4"
          strokeDasharray="3.5 3"
          strokeWidth="1.4"
          width="26"
          x="262"
          y="226"
        />
        <circle className="fill-emerald-400" cx="270" cy="234" r="2.4" />
        <path className="fill-blue-300" d="M278 231h6v6h-6z" />
      </g>

      {/* Add another Node */}
      <g filter="url(#m4-shadow)">
        <rect
          className="fill-blue-50 stroke-blue-400 dark:fill-blue-950/50 dark:stroke-blue-600"
          height="78"
          rx="16"
          strokeDasharray="7 6"
          strokeWidth="1.6"
          width="154"
          x="316"
          y="226"
        />
        <text className="fill-slate-800 dark:fill-slate-100" fontSize="10" fontWeight="700" x="330" y="254">
          Add another Node
        </text>
        <text className="fill-slate-500 dark:fill-slate-400" fontSize="7.5" x="330" y="268">
          Boards · sensors · rooms
        </text>
        <circle className="fill-blue-500" cx="449" cy="264" r="13" />
        <path
          className="stroke-white"
          d="M449 257.5v13M442.5 264h13"
          fill="none"
          strokeLinecap="round"
          strokeWidth="2.4"
        />
        <circle
          className="hc-art-ping stroke-blue-400"
          cx="449"
          cy="264"
          fill="none"
          strokeWidth="2"
          r="13"
        />
      </g>
    </ArtFrame>
  );
}
