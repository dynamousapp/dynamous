"use client";

import { useEffect, useRef, type RefObject } from "react";

/** Number of scenes the field can show. Scene `i` is drawn when progress is `i`. */
export const FIELD_SCENES = 8;

const RING_COLORS = [
  [95, 212, 177],
  [240, 184, 96],
  [240, 124, 108],
  [122, 168, 255],
  [197, 140, 255],
  [95, 212, 177],
  [240, 184, 96],
];
const RINGS = RING_COLORS.length;
const SIZES = [1.2, 1.6, 2.1];
const ALPHAS = [0.55, 0.8, 1];

const smooth = (f: number) => f * f * (3 - 2 * f);
/** A spring-like settle from 0 to 1. */
const settle = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - (1 + 8 * t) * Math.exp(-8 * t));

/**
 * The landing's particle field. Scroll progress morphs one set of particles through a series of
 * shapes; between two shapes they loosen, drift apart and re-form.
 *
 * `target` is where the page wants to be (0 … FIELD_SCENES-1); the field eases toward it and
 * reports the eased value through `onProgress` every frame.
 */
export function LandingField({
  target,
  onProgress,
  className,
}: {
  target: RefObject<number>;
  onProgress: (progress: number) => void;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const report = useRef(onProgress);
  useEffect(() => {
    report.current = onProgress;
  });

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const total = window.innerWidth < 640 ? 3600 : 5600;

    const x = new Float32Array(total);
    const y = new Float32Array(total);
    const vx = new Float32Array(total);
    const vy = new Float32Array(total);
    const r1 = new Float32Array(total);
    const r2 = new Float32Array(total);
    const r3 = new Float32Array(total);
    const r4 = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      r1[i] = Math.random();
      r2[i] = Math.random();
      r3[i] = Math.random();
      r4[i] = Math.random();
    }
    // Particles are drawn in groups that share a size and a ring colour.
    const groups: number[][] = Array.from({ length: RINGS * SIZES.length }, () => []);
    for (let i = 0; i < total; i++) groups[(i % RINGS) * SIZES.length + (i % SIZES.length)].push(i);

    let w = 0;
    let h = 0;
    let cx = 0;
    let cy = 0;
    let u = 0;
    let base = [255, 255, 255];
    let progress = 0;
    let pointerX = -9999;
    let pointerY = -9999;
    let frame = 0;
    let frames = 0;
    let started = 0;
    let alive = true;
    const a = [0, 0];
    const b = [0, 0];

    // ---- Shapes: each writes particle i's position into `out` ----------------------------

    const diamond = (i: number, radius: number, loose: number, out: number[]) => {
      const inner = r3[i] < 0.12;
      const rho = inner ? radius * 0.3 * Math.sqrt(r2[i]) : radius * (1 - loose / 2 + loose * r2[i]);
      const side = r1[i] * 4;
      const k = Math.floor(side);
      const f = side - k;
      const ax = k === 1 ? 1 : k === 3 ? -1 : 0;
      const ay = k === 0 ? -1 : k === 2 ? 1 : 0;
      const bx = k === 0 ? 1 : k === 2 ? -1 : 0;
      const by = k === 1 ? 1 : k === 3 ? -1 : 0;
      out[0] = cx + (ax + (bx - ax) * f) * rho;
      out[1] = cy + (ay + (by - ay) * f) * rho;
    };

    const waves = (i: number, t: number, amplitude: number, speed: number, out: number[]) => {
      const rows = 22;
      const row = Math.floor(r1[i] * rows);
      const depth = row / rows;
      const across = r2[i];
      const wave = 0.5 + 0.5 * Math.sin(across * 16 + t * speed + row * 0.16);
      const height = amplitude * u * 0.34 * wave * wave * wave * (1 - across * 0.45);
      out[0] = cx + (across - 0.5) * w * (0.62 + 0.3 * depth);
      out[1] = cy + u * (0.02 + depth * 0.3) - height * (1 - depth * 0.5);
    };

    const shape = (scene: number, i: number, t: number, out: number[]) => {
      switch (scene) {
        case 0: {
          // The mark. It starts tiny and grows during the intro.
          const grow = reduceMotion ? 1 : 0.12 + 0.88 * settle((t - 0.7) / 1.4);
          diamond(i, u * (w < 640 ? 0.3 : 0.21) * grow, 0.34, out);
          break;
        }
        case 1:
          // The mark, opened up.
          diamond(i, u * 0.34, 0.5, out);
          break;
        case 2: {
          // Night: a crescent moon, and stars where the rest of the disc would be.
          const radius = u * 0.2;
          const angle = r1[i] * Math.PI * 2;
          const distance = radius * Math.sqrt(r2[i]);
          const px = Math.cos(angle) * distance;
          const py = Math.sin(angle) * distance;
          const dx = px - radius * 0.42;
          const dy = py + radius * 0.14;
          if (dx * dx + dy * dy < radius * radius * 0.74) {
            out[0] = r3[i] * w;
            out[1] = r4[i] * h;
          } else {
            out[0] = cx + px;
            out[1] = cy + py - u * 0.02;
          }
          break;
        }
        case 3:
          waves(i, t, 1, 2.2, out);
          break;
        case 4:
          waves(i, t, 0.07, 0.5, out);
          break;
        case 5: {
          // Three cards, one per fee model, each with its own curve.
          const card = i % 3;
          const cw = Math.min(w * 0.27, u * 0.32);
          const ch = cw * 1.3;
          const left = cx + (card - 1) * cw * 1.16 - cw / 2;
          const top = cy - ch / 2;
          if (r3[i] < 0.6) {
            const edge = r1[i] * 2 * (cw + ch);
            let px = 0;
            let py = 0;
            if (edge < cw) px = edge;
            else if (edge < cw + ch) {
              px = cw;
              py = edge - cw;
            } else if (edge < 2 * cw + ch) {
              px = edge - cw - ch;
              py = ch;
            } else py = edge - 2 * cw - ch;
            out[0] = left + px + (r2[i] - 0.5) * 3;
            out[1] = top + py + (r4[i] - 0.5) * 3;
          } else if (r3[i] < 0.9) {
            const across = r1[i];
            const level =
              card === 0
                ? across < 0.3 || across > 0.7
                  ? 0.1
                  : 0.9
                : card === 1
                  ? 1 - Math.abs(((across * 4) % 1) - 0.5) * 2
                  : 1 - Math.abs(across - 0.5) * 2;
            out[0] = left + cw * (0.14 + 0.72 * across);
            out[1] = top + ch * (0.12 + 0.2 * level) + (r2[i] - 0.5) * 3;
          } else {
            out[0] = left + cw * (0.14 + (r4[i] < 0.5 ? 0.5 : 0.32) * r1[i]);
            out[1] = top + ch * (r4[i] < 0.5 ? 0.78 : 0.87) + (r2[i] - 0.5) * 2;
          }
          break;
        }
        case 6: {
          // A slowly turning sphere.
          const lat = 1 - (2 * (i + 0.5)) / total;
          const ring = Math.sqrt(1 - lat * lat);
          const angle = i * 2.399963 + t * 0.3;
          const radius = u * 0.27;
          out[0] = cx + Math.cos(angle) * ring * radius;
          out[1] = cy + lat * radius + Math.sin(angle) * ring * radius * 0.18;
          break;
        }
        default: {
          // A tunnel of rings that keeps flowing outward.
          const phase = ((i % RINGS) + ((t * 0.16) % 1)) / RINGS;
          diamond(i, u * 0.05 * Math.pow(16, phase), 0.06, out);
          if (r3[i] < 0.12) {
            const angle = r1[i] * Math.PI * 2;
            const reach = u * (0.1 + 0.7 * r2[i]);
            out[0] = cx + Math.cos(angle) * reach;
            out[1] = cy + Math.sin(angle) * reach;
          }
        }
      }
    };

    // ---- Frame -----------------------------------------------------------------------------

    const readColor = () => {
      const match = getComputedStyle(canvas).color.match(/[\d.]+/g);
      if (match && match.length >= 3) base = [Number(match[0]), Number(match[1]), Number(match[2])];
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.floor(canvas.clientWidth);
      h = Math.floor(canvas.clientHeight);
      cx = w / 2;
      cy = h / 2;
      u = Math.min(w, h);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const step = (time: number, instant: boolean) => {
      const t = (time - started) / 1000;
      const wanted = Math.min(Math.max(target.current, 0), FIELD_SCENES - 1);
      progress = instant ? wanted : progress + (wanted - progress) * 0.075;
      if (Math.abs(wanted - progress) < 0.0005) progress = wanted;
      report.current(progress);

      const from = Math.min(Math.floor(progress), FIELD_SCENES - 1);
      const to = Math.min(from + 1, FIELD_SCENES - 1);
      const f = progress - from;
      const eased = smooth(f);
      // Halfway between two shapes the particles drift apart before they re-form.
      const burst = Math.sin(Math.PI * f) * u * 0.16;
      const fadeIn = instant ? 1 : Math.min(t / 0.9, 1);
      const colour = Math.max(0, progress - (FIELD_SCENES - 2));

      for (let i = 0; i < total; i++) {
        shape(from, i, t, a);
        let goalX = a[0];
        let goalY = a[1];
        if (f > 0) {
          shape(to, i, t, b);
          goalX += (b[0] - a[0]) * eased + (r3[i] - 0.5) * burst;
          goalY += (b[1] - a[1]) * eased + (r4[i] - 0.5) * burst;
        }
        goalX += Math.sin(t * 1.2 + r4[i] * 6.28) * 1.4;
        goalY += Math.cos(t + r3[i] * 6.28) * 1.4;
        if (instant) {
          x[i] = goalX;
          y[i] = goalY;
          continue;
        }
        let ax = (goalX - x[i]) * 0.09;
        let ay = (goalY - y[i]) * 0.09;
        const dx = x[i] - pointerX;
        const dy = y[i] - pointerY;
        const distance = dx * dx + dy * dy;
        if (distance < 8100 && distance > 0.01) {
          const push = (1 - distance / 8100) * 2.2;
          const length = Math.sqrt(distance);
          ax += (dx / length) * push;
          ay += (dy / length) * push;
        }
        vx[i] = (vx[i] + ax) * 0.78;
        vy[i] = (vy[i] + ay) * 0.78;
        x[i] += vx[i];
        y[i] += vy[i];
      }

      ctx.clearRect(0, 0, w, h);
      for (let g = 0; g < groups.length; g++) {
        const tint = RING_COLORS[Math.floor(g / SIZES.length)];
        const size = SIZES[g % SIZES.length];
        ctx.globalAlpha = ALPHAS[g % SIZES.length] * fadeIn;
        ctx.fillStyle = `rgb(${base[0] + (tint[0] - base[0]) * colour},${base[1] + (tint[1] - base[1]) * colour},${base[2] + (tint[2] - base[2]) * colour})`;
        const list = groups[g];
        for (let n = 0; n < list.length; n++) ctx.fillRect(x[list[n]], y[list[n]], size, size);
      }
    };

    const tick = (time: number) => {
      if (!alive) return;
      if (!started) started = time;
      if (frames++ % 20 === 0) readColor();
      step(time, false);
      frame = requestAnimationFrame(tick);
    };

    // With reduced motion nothing animates: each input is drawn once, already in place.
    const still = () => {
      readColor();
      step(performance.now(), true);
    };

    const onPointer = (event: PointerEvent) => {
      pointerX = event.clientX;
      pointerY = event.clientY;
    };
    const onLeave = () => (pointerX = pointerY = -9999);
    const onResize = () => {
      resize();
      if (reduceMotion) still();
    };
    const themeObserver = new MutationObserver(() => reduceMotion && still());
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    resize();
    readColor();
    // Everything starts as a small cloud at the centre and streams into the first shape.
    for (let i = 0; i < total; i++) {
      const angle = r1[i] * Math.PI * 2;
      const distance = u * 0.3 * r2[i] * r2[i];
      x[i] = cx + Math.cos(angle) * distance;
      y[i] = cy + Math.sin(angle) * distance;
    }

    let poll = 0;
    if (reduceMotion) {
      still();
      let last = target.current;
      poll = window.setInterval(() => {
        if (target.current !== last) {
          last = target.current;
          still();
        }
      }, 100);
    } else frame = requestAnimationFrame(tick);

    window.addEventListener("resize", onResize);
    window.addEventListener("pointermove", onPointer);
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      window.clearInterval(poll);
      themeObserver.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, [target]);

  return <canvas ref={canvasRef} className={className} aria-hidden />;
}
