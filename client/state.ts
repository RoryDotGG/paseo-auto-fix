import { useEffect, useSyncExternalStore } from "react";
import type { WatchState } from "../shared/types";

// One client-wide copy of every agent's WatchState, fed by the autofix.changes subscription and
// by RPC results, so pills, the popover and commands read the same value without extra requests.
const states = new Map<string, WatchState>();
const listeners = new Set<() => void>();

export function putState(state: WatchState | null | undefined): void {
  if (!state) return;
  states.set(state.agentId, state);
  for (const listener of listeners) listener();
}

export function getState(agentId: string): WatchState | null {
  return states.get(agentId) ?? null;
}

export function onStateChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function clearStates(): void {
  states.clear();
  toastListeners.clear();
}

export function useWatchState(agentId: string): WatchState | null {
  return useSyncExternalStore(onStateChange, () => getState(agentId));
}

// Slash commands and Command Center callbacks run outside React, where useToast is unavailable.
// They announce here; the agent's mounted pill icon shows the toast.
export type Announcement = {
  agentId: string;
  message: string;
  variant: "success" | "info" | "warning" | "error";
};
type ToastLike = { show(message: string, options?: { variant?: Announcement["variant"] }): void };
const toastListeners = new Set<(announcement: Announcement) => void>();

export function announce(announcement: Announcement): void {
  for (const listener of toastListeners) listener(announcement);
}

export function useAnnouncements(agentId: string, toast: ToastLike): void {
  useEffect(() => {
    const listener = (announcement: Announcement) => {
      if (announcement.agentId !== agentId) return;
      toast.show(announcement.message, { variant: announcement.variant });
    };
    toastListeners.add(listener);
    return () => {
      toastListeners.delete(listener);
    };
  }, [agentId, toast]);
}
