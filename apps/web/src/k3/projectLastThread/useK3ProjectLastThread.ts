import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useState } from "react";

import type { SidebarRouteReveal } from "../../components/sidebar/routeReveal";
import {
  composerDraftHasUserContent,
  type DraftId,
  type DraftThreadState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { ThreadRouteTarget } from "../../threadRoutes";
import {
  buildGroupProjectRefKeys,
  buildThreadSwitchRouteKey,
  findProjectGroupForRef,
  resolveProjectSwitchTarget,
  threadCandidateKey,
} from "./resolver";
import { getRememberedProjectChat, rememberProjectChat } from "./storage";
import type {
  K3ProjectLastThreadDraftRecord,
  K3ProjectSwitchAction,
  K3ProjectSwitchRouteState,
} from "./types";

interface PendingExplicitProjectSwitch {
  readonly seq: number;
  readonly scopeKey: string;
  readonly hadSupersededInFlight: boolean;
}

interface InFlightSwitchNavigation {
  readonly seq: number;
  readonly targetScopeKey: string;
  readonly targetProjectRefKeys: ReadonlySet<string>;
  readonly expectedRouteKey: string | null;
}

interface LatestCommittedSwitch {
  readonly seq: number;
  readonly action: K3ProjectSwitchAction;
}

interface SnapshotForRecord {
  readonly routeTarget: ThreadRouteTarget | null;
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly routeRowThreadKey: string | null;
  readonly routeDraftThread: DraftThreadState | null;
  readonly routeDraftRedirect: ScopedThreadRef | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
}

interface NavigationCallbacks {
  readonly navigateToThread: (threadRef: ScopedThreadRef) => Promise<unknown> | void;
  readonly navigateToDraft: (draftId: DraftId) => void;
  readonly handleNewThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ draftId: DraftId; threadId: string } | null>;
  readonly resolveNewDraftProjectRef: (group: SidebarProjectSnapshot) => ScopedProjectRef;
}

interface ControllerRuntimeState {
  switchSeq: number;
  clearPendingRevealOnNextRender: boolean;
  inFlight: InFlightSwitchNavigation | null;
  /** Route keys initiated by superseded rapid switches mapped to expiry epoch ms. */
  readonly supersededRouteKeys: Map<string, number>;
  latestCommitted: LatestCommittedSwitch | null;
  snapshot: SnapshotForRecord | null;
  nav: NavigationCallbacks | null;
}

const MAX_SUPERSEDED_ROUTE_KEYS = 32;
const SUPERSEDED_ROUTE_TTL_MS = 5000;

const runtimeByToken = new WeakMap<object, ControllerRuntimeState>();

function getOrCreateRuntime(token: object): ControllerRuntimeState {
  let state = runtimeByToken.get(token);
  if (state === undefined) {
    state = {
      switchSeq: 0,
      clearPendingRevealOnNextRender: false,
      inFlight: null,
      supersededRouteKeys: new Map<string, number>(),
      latestCommitted: null,
      snapshot: null,
      nav: null,
    };
    runtimeByToken.set(token, state);
  }
  return state;
}

function pruneExpiredSuperseded(map: Map<string, number>, nowMs: number): void {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= nowMs) {
      map.delete(key);
    }
  }
}

