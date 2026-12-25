"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** false during server render and hydration, true afterwards. Prevents an HTML mismatch for wallet state. */
export function useMounted() {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
