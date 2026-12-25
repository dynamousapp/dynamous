"use client";

import { useEffect, useRef, useState } from "react";

/** The width of an element, kept current as the page resizes. 0 until it has been measured. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const compactFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
/** A large amount in few characters: 1,240,000 -> "1.2M". */
export const compact = (value: number) => (Number.isFinite(value) ? compactFormat.format(value) : "–");

const pad = (value: number) => String(value).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A UTC day, e.g. "Dec 16". Days are counted in UTC, like the chain counts them. */
export function dayLabel(seconds: number): string {
  const date = new Date(seconds * 1000);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/** A moment in the visitor's own time zone, e.g. "Dec 16, 14:05". */
export function timeLabel(seconds: number): string {
  const date = new Date(seconds * 1000);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Evenly spaced values from `low` to `high`, both included. */
export const ticks = (low: number, high: number, count: number) => Array.from({ length: count }, (_, i) => low + ((high - low) * i) / (count - 1));

/** What the analytics API says about how far its index has got. */
export type SyncInfo = { block: number; behind: number; time: number; origin: string; locating: boolean } | null;

export async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(String(response.status));
  return response.json() as Promise<T>;
}
