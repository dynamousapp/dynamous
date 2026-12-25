import type { CSSProperties } from "react";
import { accentColor } from "@/lib/profile";

/** A generated avatar: the accent colour, turned by an angle taken from the address, with an initial on top. */
export function Avatar({ address, name, accent, size = 28 }: { address: string; name: string; accent: string; size?: number }) {
  const turn = (parseInt(address.slice(2, 6), 16) % 360) || 0;
  const initial = (name.trim()[0] ?? address.slice(2, 3)).toUpperCase();
  return (
    <span
      className="avatar"
      aria-hidden
      style={{ "--tint": accentColor(accent), "--turn": `${turn}deg`, "--size": `${size}px` } as CSSProperties}
    >
      {initial}
    </span>
  );
}
