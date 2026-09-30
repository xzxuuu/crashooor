"use client";

import type { RoundSnapshot } from "@crashooor/protocol/wire";
import { useEffect, useRef, useState } from "react";
import { formatMultiplierBps } from "@/lib/format/amount";
import {
  type ChartPoint,
  type ConnectionStatus,
  currentMultiplier,
  useGameStore,
} from "@/state/game-store";

type Viewport = {
  durationMs: number;
  follow: boolean;
};

type Scene = {
  points: ChartPoint[];
  round: RoundSnapshot | null;
  status: ConnectionStatus;
  multiplier: number;
  elapsedMs: number;
  crashPoint: ChartPoint | null;
};

type Particle = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  size: number;
};

const MAX_DPR = 2;
const MAX_PARTICLES = 220;
const BASE_DURATION_MS = 30_000;

const PALETTE = {
  void: "#07051a",
  voidEdge: "#0d0a24",
  grid: "rgba(157, 107, 255, 0.16)",
  gridLabel: "rgba(155, 144, 196, 0.9)",
  curve: "#ff2fd0",
  curveTip: "#22e8ff",
  crash: "#ff4d6d",
  crashSoft: "#ffa8b8",
  ink: "#f6f1ff",
  muted: "#9b90c4",
  amber: "#ffc94a",
  spark: "#ffd36b",
  sparkFade: "#ff4d6d",
} as const;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4_294_967_296;
  };
}

function sceneFromStore(): Scene {
  const state = useGameStore.getState();
  const round = state.protocolState.round;
  const nowServer = Date.now() + state.serverOffsetMs;
  const lastPoint = state.points.at(-1);
  const stale =
    state.status === "connecting" ||
    state.status === "stale" ||
    state.status === "offline" ||
    state.status === "resyncing" ||
    state.status === "error";
  const rawMultiplier = currentMultiplier(round, nowServer, 0);
  const multiplier = stale ? (lastPoint?.multiplier ?? 1) : rawMultiplier;
  let elapsedMs = stale
    ? (lastPoint?.elapsedMs ?? 0)
    : (lastPoint?.elapsedMs ?? round?.elapsedMs ?? 0);
  if (round?.phase === "running" && !stale && round.startServerTimeMs !== null) {
    elapsedMs = Math.max(0, nowServer - round.startServerTimeMs);
  }
  if (
    round?.phase === "awaiting_finalization" ||
    round?.phase === "finalized" ||
    round?.phase === "settling" ||
    round?.phase === "settled"
  ) {
    elapsedMs = lastPoint?.elapsedMs ?? elapsedMs;
  }
  const points = [...state.points];
  if (round?.phase === "running" && !stale && elapsedMs > (lastPoint?.elapsedMs ?? -1)) {
    points.push({ elapsedMs, multiplier, source: "curve" });
  }
  const crashPoint =
    round &&
    (round.phase === "finalized" || round.phase === "settling" || round.phase === "settled") &&
    round.crashBps !== null &&
    round.crashTimeMillis !== null
      ? {
          elapsedMs: Number(round.crashTimeMillis),
          multiplier: Number(round.crashBps) / 10_000,
          source: "crash" as const,
        }
      : null;
  return { points, round, status: state.status, multiplier, elapsedMs, crashPoint };
}

function drawSmoothCurve(
  context: CanvasRenderingContext2D,
  points: Array<{ x: number; y: number }>,
): void {
  if (points.length === 0) return;
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const midpointX = (previous.x + current.x) / 2;
    const midpointY = (previous.y + current.y) / 2;
    context.quadraticCurveTo(previous.x, previous.y, midpointX, midpointY);
  }
  const last = points.at(-1);
  if (last) context.lineTo(last.x, last.y);
  context.stroke();
}

class CrashChartRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver | null = null;
  private mediaQuery: MediaQueryList | null = null;
  private frame: number | null = null;
  private lastFrameAt = 0;
  private width = 640;
  private height = 360;
  private dpr = 1;
  private reducedMotion = false;
  private viewport: Viewport = { durationMs: BASE_DURATION_MS, follow: true };
  private viewEndMs: number | null = null;
  private particles: Particle[] = [];
  private explosionRound: string | null = null;
  private destroyed = false;

  constructor(canvas: HTMLCanvasElement) {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D is unavailable");
    this.canvas = canvas;
    this.context = context;
    this.mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.reducedMotion = this.mediaQuery.matches;
    this.mediaQuery.addEventListener("change", this.onMotionChange);
    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(canvas);
    this.resize();
    this.lastFrameAt = performance.now();
    this.frame = requestAnimationFrame(this.render);
  }

  setReducedMotion(value: boolean): void {
    this.reducedMotion = value || this.mediaQuery?.matches === true;
    if (this.reducedMotion) this.particles = [];
  }

  zoomBy(factor: number): void {
    this.viewport = {
      ...this.viewport,
      durationMs: clamp(this.viewport.durationMs * factor, 5_000, 120_000),
    };
  }

  resetViewport(): void {
    this.viewport = { durationMs: BASE_DURATION_MS, follow: true };
    this.viewEndMs = null;
  }

  setFollow(follow: boolean): void {
    this.viewport = { ...this.viewport, follow };
    if (follow) this.viewEndMs = null;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mediaQuery?.removeEventListener("change", this.onMotionChange);
    this.mediaQuery = null;
    this.particles = [];
  }

  private readonly onMotionChange = (event: MediaQueryListEvent): void => {
    this.reducedMotion = event.matches;
    if (event.matches) this.particles = [];
  };

  private readonly resize = (): void => {
    const bounds = this.canvas.getBoundingClientRect();
    this.width = Math.max(1, bounds.width);
    this.height = Math.max(1, bounds.height);
    this.dpr = Math.min(MAX_DPR, Math.max(1, window.devicePixelRatio || 1));
    const bitmapWidth = Math.round(this.width * this.dpr);
    const bitmapHeight = Math.round(this.height * this.dpr);
    if (this.canvas.width !== bitmapWidth || this.canvas.height !== bitmapHeight) {
      this.canvas.width = bitmapWidth;
      this.canvas.height = bitmapHeight;
    }
    this.context.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  };

  private readonly render = (timestamp: number): void => {
    if (this.destroyed) return;
    const delta = Math.min(64, timestamp - this.lastFrameAt || 16);
    this.lastFrameAt = timestamp;
    const scene = sceneFromStore();
    this.updateParticles(scene, delta);
    this.draw(scene);
    this.frame = requestAnimationFrame(this.render);
  };

  private updateParticles(scene: Scene, delta: number): void {
    if (scene.crashPoint && scene.round && scene.round.roundId !== this.explosionRound) {
      this.explosionRound = scene.round.roundId;
      if (!this.reducedMotion) this.spawnParticles(scene.crashPoint);
    }
    if (!scene.crashPoint || this.reducedMotion) {
      this.particles = [];
      return;
    }
    const seconds = delta / 1_000;
    this.particles = this.particles.flatMap((particle) => {
      const life = particle.life - seconds;
      if (life <= 0) return [];
      return [
        {
          ...particle,
          x: particle.x + particle.vx * delta,
          y: particle.y + particle.vy * delta,
          vy: particle.vy + 420 * delta,
          life,
        },
      ];
    });
  }

  private spawnParticles(point: ChartPoint): void {
    const random = seededRandom(918273 + Math.round(point.elapsedMs));
    const originX = this.width * 0.78;
    const originY = this.height * 0.45;
    this.particles = Array.from({ length: MAX_PARTICLES }, () => {
      const angle = random() * Math.PI * 2;
      const speed = 1.2 + random() * 4.8;
      return {
        x: originX,
        y: originY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 0.6 + random() * 0.8,
        size: 1.5 + random() * 3.5,
      };
    });
  }

  private draw(scene: Scene): void {
    const context = this.context;
    context.clearRect(0, 0, this.width, this.height);
    const backdrop = context.createLinearGradient(0, 0, 0, this.height);
    backdrop.addColorStop(0, PALETTE.voidEdge);
    backdrop.addColorStop(1, PALETTE.void);
    context.fillStyle = backdrop;
    context.fillRect(0, 0, this.width, this.height);
    const margin = { top: 28, right: 22, bottom: 34, left: 48 };
    const plotWidth = Math.max(1, this.width - margin.left - margin.right);
    const plotHeight = Math.max(1, this.height - margin.top - margin.bottom);
    if (this.viewport.follow || this.viewEndMs === null) {
      this.viewEndMs = scene.elapsedMs + 2_000;
    }
    const endMs = this.viewEndMs;
    const startMs = Math.max(0, endMs - this.viewport.durationMs);
    const visible = scene.points.filter(
      (point) => point.elapsedMs >= startMs - 100 && point.elapsedMs <= endMs + 100,
    );
    const maxMultiplier = Math.max(
      1.25,
      ...visible.map((point) => point.multiplier),
      scene.multiplier * 1.12,
    );
    const logMin = 0;
    const logMax = Math.log(maxMultiplier);
    const xFor = (elapsedMs: number) =>
      margin.left + ((elapsedMs - startMs) / Math.max(1, endMs - startMs)) * plotWidth;
    const yFor = (multiplier: number) =>
      margin.top +
      plotHeight -
      ((Math.log(Math.max(1, multiplier)) - logMin) / Math.max(0.001, logMax - logMin)) *
        plotHeight;
    context.strokeStyle = PALETTE.grid;
    context.lineWidth = 1;
    context.fillStyle = PALETTE.gridLabel;
    context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "right";
    context.textBaseline = "middle";
    for (let index = 0; index <= 4; index += 1) {
      const ratio = index / 4;
      const y = margin.top + ratio * plotHeight;
      context.beginPath();
      context.moveTo(margin.left, y);
      context.lineTo(this.width - margin.right, y);
      context.stroke();
      const value = Math.exp(logMax - ratio * logMax);
      context.fillText(`${value.toFixed(value >= 10 ? 0 : 2)}x`, margin.left - 8, y);
    }
    context.textAlign = "center";
    context.textBaseline = "top";
    for (let index = 0; index <= 4; index += 1) {
      const ratio = index / 4;
      const x = margin.left + ratio * plotWidth;
      context.beginPath();
      context.moveTo(x, margin.top);
      context.lineTo(x, margin.top + plotHeight);
      context.stroke();
      const value = startMs + ratio * (endMs - startMs);
      context.fillText(`${(value / 1000).toFixed(1)}s`, x, margin.top + plotHeight + 10);
    }
    const curvePoints = visible.map((point) => ({
      x: xFor(point.elapsedMs),
      y: yFor(point.multiplier),
    }));
    const curve = context.createLinearGradient(margin.left, 0, this.width - margin.right, 0);
    curve.addColorStop(0, PALETTE.curveTip);
    curve.addColorStop(1, scene.crashPoint ? PALETTE.crash : PALETTE.curve);
    if (curvePoints.length > 1) {
      const baseY = margin.top + plotHeight;
      context.save();
      context.beginPath();
      context.moveTo(curvePoints[0].x, baseY);
      for (const point of curvePoints) context.lineTo(point.x, point.y);
      context.lineTo(curvePoints.at(-1)?.x ?? curvePoints[0].x, baseY);
      context.closePath();
      const wash = context.createLinearGradient(0, margin.top, 0, baseY);
      wash.addColorStop(0, "rgba(255, 47, 208, 0.22)");
      wash.addColorStop(1, "rgba(34, 232, 255, 0.01)");
      context.fillStyle = wash;
      context.fill();
      context.restore();
    }
    context.save();
    context.strokeStyle = curve;
    context.lineWidth = 2.5;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.shadowColor = scene.crashPoint ? "rgba(255, 77, 109, 0.55)" : "rgba(255, 47, 208, 0.6)";
    context.shadowBlur = 14;
    drawSmoothCurve(context, curvePoints);
    context.restore();
    const last = curvePoints.at(-1);
    if (last && scene.round?.phase !== "betting")
      this.drawRocket(context, last.x, last.y, scene.crashPoint !== null);
    if (scene.crashPoint) {
      const crashX = xFor(scene.crashPoint.elapsedMs);
      const crashY = yFor(scene.crashPoint.multiplier);
      context.strokeStyle = PALETTE.crash;
      context.setLineDash([4, 5]);
      context.beginPath();
      context.moveTo(crashX, margin.top);
      context.lineTo(crashX, margin.top + plotHeight);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = PALETTE.crashSoft;
      context.textAlign = "left";
      context.fillText("revealed", Math.min(crashX + 6, this.width - 70), margin.top + 4);
      context.save();
      context.shadowColor = "rgba(255, 77, 109, 0.9)";
      context.shadowBlur = 16;
      context.fillStyle = PALETTE.crash;
      context.beginPath();
      context.arc(crashX, crashY, 4, 0, Math.PI * 2);
      context.fill();
      context.restore();
    }
    for (const particle of this.particles) {
      context.globalAlpha = clamp(particle.life, 0, 1);
      context.fillStyle = particle.life > 0.45 ? PALETTE.spark : PALETTE.sparkFade;
      context.fillRect(particle.x, particle.y, particle.size, particle.size);
    }
    context.globalAlpha = 1;
    context.fillStyle = PALETTE.ink;
    context.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "left";
    context.textBaseline = "top";
    context.fillText(
      formatMultiplierBps(BigInt(Math.round(scene.multiplier * 10_000))),
      margin.left,
      4,
    );
    if (scene.round?.phase === "awaiting_finalization") {
      context.fillStyle = PALETTE.amber;
      context.font = "12px ui-sans-serif, system-ui, sans-serif";
      context.fillText("awaiting on-chain reveal", margin.left, margin.top + 8);
    }
  }

  private drawRocket(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    crashed: boolean,
  ): void {
    context.save();
    context.translate(x, y);
    context.rotate(crashed ? -0.65 : -0.48);
    context.save();
    context.shadowColor = crashed ? "rgba(255, 77, 109, 0.7)" : "rgba(34, 232, 255, 0.7)";
    context.shadowBlur = 12;
    context.fillStyle = crashed ? PALETTE.crash : PALETTE.ink;
    context.beginPath();
    context.moveTo(12, 0);
    context.lineTo(-9, -6);
    context.lineTo(-5, 0);
    context.lineTo(-9, 6);
    context.closePath();
    context.fill();
    context.restore();
    context.fillStyle = PALETTE.curveTip;
    context.beginPath();
    context.moveTo(-5, 0);
    context.lineTo(-14, 5);
    context.lineTo(-11, 0);
    context.lineTo(-14, -5);
    context.closePath();
    context.fill();
    if (!crashed && !this.reducedMotion) {
      context.fillStyle = PALETTE.amber;
      context.beginPath();
      context.moveTo(-8, 0);
      context.lineTo(-18, 3);
      context.lineTo(-14, 0);
      context.lineTo(-18, -3);
      context.closePath();
      context.fill();
    }
    context.restore();
  }
}

