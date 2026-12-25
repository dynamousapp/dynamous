import type { CSSProperties } from "react";
import { GOV_SYMBOL } from "@/lib/dex";
import logos from "@/generated/logos.json";

/** Symbols with a logo file in public/logos, as SYMBOL.png. */
const LOGOS = new Set<string>(logos);

function source(symbol: string): string | undefined {
  if (symbol === GOV_SYMBOL) return `/logos/${GOV_SYMBOL}.svg`;
  const key = symbol.toUpperCase();
  return LOGOS.has(key) ? `/logos/${key}.png` : undefined;
}

/** A hue taken from the symbol, so a token without a logo keeps the same colour everywhere. */
function hue(symbol: string): number {
  let sum = 0;
  for (const char of symbol) sum = (sum * 31 + char.charCodeAt(0)) % 360;
  return sum;
}

/** The asset's logo, or its initials on a tinted disc when there is no logo for it. Decorative: the symbol is always written next to it. */
export function TokenIcon({ symbol, size = 22 }: { symbol: string; size?: number }) {
  const src = source(symbol);
  const style = { "--size": `${size}px` } as CSSProperties;
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element -- small static files; the image optimiser adds nothing here
    return <img className="token-icon" src={src} alt="" width={size} height={size} loading="lazy" decoding="async" style={style} />;
  }
  return (
    <span className="token-icon letters" aria-hidden style={{ ...style, "--hue": hue(symbol) } as CSSProperties}>
      {symbol.slice(0, 2)}
    </span>
  );
}
