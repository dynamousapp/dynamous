"use client";

import { useEffect, useRef } from "react";

/** What the particles assemble into: the brand mark, or a piece of text. */
export type Shape = { kind: "mark" } | { kind: "text"; text: string; fit?: "line" | "fill" };

function drawMark(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const r = h < 320 ? h * 0.36 : Math.min(w, h) * (w < 640 ? 0.3 : 0.21);
  const diamond = (radius: number) => {
    ctx.beginPath();
    ctx.moveTo(w / 2, h / 2 - radius);
    ctx.lineTo(w / 2 + radius, h / 2);
    ctx.lineTo(w / 2, h / 2 + radius);
    ctx.lineTo(w / 2 - radius, h / 2);
    ctx.closePath();
  };
  ctx.lineJoin = "round";
  ctx.lineWidth = r * 0.34;
  diamond(r);
  ctx.stroke();
  diamond(r * 0.3);
  ctx.fill();
}

function drawText(ctx: CanvasRenderingContext2D, w: number, h: number, text: string, fit: "line" | "fill", family: string) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (fit === "fill") {
    // One line, as large as the canvas allows.
    const size = Math.min(h * 0.8, (w * 0.92) / (text.length * 0.62));
    ctx.font = `700 ${size}px ${family}`;
    ctx.fillText(text, w / 2, h / 2 + size * 0.04);
    return;
  }
  const size = Math.max(32, Math.min(w * 0.06, 72));
  ctx.font = `${w < 640 ? 700 : 600} ${size}px ${family}`;
  const maxWidth = Math.min(w * 0.86, 880);
  const rows: string[] = [];
  let row = "";
  for (const word of text.split(" ")) {
    const next = row ? `${row} ${word}` : word;
    if (row && ctx.measureText(next).width > maxWidth) {
      rows.push(row);
      row = word;
    } else row = next;
  }
  rows.push(row);
  const lineHeight = size * 1.15;
  rows.forEach((line, i) => ctx.fillText(line, w / 2, h / 2 + (i - (rows.length - 1) / 2) * lineHeight));
}

const keyOf = (shape: Shape) => (shape.kind === "mark" ? "mark" : `${shape.fit ?? "line"}:${shape.text}`);

/**
 * A canvas of particles that assemble into `shape` and re-form when it changes.
 * `energy` (0–1) makes them restless. Their colour is the canvas's CSS `color`.
 * `interactive` lets the pointer push them aside; turn it off for small canvases, where that would empty the shape.
 */
