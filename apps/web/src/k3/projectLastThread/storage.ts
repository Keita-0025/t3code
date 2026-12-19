import type { K3RememberedProjectChat } from "./types";

export const K3_PROJECT_LAST_THREAD_STORAGE_KEY = "k3.projectLastThread.v1";
const MAX_REMEMBERED_PROJECTS = 200;

interface StoredPayload {
  readonly version: 1;
  readonly byProjectKey: Record<string, K3RememberedProjectChat>;
}

let memoryMap: Map<string, K3RememberedProjectChat> | null = null;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseRememberedEntry(value: unknown): K3RememberedProjectChat | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!isNonEmptyString(record.environmentId) || !isNonEmptyString(record.projectId)) {
    return null;
  }
  const recordedAt = isNonEmptyString(record.recordedAt)
    ? record.recordedAt
    : "1970-01-01T00:00:00.000Z";
  if (record.kind === "thread" && isNonEmptyString(record.threadId)) {
    return {
      kind: "thread",
      environmentId: record.environmentId,
      threadId: record.threadId,
      projectId: record.projectId,
      recordedAt,
    };
  }
  if (record.kind === "draft" && isNonEmptyString(record.draftId)) {
    return {
      kind: "draft",
      draftId: record.draftId,
      environmentId: record.environmentId,
      projectId: record.projectId,
      recordedAt,
    };
  }
  return null;
}

function readFromLocalStorage(): Map<string, K3RememberedProjectChat> {
  const map = new Map<string, K3RememberedProjectChat>();
  if (typeof window === "undefined") {
    return map;
  }
  try {
    const raw = window.localStorage.getItem(K3_PROJECT_LAST_THREAD_STORAGE_KEY);
    if (!raw) return map;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return map;
    }
    const payload = parsed as { version?: unknown; byProjectKey?: unknown };
    if (
      payload.version !== 1 ||
      typeof payload.byProjectKey !== "object" ||
      payload.byProjectKey === null ||
      Array.isArray(payload.byProjectKey)
    ) {
      return map;
    }
    for (const [projectKey, entry] of Object.entries(
      payload.byProjectKey as Record<string, unknown>,
    )) {
      if (!isNonEmptyString(projectKey)) continue;
      const validated = parseRememberedEntry(entry);
      if (validated !== null) {
        map.set(projectKey, validated);
      }
    }
  } catch {
    // Ignore storage read/parse errors and fall back to empty map.
  }
  return map;
}

function ensureMemoryMap(): Map<string, K3RememberedProjectChat> {
  if (memoryMap === null) {
    memoryMap = readFromLocalStorage();
  }
  return memoryMap;
}

function persistMap(map: ReadonlyMap<string, K3RememberedProjectChat>): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const byProjectKey: Record<string, K3RememberedProjectChat> = {};
    for (const [key, entry] of map) {
      byProjectKey[key] = entry;
    }
    const payload: StoredPayload = { version: 1, byProjectKey };
    window.localStorage.setItem(K3_PROJECT_LAST_THREAD_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota / private-mode storage write failures; memoryMap still works in-session.
  }
}

function pruneMapIfNeeded(map: Map<string, K3RememberedProjectChat>): void {
  if (map.size <= MAX_REMEMBERED_PROJECTS) return;
  const sorted = [...map.entries()].sort(([, a], [, b]) => {
    const aMs = Date.parse(a.recordedAt);
    const bMs = Date.parse(b.recordedAt);
    const safeA = Number.isFinite(aMs) ? aMs : 0;
    const safeB = Number.isFinite(bMs) ? bMs : 0;
    return safeB - safeA;
  });
  map.clear();
  for (const [key, entry] of sorted.slice(0, MAX_REMEMBERED_PROJECTS)) {
    map.set(key, entry);
  }
}

export function getRememberedProjectChat(projectKey: string): K3RememberedProjectChat | null {
  if (!isNonEmptyString(projectKey)) return null;
  return ensureMemoryMap().get(projectKey) ?? null;
}

export function rememberProjectChat(projectKey: string, entry: K3RememberedProjectChat): void {
  if (!isNonEmptyString(projectKey)) return;
  const map = ensureMemoryMap();
  const previous = map.get(projectKey);
  if (
    previous !== undefined &&
    previous.kind === entry.kind &&
    previous.environmentId === entry.environmentId &&
    previous.projectId === entry.projectId &&
    ((previous.kind === "thread" &&
      entry.kind === "thread" &&
      previous.threadId === entry.threadId) ||
      (previous.kind === "draft" && entry.kind === "draft" && previous.draftId === entry.draftId))
  ) {
    return;
  }
  map.set(projectKey, entry);
  pruneMapIfNeeded(map);
  persistMap(map);
}

export function forgetProjectChat(projectKey: string): void {
  if (!isNonEmptyString(projectKey)) return;
  const map = ensureMemoryMap();
  if (!map.delete(projectKey)) return;
  persistMap(map);
}

export function resetK3ProjectLastThreadStorage(): void {
  memoryMap = new Map();
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(K3_PROJECT_LAST_THREAD_STORAGE_KEY);
    } catch {
      // Ignore storage errors in tests / restricted environments.
    }
  }
}
