"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

const NAV = [
  { href: "/", label: "Home" },
  { href: "/markets", label: "Markets" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/vote", label: "Vote" },
  { href: "/points", label: "Points" },
  { href: "/profile", label: "Profile" },
  { href: "/analytics", label: "Analytics" },
];

/** Page navigation, a row along the top, with one dot that slides to the hovered item and settles back on the active one. */
export function SideNav({ active }: { active: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const activeIndex = Math.max(
    NAV.findIndex((item) => item.href === active),
    0,
  );
  const nav = useRef<HTMLElement>(null);
  const at = hover ?? activeIndex;
  // The links differ in width, so the dot's place is measured; again when the row's size changes (fonts, window).
  useEffect(() => {
    const row = nav.current;
    if (!row) return;
    const place = () => {
      const link = row.querySelectorAll("a")[at];
      if (link) row.style.setProperty("--x", `${link.offsetLeft + link.offsetWidth / 2}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(row);
    return () => observer.disconnect();
  }, [at]);
  return (
    <nav ref={nav} className="side-nav" aria-label="Pages" onMouseLeave={() => setHover(null)}>
      <span className="nav-dot" aria-hidden />
      {NAV.map((item, index) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={index === activeIndex ? "page" : undefined}
          onMouseEnter={() => setHover(index)}
          onFocus={() => setHover(index)}
          onBlur={() => setHover(null)}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
