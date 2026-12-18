import { useSyncExternalStore } from "react";

export const K3_SIDEBAR_INBOX_ENABLED_KEY = "k3:sidebar-inbox:enabled";
export const K3_SIDEBAR_INBOX_EXPANDED_KEY = "k3:sidebar-inbox:expanded";
const K3_SIDEBAR_INBOX_TOGGLE_EVENT = "k3:sidebar-inbox:enabled-change";

declare global {
  interface Window {
    __K3_DISABLE_SIDEBAR_INBOX__?: boolean;
  }
}

export function isK3SidebarInboxEnabled(): boolean {
  if (typeof window === "undefined") return true;
  if (window.__K3_DISABLE_SIDEBAR_INBOX__ === true) return false;
  try {
    const stored = window.localStorage.getItem(K3_SIDEBAR_INBOX_ENABLED_KEY);
    if (stored === "false" || stored === "0") return false;
  } catch {
    return true;
  }
  return true;
}

export function setK3SidebarInboxEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) {
      window.localStorage.removeItem(K3_SIDEBAR_INBOX_ENABLED_KEY);
    } else {
      window.localStorage.setItem(K3_SIDEBAR_INBOX_ENABLED_KEY, "false");
    }
  } catch {
    // Ignore storage quota or sandbox errors; runtime listeners still observe global override.
  }
  if (enabled) {
    delete window.__K3_DISABLE_SIDEBAR_INBOX__;
  } else {
    window.__K3_DISABLE_SIDEBAR_INBOX__ = true;
  }
  window.dispatchEvent(new Event(K3_SIDEBAR_INBOX_TOGGLE_EVENT));
}

function subscribeK3SidebarInboxEnabled(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === K3_SIDEBAR_INBOX_ENABLED_KEY) {
      listener();
    }
  };
  window.addEventListener(K3_SIDEBAR_INBOX_TOGGLE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(K3_SIDEBAR_INBOX_TOGGLE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useK3SidebarInboxEnabled(): boolean {
  return useSyncExternalStore(subscribeK3SidebarInboxEnabled, isK3SidebarInboxEnabled, () => true);
}