function addSupersededRouteKey(map: Map<string, number>, routeKey: string | null): void {
  if (!routeKey) return;
  const nowMs = Date.now();
  pruneExpiredSuperseded(map, nowMs);
  map.delete(routeKey);
  if (map.size >= MAX_SUPERSEDED_ROUTE_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(routeKey, nowMs + SUPERSEDED_ROUTE_TTL_MS);
}

function consumeSupersededRouteKey(map: Map<string, number>, routeKey: string): boolean {
  const expiresAt = map.get(routeKey);
  if (expiresAt === undefined) return false;
  map.delete(routeKey);
  return expiresAt > Date.now();
}

export interface K3ProjectLastThreadController {
  readonly handleExplicitScopeChange: (nextScopeKeys: readonly string[]) => void;
  readonly suppressStaleRouteReveal: (
    reveal: SidebarRouteReveal,
    routeRevealKey: string | null,
  ) => void;
  readonly _internal: {
    readonly token: object;
    readonly pendingSwitch: PendingExplicitProjectSwitch | null;
    readonly setPendingSwitch: (next: PendingExplicitProjectSwitch | null) => void;
  };
}

export interface UseK3ProjectLastThreadSyncInput {
  readonly routeTarget: ThreadRouteTarget | null;
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly routeRowThreadKey: string | null;
  readonly routeDraftThread: DraftThreadState | null;
  readonly routeDraftRedirect: ScopedThreadRef | null;
  readonly routeRevealKey: string | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly workingThreads: readonly EnvironmentThreadShell[];
  readonly navigateToThread: (threadRef: ScopedThreadRef) => Promise<unknown> | void;
  readonly navigateToDraft: (draftId: DraftId) => void;
  readonly handleNewThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ draftId: DraftId; threadId: string } | null>;
  readonly resolveNewDraftProjectRef: (group: SidebarProjectSnapshot) => ScopedProjectRef;
}

function resolveCurrentRouteState(snapshot: SnapshotForRecord): K3ProjectSwitchRouteState {
  if (snapshot.routeTarget?.kind === "draft") {
    const draft = snapshot.routeDraftThread;
    const promotedTo = draft?.promotedTo ?? snapshot.routeDraftRedirect ?? null;
    if (promotedTo !== null) {
      const promotedShell = snapshot.threads.find(
        (candidate) =>
          candidate.environmentId === promotedTo.environmentId &&
          candidate.id === promotedTo.threadId,
      );
      if (promotedShell !== undefined) {
        return {
          kind: "thread",
          environmentId: promotedShell.environmentId,
          threadId: promotedShell.id,
          projectId: promotedShell.projectId,
        };
      }
    }
    if (draft !== null) {
      return {
        kind: "draft",
        draftId: snapshot.routeTarget.draftId,
        environmentId: draft.environmentId,
        projectId: draft.projectId,
        promotedTo,
      };
    }
  }

  if (snapshot.routeRowThreadKey !== null) {
    const shell = snapshot.threads.find(
      (candidate) => threadCandidateKey(candidate) === snapshot.routeRowThreadKey,
    );
    if (shell !== undefined) {
      return {
        kind: "thread",
        environmentId: shell.environmentId,
        threadId: shell.id,
        projectId: shell.projectId,
      };
    }
  }

  if (snapshot.routeThreadRef !== null) {
    const shell = snapshot.threads.find(
      (candidate) =>
        candidate.environmentId === snapshot.routeThreadRef!.environmentId &&
        candidate.id === snapshot.routeThreadRef!.threadId,
    );
    if (shell !== undefined) {
      return {
        kind: "thread",
        environmentId: shell.environmentId,
        threadId: shell.id,
        projectId: shell.projectId,
      };
    }
  }

  return { kind: "other" };
}

function buildActionForCurrentRoute(route: K3ProjectSwitchRouteState): K3ProjectSwitchAction {
  if (route.kind === "thread") {
    return {
      kind: "thread",
      threadRef: scopeThreadRef(route.environmentId, route.threadId),
      source: "remembered",
    };
  }
  if (route.kind === "draft" && route.promotedTo == null) {
    return {
      kind: "draft",
      draftId: route.draftId,
      source: "remembered-draft",
    };
  }
  return { kind: "stay", reason: "not-single-project" };
}