type Summary = {
  phase: string;
  roundId: string;
  multiplier: string;
  elapsed: string;
  status: string;
  rows: ChartPoint[];
};

function summaryFromStore(): Summary {
  const state = useGameStore.getState();
  const round = state.protocolState.round;
  const nowServer = Date.now() + state.serverOffsetMs;
  const lastPoint = state.points.at(-1);
  const frozen =
    state.status === "connecting" ||
    state.status === "stale" ||
    state.status === "offline" ||
    state.status === "resyncing" ||
    state.status === "error";
  const multiplier = frozen ? (lastPoint?.multiplier ?? 1) : currentMultiplier(round, nowServer, 0);
  const elapsed = frozen
    ? (lastPoint?.elapsedMs ?? 0)
    : round?.phase === "running" && round.startServerTimeMs !== null
      ? Math.max(0, nowServer - round.startServerTimeMs)
      : (round?.elapsedMs ?? 0);
  return {
    phase: round?.phase ?? "offline",
    roundId: round?.roundId ?? "—",
    multiplier: formatMultiplierBps(BigInt(Math.round(multiplier * 10_000))),
    elapsed: `${(elapsed / 1000).toFixed(2)}s`,
    status: state.status,
    rows: state.points.slice(-12).reverse(),
  };
}

/**
 * A deterministic first render, matching RoundHeader.
 *
 * summaryFromStore reads Date.now(), so using it as a state initializer made the
 * server's markup and React's expected hydration markup disagree about the elapsed
 * counter and the multiplier. React discards the tree and rebuilds it, which is a
 * development warning and a wasted render in production.
 */
