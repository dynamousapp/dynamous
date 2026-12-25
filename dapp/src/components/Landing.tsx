"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { FIELD_SCENES, LandingField } from "./LandingField";
import { ModeToggle } from "./ModeToggle";
import { SideNav } from "./SideNav";
import { NETWORK_NAME } from "@/lib/dex";
import { BuyLink, SocialLink } from "@/components/SocialLink";

/** One line per scene of the particle field. Scene 0, the mark, has none. */
const LINES = [
  "",
  "Swap fees that follow the market.",
  "Higher when the market is closed.",
  "Higher when the price moves fast.",
  "Lower when it is calm.",
  "One hook. Three fee models.",
  "Built on Uniswap v4.",
  "This way to the markets.",
];
const LAST = FIELD_SCENES - 1;

export function Landing() {
  const target = useRef(0);
  const lines = useRef<(HTMLElement | null)[]>([]);
  const hint = useRef<HTMLButtonElement>(null);
  const cta = useRef<HTMLAnchorElement>(null);
  const [scene, setScene] = useState(0);
  const sceneRef = useRef(0);

  const go = useCallback((value: number) => {
    target.current = Math.max(0, Math.min(LAST, value));
  }, []);

  // Called by the field every frame with the eased scroll progress. Styles are written straight
  // to the elements so that scrolling does not re-render React.
  const onProgress = useCallback((progress: number) => {
    lines.current.forEach((element, index) => {
      if (!element) return;
      const distance = index - progress;
      const opacity = Math.max(0, 1 - Math.abs(distance) * 2.4);
      element.style.opacity = String(opacity);
      element.style.transform = `translate(-50%, calc(-50% + ${distance * 28}px))`;
      element.style.filter = opacity < 1 ? `blur(${(1 - opacity) * 6}px)` : "none";
    });
    if (hint.current) {
      const opacity = Math.max(0, 1 - progress * 4);
      hint.current.style.opacity = String(opacity);
      hint.current.style.pointerEvents = opacity < 0.1 ? "none" : "auto";
    }
    if (cta.current) {
      const opacity = Math.max(0, 1 - (LAST - progress) * 2.4);
      cta.current.style.opacity = String(opacity);
      cta.current.style.pointerEvents = opacity < 0.5 ? "none" : "auto";
    }
    const nearest = Math.round(progress);
    if (nearest !== sceneRef.current) {
      sceneRef.current = nearest;
      setScene(nearest);
    }
  }, []);

  // Scrolling is continuous: the wheel, a drag or the keys move the target, and the field eases
  // after it. Once input stops, the target settles on the nearest scene.
  useEffect(() => {
    let idle = 0;
    const settleSoon = () => {
      window.clearTimeout(idle);
      idle = window.setTimeout(() => go(Math.round(target.current)), 900);
    };
    const onWheel = (event: WheelEvent) => {
      go(target.current + event.deltaY / 420);
      settleSoon();
    };
    let touchY = 0;
    const onTouchStart = (event: TouchEvent) => (touchY = event.touches[0].clientY);
    const onTouchMove = (event: TouchEvent) => {
      const next = event.touches[0].clientY;
      go(target.current + (touchY - next) / 320);
      touchY = next;
      settleSoon();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown" || event.key === "PageDown") go(Math.round(target.current) + 1);
      else if (event.key === "ArrowUp" || event.key === "PageUp") go(Math.round(target.current) - 1);
      else if (event.key === "Home") go(0);
      else if (event.key === "End") go(LAST);
    };
    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(idle);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKey);
    };
  }, [go]);

  return (
    <main className="landing">
      <LandingField className="landing-canvas" target={target} onProgress={onProgress} />

      <h1 className="sr-only">Dynamous</h1>
      <p className="sr-only" aria-live="polite">
        {LINES[scene] || "Dynamous, a dynamic-fee exchange."}
      </p>
      {LINES.map((line, index) =>
        line ? (
          <p
            key={line}
            className="landing-line"
            aria-hidden
            ref={(element) => {
              lines.current[index] = element;
            }}
          >
            {line}
          </p>
        ) : null,
      )}
      <Link href="/markets" className="button landing-cta" ref={cta} tabIndex={scene === LAST ? 0 : -1}>
        Launch app
      </Link>

      <div className="landing-chrome">
        <div className="corner top left">
          <Link href="/markets" className="corner-strong arrow-link">
            Dynamous <span aria-hidden>→</span>
          </Link>
          <span>Dynamic-fee exchange</span>
          <span>
            <Link href="/markets">Markets</Link> · <Link href="/portfolio">Portfolio</Link> · <Link href="/token">DYN token</Link>
          </span>
          <SocialLink label />
          <BuyLink className="button small" />
        </div>

        <div className="corner top right">
          <span className="corner-strong">Uniswap v4 hooks</span>
          <span>Stocks, funds, commodities and crypto</span>
          <span>{NETWORK_NAME}</span>
        </div>

        <SideNav active={scene === LAST ? "/markets" : "/"} />

        <div className="corner bottom left">
          <ModeToggle />
        </div>

        <button className="scroll-hint" ref={hint} aria-label="Next" onClick={() => go(Math.round(target.current) + 1)}>
          <svg width="16" height="34" viewBox="0 0 16 34" fill="none" aria-hidden>
            <path d="M8 1v31M2 26l6 6 6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        <p className="corner bottom right">
          Fees that move with the asset: market hours, volatility, and distance from the peg.
        </p>
      </div>
    </main>
  );
}