export function Particles({
  shape,
  energy = 0,
  count,
  interactive = true,
  className,
}: {
  shape: Shape;
  energy?: number;
  count?: number;
  interactive?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shapeRef = useRef(shape);
  const energyRef = useRef(energy);
  const appliedKey = useRef(keyOf(shape));
  const retarget = useRef<() => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const small = canvas.clientWidth < 640;
    const total = count ?? (small ? 4200 : 5200);
    // Small canvases get tighter particles so the words stay legible.
    const baseDrift = small ? 0.8 : 1.6;
    const spread = small ? 1 : 2;
    // A canvas the size of an icon needs finer particles, or they merge into a blob.
    const dot = canvas.clientWidth < 80 ? 1 : 1.5;
    const x = new Float32Array(total);
    const y = new Float32Array(total);
    const vx = new Float32Array(total);
    const vy = new Float32Array(total);
    const tx = new Float32Array(total);
    const ty = new Float32Array(total);
    const phase = new Float32Array(total);
    let w = 0;
    let h = 0;
    let color = "#fff";
    let pointerX = -9999;
    let pointerY = -9999;
    let frame = 0;
    let frames = 0;
    let seeded = false;
    let alive = true;

    const draw = () => {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = color;
      for (let i = 0; i < total; i++) ctx.fillRect(x[i], y[i], dot, dot);
    };

    const setTargets = (instant: boolean) => {
      if (!w || !h) return;
      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const o = off.getContext("2d", { willReadFrequently: true })!;
      const current = shapeRef.current;
      if (current.kind === "mark") drawMark(o, w, h);
      else drawText(o, w, h, current.text, current.fit ?? "line", getComputedStyle(document.body).fontFamily);
      const data = o.getImageData(0, 0, w, h).data;
      const points: number[] = [];
      for (let py = 0; py < h; py += 2)
        for (let px = 0; px < w; px += 2) if (data[(py * w + px) * 4 + 3] > 128) points.push(px, py);
      const available = points.length / 2;
      if (!available) return;
      for (let i = 0; i < total; i++) {
        const j = Math.floor(Math.random() * available);
        tx[i] = points[j * 2] + (Math.random() - 0.5) * spread;
        ty[i] = points[j * 2 + 1] + (Math.random() - 0.5) * spread;
        if (instant) {
          x[i] = tx[i];
          y[i] = ty[i];
          vx[i] = vy[i] = 0;
        } else {
          vx[i] += Math.random() * 14 - 7;
          vy[i] += Math.random() * 14 - 7;
        }
      }
      if (instant) draw();
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextW = Math.floor(canvas.clientWidth);
      const nextH = Math.floor(canvas.clientHeight);
      if (!nextW || !nextH || (nextW === w && nextH === h)) return;
      w = nextW;
      h = nextH;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!seeded) {
        seeded = true;
        for (let i = 0; i < total; i++) {
          // Start as a small cloud at the centre and stream outward into the shape.
          const angle = Math.random() * Math.PI * 2;
          const distance = Math.min(w, h) * 0.3 * Math.random() ** 2;
          x[i] = w / 2 + Math.cos(angle) * distance;
          y[i] = h / 2 + Math.sin(angle) * distance;
          phase[i] = Math.random() * Math.PI * 2;
        }
      }
      setTargets(reduceMotion);
    };

    const tick = (time: number) => {
      if (!alive) return;
      if (frames++ % 20 === 0) color = getComputedStyle(canvas).color;
      const level = Math.min(Math.max(energyRef.current, 0), 1);
      const drift = baseDrift * (1 + level * 3);
      const noise = level * 0.7;
      for (let i = 0; i < total; i++) {
        // A slow drift keeps the shape alive once the particles have settled.
        const goalX = tx[i] + Math.sin(time * 0.0012 + phase[i]) * drift;
        const goalY = ty[i] + Math.cos(time * 0.001 + phase[i] * 1.3) * drift;
        let ax = (goalX - x[i]) * 0.045 + (Math.random() - 0.5) * noise;
        let ay = (goalY - y[i]) * 0.045 + (Math.random() - 0.5) * noise;
        const dx = x[i] - pointerX;
        const dy = y[i] - pointerY;
        const distance = dx * dx + dy * dy;
        if (distance < 6400 && distance > 0.01) {
          const push = (1 - distance / 6400) * 1.8;
          const length = Math.sqrt(distance);
          ax += (dx / length) * push;
          ay += (dy / length) * push;
        }
        vx[i] = (vx[i] + ax) * 0.86;
        vy[i] = (vy[i] + ay) * 0.86;
        x[i] += vx[i];
        y[i] += vy[i];
      }
      draw();
      frame = requestAnimationFrame(tick);
    };

    const onPointer = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointerX = event.clientX - rect.left;
      pointerY = event.clientY - rect.top;
    };
    const onLeave = () => (pointerX = pointerY = -9999);

    // With reduced motion nothing animates, so colour changes are redrawn by hand.
    const themeObserver = new MutationObserver(() => {
      color = getComputedStyle(canvas).color;
      if (reduceMotion) draw();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    retarget.current = () => {
      color = getComputedStyle(canvas).color;
      setTargets(reduceMotion);
    };

    color = getComputedStyle(canvas).color;
    const sizeObserver = new ResizeObserver(resize);
    sizeObserver.observe(canvas);
    resize();
    if (!reduceMotion) frame = requestAnimationFrame(tick);
    // The mark needs no font; text already on screen is redrawn once the real font has loaded.
    document.fonts.ready.then(() => {
      if (alive && shapeRef.current.kind === "text") setTargets(reduceMotion);
    });

    if (interactive) window.addEventListener("pointermove", onPointer);
    document.documentElement.addEventListener("pointerleave", onLeave);

    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      themeObserver.disconnect();
      sizeObserver.disconnect();
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, [count, interactive]);

  useEffect(() => {
    shapeRef.current = shape;
    energyRef.current = energy;
    const key = keyOf(shape);
    if (appliedKey.current !== key) {
      appliedKey.current = key;
      retarget.current();
    }
  });

  return <canvas ref={canvasRef} className={className} aria-hidden />;
}
