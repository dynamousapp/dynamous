"use client";

import { useSyncExternalStore } from "react";

const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
};
const read = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

export function ModeToggle() {
  const theme = useSyncExternalStore(subscribe, read, () => "dark");
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {}
  };
  return (
    <button className="mode" role="switch" aria-checked={theme === "light"} aria-label="Light mode" onClick={toggle}>
      <span className="mode-track" aria-hidden>
        <span className="mode-knob" />
      </span>
      Mode
    </button>
  );
}