const FIRST_SUMMARY: Summary = {
  phase: "offline",
  roundId: "—",
  multiplier: "1.00x",
  elapsed: "0.00s",
  status: "connecting",
  rows: [],
};

export function CrashChart() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<CrashChartRenderer | null>(null);
  const [summary, setSummary] = useState<Summary>(FIRST_SUMMARY);
  const [motion, setMotion] = useState<"system" | "reduced">("system");
  const [follow, setFollow] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new CrashChartRenderer(canvas);
    rendererRef.current = renderer;
    setSummary(summaryFromStore());
    const timer = window.setInterval(() => setSummary(summaryFromStore()), 250);
    return () => {
      window.clearInterval(timer);
      renderer.destroy();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    rendererRef.current?.setReducedMotion(motion === "reduced");
  }, [motion]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      rendererRef.current?.zoomBy(0.8);
    }
    if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      rendererRef.current?.zoomBy(1.25);
    }
    if (event.key === "Home") {
      event.preventDefault();
      rendererRef.current?.resetViewport();
    }
  };

  return (
    <section className="panel overflow-hidden" aria-labelledby="chart-heading">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-3 sm:px-5">
        <div>
          <p className="eyebrow">Live curve</p>
          <h2 id="chart-heading" className="mt-1 text-lg font-semibold text-ink">
            Round {summary.roundId}
          </h2>
        </div>
        <div className="flex items-center gap-2 text-xs text-ink-muted">
          <span className="status-dot" data-status={summary.status} aria-hidden="true" />
          <span>{summary.status === "demo" ? "Demo stream" : summary.status}</span>
        </div>
      </div>
      <div className="relative aspect-[16/8] min-h-[280px] w-full bg-void sm:min-h-[340px]">
        <canvas
          ref={canvasRef}
          className="h-full w-full"
          tabIndex={0}
          role="img"
          aria-label={`Crash curve for round ${summary.roundId}. Current presentation multiplier ${summary.multiplier}.`}
          onKeyDown={handleKeyDown}
        />
        {summary.phase === "awaiting_finalization" && (
          <div className="pointer-events-none absolute left-1/2 top-5 -translate-x-1/2 rounded-full border border-amber/30 bg-amber/10 px-3 py-1 text-xs font-medium text-amber">
            Awaiting on-chain reveal
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline px-4 py-3 text-xs text-ink-muted sm:px-5">
        <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0" aria-label="Chart controls">
          <button
            className="button button-quiet"
            type="button"
            onClick={() => rendererRef.current?.zoomBy(0.8)}
            aria-label="Zoom chart in"
          >
            + Zoom
          </button>
          <button
            className="button button-quiet"
            type="button"
            onClick={() => rendererRef.current?.zoomBy(1.25)}
            aria-label="Zoom chart out"
          >
            − Zoom
          </button>
          <button
            className="button button-quiet"
            type="button"
            onClick={() => {
              rendererRef.current?.resetViewport();
              setFollow(true);
            }}
          >
            Reset
          </button>
          <button
            className="button button-quiet"
            type="button"
            onClick={() => {
              const next = !follow;
              setFollow(next);
              rendererRef.current?.setFollow(next);
            }}
          >
            {follow ? "Following" : "Paused view"}
          </button>
        </fieldset>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={motion === "reduced"}
            onChange={(event) => setMotion(event.target.checked ? "reduced" : "system")}
          />
          Reduce motion
        </label>
      </div>
      <details className="border-t border-hairline px-4 py-3 text-xs text-ink-muted sm:px-5">
        <summary className="cursor-pointer text-ink-soft">Accessible chart summary</summary>
        <p className="mt-2">
          Phase: {summary.phase}. Elapsed: {summary.elapsed}. Presentation multiplier:{" "}
          {summary.multiplier}.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="data-table">
            <caption className="sr-only">Recent crash curve samples</caption>
            <thead>
              <tr>
                <th scope="col">Elapsed</th>
                <th scope="col">Multiplier</th>
              </tr>
            </thead>
            <tbody>
              {summary.rows.map((point) => (
                <tr key={`${point.elapsedMs}-${point.source}`}>
                  <td>{(point.elapsedMs / 1000).toFixed(2)}s</td>
                  <td>{point.multiplier.toFixed(2)}x</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