function recordCurrentRouteIfEligible(snapshot: SnapshotForRecord): void {
  const current = resolveCurrentRouteState(snapshot);
  const nowIso = new Date().toISOString();

  if (current.kind === "thread") {
    const shell = snapshot.threads.find(
      (candidate) =>
        candidate.environmentId === current.environmentId && candidate.id === current.threadId,
    );
    if (shell === undefined || shell.archivedAt !== null) return;
    const group = findProjectGroupForRef(snapshot.scopeGroups, {
      environmentId: shell.environmentId,
      projectId: shell.projectId,
    });
    if (group === null) return;
    rememberProjectChat(group.projectKey, {
      kind: "thread",
      environmentId: shell.environmentId,
      threadId: shell.id,
      projectId: shell.projectId,
      recordedAt: nowIso,
    });
    return;
  }

  if (current.kind === "draft" && current.promotedTo == null) {
    const group = findProjectGroupForRef(snapshot.scopeGroups, {
      environmentId: current.environmentId,
      projectId: current.projectId,
    });
    if (group === null) return;
    rememberProjectChat(group.projectKey, {
      kind: "draft",
      draftId: current.draftId,
      environmentId: current.environmentId,
      projectId: current.projectId,
      recordedAt: nowIso,
    });
  }
}

function readAllDraftRecords(
  allThreads: readonly EnvironmentThreadShell[],
): K3ProjectLastThreadDraftRecord[] {
  const store = useComposerDraftStore.getState();
  const records: K3ProjectLastThreadDraftRecord[] = [];
  const seenDraftIds = new Set<string>();

  for (const [rawDraftId, session] of Object.entries(store.draftThreadsByThreadKey)) {
    const draftId = rawDraftId as DraftId;
    seenDraftIds.add(draftId);
    const draft = store.draftsByThreadKey[draftId];
    records.push({
      draftId,
      threadId: session.threadId,
      environmentId: session.environmentId,
      projectId: session.projectId,
      createdAt: session.createdAt,
      promotedTo: session.promotedTo ?? store.getPromotedDraftRedirect(draftId) ?? null,
      hasUserContent: composerDraftHasUserContent(draft),
    });
  }

  // Include drafts whose session was cleaned up after promotion so remembered drafts follow to the server thread.
  const promotedRedirects = (
    store as { readonly promotedDraftRedirects?: Readonly<Record<string, ScopedThreadRef>> }
  ).promotedDraftRedirects;
  if (promotedRedirects) {
    for (const [rawDraftId, targetRef] of Object.entries(promotedRedirects)) {
      if (seenDraftIds.has(rawDraftId)) continue;
      const promotedShell = allThreads.find(
        (candidate) =>
          candidate.environmentId === targetRef.environmentId &&
          candidate.id === targetRef.threadId,
      );
      if (promotedShell === undefined) continue;
      records.push({
        draftId: rawDraftId as DraftId,
        threadId: promotedShell.id,
        environmentId: promotedShell.environmentId,
        projectId: promotedShell.projectId,
        createdAt: promotedShell.createdAt,
        promotedTo: targetRef,
        hasUserContent: false,
      });
    }
  }

  return records;
}

/**
 * Controller created before `setProjectScopeKeys` and `resolveSidebarRouteReveal` in `Sidebar.tsx`.
 */
