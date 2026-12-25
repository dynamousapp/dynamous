"use client";

import { useState } from "react";
import { SLIPPAGE_CHOICES, SLIPPAGE_MAX, SLIPPAGE_MIN, formatSlippage, type SlippageMode } from "@/lib/profile";

/**
 * Chooses a slippage tolerance: automatic, one of the shortcuts, or any typed percentage.
 * @param auto What automatic resolves to right now, when that is known.
 */
export function SlippagePicker({
  mode,
  value,
  auto,
  onChange,
}: {
  mode: SlippageMode;
  value: number;
  auto?: number;
  onChange: (mode: SlippageMode, value: number) => void;
}) {
  const custom = mode === "fixed" && !SLIPPAGE_CHOICES.includes(value);
  // What the visitor is typing. Until they type, the box shows the saved custom value, which can
  // arrive after the first render.
  const [input, setTyped] = useState<string | null>(null);
  const typed = input ?? (custom ? String(value / 100) : "");
  const parsed = Math.round(Number(typed.replace(",", ".")) * 100);
  const typedBad = typed !== "" && !(parsed >= SLIPPAGE_MIN && parsed <= SLIPPAGE_MAX);

  return (
    <div className="slippage">
      <div className="tabs four" role="tablist">
        <button role="tab" aria-selected={mode === "auto"} className={mode === "auto" ? "tab active" : "tab"} onClick={() => {
            setTyped(null);
            onChange("auto", value);
          }}>
          Auto{auto !== undefined && mode === "auto" ? ` · ${formatSlippage(auto)}` : ""}
        </button>
        {SLIPPAGE_CHOICES.map((choice) => {
          const on = mode === "fixed" && value === choice;
          return (
            <button
              key={choice}
              role="tab"
              aria-selected={on}
              className={on ? "tab active" : "tab"}
              onClick={() => {
                setTyped(null);
                onChange("fixed", choice);
              }}
            >
              {formatSlippage(choice)}
            </button>
          );
        })}
      </div>
      <label className={custom ? "slippage-custom active" : "slippage-custom"}>
        <span>Custom</span>
        <input
          inputMode="decimal"
          placeholder="0.25"
          aria-label="Custom slippage tolerance in percent"
          aria-invalid={typedBad}
          value={typed}
          onChange={(e) => {
            const text = e.target.value.replace(/[^0-9.,]/g, "").slice(0, 5);
            setTyped(text);
            const next = Math.round(Number(text.replace(",", ".")) * 100);
            if (next >= SLIPPAGE_MIN && next <= SLIPPAGE_MAX) onChange("fixed", next);
          }}
        />
        <span>%</span>
      </label>
      {typedBad && (
        <p className="bad-text small">
          Enter a value between {formatSlippage(SLIPPAGE_MIN)} and {formatSlippage(SLIPPAGE_MAX)}.
        </p>
      )}
    </div>
  );
}