export function useK3ProjectLastThreadController(): K3ProjectLastThreadController {
  const [token] = useState<object>(() => ({}));
  const [pendingSwitch, setPendingSwitch] = useState<PendingExplicitProjectSwitch | null>(null);

  const handleExplicitScopeChange = (nextScopeKeys: readonly string[]) => {
    const runtime = getOrCreateRuntime(token);
    if (runtime.snapshot !== null && runtime.inFlight === null) {
      recordCurrentRouteIfEligible(runtime.snapshot);
    }

    const hadSupersededInFlight = runtime.inFlight !== null;
    if (runtime.inFlight !== null) {
      addSupersededRouteKey(runtime.supersededRouteKeys, runtime.inFlight.expectedRouteKey);
      runtime.inFlight = null;
    }

    runtime.clearPendingRevealOnNextRender = true;
    runtime.switchSeq += 1;
    const seq = runtime.switchSeq;

    if (nextScopeKeys.length === 1) {
      const scopeKey = nextScopeKeys[0]!;
      setPendingSwitch({ seq, scopeKey, hadSupersededInFlight });
    } else {
      // Preserve current route as reconciliation anchor if an earlier empty-project draft resolves late.
      const fallbackAction =
        runtime.snapshot !== null
          ? buildActionForCurrentRoute(resolveCurrentRouteState(runtime.snapshot))
          : ({ kind: "stay", reason: "not-single-project" } as const);
      runtime.latestCommitted = {
        seq,
        action: fallbackAction,
      };
      setPendingSwitch(null);
    }
  };

  const suppressStaleRouteReveal = (reveal: SidebarRouteReveal, routeRevealKey: string | null) => {
    const runtime = getOrCreateRuntime(token);
    if (runtime.clearPendingRevealOnNextRender) {
      runtime.clearPendingRevealOnNextRender = false;
      if (routeRevealKey !== null && reveal.observedKey === routeRevealKey) {
        reveal.pendingKey = null;
        reveal.pendingInPlace = false;
      }
    }

    if (routeRevealKey === null) return;

    if (runtime.inFlight !== null && runtime.inFlight.expectedRouteKey === routeRevealKey) {
      runtime.inFlight = null;
      return;
    }

    if (consumeSupersededRouteKey(runtime.supersededRouteKeys, routeRevealKey)) {
      // Consume stale reveal from a superseded rapid switch before resolveSidebarRouteReveal runs.
      reveal.observedKey = routeRevealKey;
      reveal.pendingKey = null;
      reveal.pendingInPlace = false;
    }
  };

  return {
    handleExplicitScopeChange,
    suppressStaleRouteReveal,
    _internal: {
      token,
      pendingSwitch,
      setPendingSwitch,
    },
  };
}

/**
 * Syncs live sidebar state and executes one-shot navigation for explicit single-project switches.
 */
export function useK3ProjectLastThreadSync(
  controller: K3ProjectLastThreadController,
  input: UseK3ProjectLastThreadSyncInput,
): void {
  const { token, pendingSwitch, setPendingSwitch } = controller._internal;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest committed sidebar snapshot and callbacks into non-render controller runtime
  useLayoutEffect(() => {
    const runtime = getOrCreateRuntime(token);
    const snapshot: SnapshotForRecord = {
      routeTarget: input.routeTarget,
      routeThreadRef: input.routeThreadRef,
      routeRowThreadKey: input.routeRowThreadKey,
      routeDraftThread: input.routeDraftThread,
      routeDraftRedirect: input.routeDraftRedirect,
      threads: input.threads,
      scopeGroups: input.scopeGroups,
    };
    runtime.snapshot = snapshot;
    runtime.nav = {
      navigateToThread: input.navigateToThread,
      navigateToDraft: input.navigateToDraft,
      handleNewThread: input.handleNewThread,
      resolveNewDraftProjectRef: input.resolveNewDraftProjectRef,
    };

    const currentInFlight = runtime.inFlight;
    if (currentInFlight !== null) {
      const currentRoute = resolveCurrentRouteState(snapshot);
      if (
        (currentRoute.kind === "thread" || currentRoute.kind === "draft") &&
        currentInFlight.targetProjectRefKeys.has(
          `${currentRoute.environmentId}:${currentRoute.projectId}`,
        )
      ) {
        runtime.inFlight = null;
      }
    }
  }, [
    input.handleNewThread,
    input.navigateToDraft,
    input.navigateToThread,
    input.resolveNewDraftProjectRef,
    input.routeDraftRedirect,
    input.routeDraftThread,
    input.routeRowThreadKey,
    input.routeTarget,
    input.routeThreadRef,
    input.scopeGroups,
    input.threads,
    token,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the currently viewed thread or draft per project into external localStorage
  useEffect(() => {
    if (pendingSwitch !== null) return;
    const runtime = getOrCreateRuntime(token);
    if (runtime.inFlight !== null) return;
    recordCurrentRouteIfEligible({
      routeTarget: input.routeTarget,
      routeThreadRef: input.routeThreadRef,
      routeRowThreadKey: input.routeRowThreadKey,
      routeDraftThread: input.routeDraftThread,
      routeDraftRedirect: input.routeDraftRedirect,
      threads: input.threads,
      scopeGroups: input.scopeGroups,
    });
  }, [
    input.routeDraftRedirect,
    input.routeDraftThread,
    input.routeRowThreadKey,
    input.routeTarget,
    input.routeThreadRef,
    input.scopeGroups,
    input.threads,
    pendingSwitch,
    token,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes one-shot explicit project switch intent and triggers router navigation
  useEffect(() => {
    if (pendingSwitch === null) return;
    const runtime = getOrCreateRuntime(token);
    // Always consume pendingSwitch on commit so an archived/overridden scope never leaves it stuck.
    setPendingSwitch(null);
    if (pendingSwitch.seq !== runtime.switchSeq) {
      return;
    }
    if (
      input.projectScopeKeys.length !== 1 ||
      input.projectScopeKeys[0] !== pendingSwitch.scopeKey
    ) {
      return;
    }
    const targetGroup = input.scopedProjectGroups.find(
      (group) => group.projectKey === pendingSwitch.scopeKey,
    );
    if (targetGroup === undefined) {
      runtime.latestCommitted = {
        seq: pendingSwitch.seq,
        action: { kind: "stay", reason: "project-not-found" },
      };
      return;
    }

    const validThreadKeys = new Set<string>();
    for (const thread of input.activeThreads) validThreadKeys.add(threadCandidateKey(thread));
    for (const thread of input.pinnedThreads) validThreadKeys.add(threadCandidateKey(thread));
    for (const thread of input.workingThreads) validThreadKeys.add(threadCandidateKey(thread));

    const currentSnapshot: SnapshotForRecord = {
      routeTarget: input.routeTarget,
      routeThreadRef: input.routeThreadRef,
      routeRowThreadKey: input.routeRowThreadKey,
      routeDraftThread: input.routeDraftThread,
      routeDraftRedirect: input.routeDraftRedirect,
      threads: input.threads,
      scopeGroups: input.scopeGroups,
    };

    const action = resolveProjectSwitchTarget({
      scopeKeys: input.projectScopeKeys,
      scopeGroups: input.scopeGroups,
      currentRoute: resolveCurrentRouteState(currentSnapshot),
      rememberedByProjectKey: getRememberedProjectChat,
      allThreads: input.threads,
      validThreadKeys,
      inboxThreads: input.activeThreads,
      drafts: readAllDraftRecords(input.threads),
      resolveNewDraftProjectRef: (group) =>
        runtime.nav
          ? runtime.nav.resolveNewDraftProjectRef(group)
          : scopeProjectRef(group.environmentId, group.id),
    });

    runtime.latestCommitted = { seq: pendingSwitch.seq, action };

    if (action.kind === "stay") {
      if (pendingSwitch.hadSupersededInFlight && action.reason === "already-in-project") {
        const current = resolveCurrentRouteState(currentSnapshot);
        if (current.kind === "thread") {
          const ref = scopeThreadRef(current.environmentId, current.threadId);
          runtime.latestCommitted = {
            seq: pendingSwitch.seq,
            action: { kind: "thread", threadRef: ref, source: "remembered" },
          };
          void Promise.resolve(runtime.nav?.navigateToThread(ref)).catch(() => {});
        } else if (current.kind === "draft" && current.promotedTo == null) {
          runtime.latestCommitted = {
            seq: pendingSwitch.seq,
            action: { kind: "draft", draftId: current.draftId, source: "remembered-draft" },
          };
          runtime.nav?.navigateToDraft(current.draftId);
        }
      }
      runtime.inFlight = null;
      return;
    }

    const targetProjectRefKeys = buildGroupProjectRefKeys(targetGroup);
    const mySeq = pendingSwitch.seq;

    if (action.kind === "thread") {
      const expectedRouteKey = buildThreadSwitchRouteKey(
        action.threadRef.environmentId,
        action.threadRef.threadId,
      );
      runtime.supersededRouteKeys.delete(expectedRouteKey);
      runtime.inFlight = {
        seq: mySeq,
        targetScopeKey: pendingSwitch.scopeKey,
        targetProjectRefKeys,
        expectedRouteKey,
      };
      void Promise.resolve(runtime.nav?.navigateToThread(action.threadRef))
        .catch(() => {})
        .finally(() => {
          if (runtime.inFlight?.seq === mySeq) {
            runtime.inFlight = null;
          }
        });
      return;
    }

    if (action.kind === "draft") {
      const expectedRouteKey = `draft:${action.draftId}`;
      runtime.supersededRouteKeys.delete(expectedRouteKey);
      runtime.inFlight = {
        seq: mySeq,
        targetScopeKey: pendingSwitch.scopeKey,
        targetProjectRefKeys,
        expectedRouteKey,
      };
      runtime.nav?.navigateToDraft(action.draftId);
      // Draft navigation does not return a promise; release guard on next microtask if blocker cancels it.
      void Promise.resolve().then(() => {
        if (runtime.inFlight?.seq === mySeq) {
          runtime.inFlight = null;
        }
      });
      return;
    }

    runtime.inFlight = {
      seq: mySeq,
      targetScopeKey: pendingSwitch.scopeKey,
      targetProjectRefKeys,
      expectedRouteKey: null,
    };
    const newThreadPromise = runtime.nav?.handleNewThread(action.projectRef);
    if (!newThreadPromise) {
      runtime.inFlight = null;
      return;
    }
    void Promise.resolve(newThreadPromise)
      .then((opened) => {
        if (runtime.switchSeq !== mySeq) {
          if (opened !== null) {
            addSupersededRouteKey(runtime.supersededRouteKeys, `draft:${opened.draftId}`);
          }
          const latest = runtime.latestCommitted;
          if (latest !== null && latest.seq === runtime.switchSeq) {
            if (latest.action.kind === "thread") {
              void Promise.resolve(runtime.nav?.navigateToThread(latest.action.threadRef)).catch(
                () => {},
              );
            } else if (latest.action.kind === "draft") {
              runtime.nav?.navigateToDraft(latest.action.draftId);
            }
          }
          return;
        }
        if (opened !== null) {
          const expectedRouteKey = `draft:${opened.draftId}`;
          runtime.supersededRouteKeys.delete(expectedRouteKey);
          runtime.latestCommitted = {
            seq: mySeq,
            action: { kind: "draft", draftId: opened.draftId, source: "remembered-draft" },
          };
          if (runtime.inFlight?.seq === mySeq) {
            runtime.inFlight = null;
          }
          rememberProjectChat(targetGroup.projectKey, {
            kind: "draft",
            draftId: opened.draftId,
            environmentId: action.projectRef.environmentId,
            projectId: action.projectRef.projectId,
            recordedAt: new Date().toISOString(),
          });
        } else if (runtime.inFlight?.seq === mySeq) {
          runtime.inFlight = null;
        }
      })
      .catch(() => {
        if (runtime.inFlight?.seq === mySeq) {
          runtime.inFlight = null;
        }
      });
  }, [
    input.activeThreads,
    input.pinnedThreads,
    input.projectScopeKeys,
    input.routeDraftRedirect,
    input.routeDraftThread,
    input.routeRowThreadKey,
    input.routeTarget,
    input.routeThreadRef,
    input.scopeGroups,
    input.scopedProjectGroups,
    input.threads,
    input.workingThreads,
    pendingSwitch,
    setPendingSwitch,
    token,
  ]);
}

export { scopedThreadKey, scopeThreadRef };
