import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useUiStateStore } from "../../uiStateStore";
import { K3_SIDEBAR_INBOX_EXPANDED_KEY, useK3SidebarInboxEnabled } from "./config";
import {
  buildK3SidebarInboxModel,
  isCandidateUnreadCompletion,
  isInboxPendingAttention,
  type K3InboxReadHold,
  type K3InboxSessionView,
  type K3SidebarInboxModel,
} from "./model";

export interface UseK3SidebarInboxInput<TThread extends EnvironmentThreadShell> {
  /** True only for the unified Active list (false in boring folder mode). */
  readonly active: boolean;
  readonly activeThreads: readonly TThread[];
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly routeRowThreadKey: string | null;
  readonly snoozeNow: string;
}

export interface UseK3SidebarInboxResult<TThread extends EnvironmentThreadShell> {
  readonly enabled: boolean;
  readonly expanded: boolean;
  readonly toggleExpanded: () => void;
  readonly model: K3SidebarInboxModel<TThread> | null;
  readonly visibleActiveThreads: readonly TThread[];
  readonly notifyMarkThreadUnread: (threadKey: string) => void;
}

const EMPTY_SESSION_VIEWS: ReadonlyMap<string, K3InboxSessionView> = new Map();
// Brief dwell before promoting a revisited already-viewed thread so rapid keyboard
// Next/Previous traversal never reshuffles the list mid-step or traps between two rows.
const K3_INBOX_REVISIT_DWELL_MS = 1500;

function threadKeyOf(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function useK3SidebarInbox<TThread extends EnvironmentThreadShell>(
  input: UseK3SidebarInboxInput<TThread>,
): UseK3SidebarInboxResult<TThread> {
  const featureEnabled = useK3SidebarInboxEnabled();
  const enabled = featureEnabled && input.active;
  const [expanded, setExpanded] = useLocalStorage(
    K3_SIDEBAR_INBOX_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const localLastVisitedAtByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [readHold, setReadHold] = useState<K3InboxReadHold | null>(null);
  const [sessionViewedAtByKey, setSessionViewedAtByKey] =
    useState<ReadonlyMap<string, K3InboxSessionView>>(EMPTY_SESSION_VIEWS);
  // Start unobserved so direct deep-links and late-arriving shells still trigger readHold & session view.
  const [observedRouteKey, setObservedRouteKey] = useState<string | null>(null);

  // Release stale pre-open mark-unread suppression once local or server visit sync has advanced baseVisitedAt,
  // so a subsequent mark-unread from the chat header or another device is never misclassified as stale.
  let syncedSessionViews = sessionViewedAtByKey;
  let syncedReadHold = readHold;
  if (enabled && (sessionViewedAtByKey.size > 0 || readHold !== null)) {
    let viewsMutated: Map<string, K3InboxSessionView> | null = null;
    for (const [key, entry] of sessionViewedAtByKey) {
      if (entry.baseVisitedAtWhenOpened === null) continue;
      const candidate = input.allThreads.find((t) => threadKeyOf(t) === key);
      if (!candidate) continue;
      const currentBase =
        resolveThreadLastVisitedAt(candidate.lastVisitedAt, localLastVisitedAtByKey[key]) ?? null;
      if (currentBase !== entry.baseVisitedAtWhenOpened) {
        if (viewsMutated === null) viewsMutated = new Map(sessionViewedAtByKey);
        viewsMutated.set(key, { viewedAtIso: entry.viewedAtIso, baseVisitedAtWhenOpened: null });
      }
    }
    if (viewsMutated !== null) {
      syncedSessionViews = viewsMutated;
      setSessionViewedAtByKey(viewsMutated);
    }
    if (readHold !== null && readHold.baseVisitedAtWhenOpened !== null) {
      const heldThread = input.allThreads.find((t) => threadKeyOf(t) === readHold.threadKey);
      if (heldThread) {
        const currentBase =
          resolveThreadLastVisitedAt(
            heldThread.lastVisitedAt,
            localLastVisitedAtByKey[readHold.threadKey],
          ) ?? null;
        if (currentBase !== readHold.baseVisitedAtWhenOpened) {
          syncedReadHold = { ...readHold, baseVisitedAtWhenOpened: null };
          setReadHold(syncedReadHold);
        }
      }
    }
  }

  // Track active route transitions (including direct deep-links and late-arriving shells):
  // - Opening an unread completion clears dot/count immediately while holding row position until leaving.
  // - Revisiting an already-viewed Active thread updates session viewed timestamp & ordering (quiet shells drop `opens`).
  if (enabled && input.routeRowThreadKey !== observedRouteKey) {
    const nextRouteKey = input.routeRowThreadKey;
    if (nextRouteKey === null) {
      setObservedRouteKey(null);
      if (syncedReadHold !== null) {
        syncedReadHold = null;
        setReadHold(null);
      }
    } else {
      const nextThread = input.activeThreads.find(
        (candidate) => threadKeyOf(candidate) === nextRouteKey,
      );
      if (nextThread !== undefined) {
        setObservedRouteKey(nextRouteKey);
        const existingSessionView = syncedSessionViews.get(nextRouteKey);
        const baseVisitedAtWhenOpened =
          resolveThreadLastVisitedAt(
            nextThread.lastVisitedAt,
            localLastVisitedAtByKey[nextRouteKey],
          ) ?? null;
        // oxlint-disable-next-line react/purity -- Captures the exact visit timestamp when opening an Active thread.
        const viewedAtIso = new Date().toISOString();

        if (
          nextThread.latestRun?.completedAt != null &&
          isCandidateUnreadCompletion(
            nextThread,
            localLastVisitedAtByKey[nextRouteKey],
            existingSessionView,
            input.snoozeNow,
          )
        ) {
          const nextHold: K3InboxReadHold = {
            threadKey: nextRouteKey,
            completedAt: nextThread.latestRun.completedAt,
            viewedAtIso,
            baseVisitedAtWhenOpened,
          };
          syncedReadHold = nextHold;
          setReadHold(nextHold);
          const nextViews = new Map(syncedSessionViews);
          nextViews.set(nextRouteKey, { viewedAtIso, baseVisitedAtWhenOpened });
          syncedSessionViews = nextViews;
          setSessionViewedAtByKey(nextViews);
        } else if (syncedReadHold !== null) {
          syncedReadHold = null;
          setReadHold(null);
        }
      } else if (input.allThreads.some((candidate) => threadKeyOf(candidate) === nextRouteKey)) {
        // Loaded thread is outside Active (e.g., Working / Pinned / Settled): observe and release any readHold.
        setObservedRouteKey(nextRouteKey);
        if (syncedReadHold !== null) {
          syncedReadHold = null;
          setReadHold(null);
        }
      }
      // If the thread is not yet present in allThreads (late-arriving shell on reload/deep-link),
      // keep observedRouteKey pending so arrival triggers readHold & session view cleanly.
    }
  } else if (
    syncedReadHold !== null &&
    (!enabled ||
      syncedReadHold.threadKey !== input.routeRowThreadKey ||
      !input.activeThreads.some(
        (candidate) => threadKeyOf(candidate) === syncedReadHold!.threadKey,
      ))
  ) {
    syncedReadHold = null;
    setReadHold(null);
  }

  // Compensate for quiet shells dropping `opens` updates: once the user dwells on an
  // already-viewed Active thread, refresh its session viewed timestamp and recency order.
  const routeKey = input.routeRowThreadKey;
  const routeActiveThread =
    enabled && routeKey !== null
      ? (input.activeThreads.find((candidate) => threadKeyOf(candidate) === routeKey) ?? null)
      : null;
  const shouldScheduleRevisit =
    routeActiveThread !== null &&
    routeKey !== null &&
    syncedReadHold?.threadKey !== routeKey &&
    !isInboxPendingAttention(
      routeActiveThread,
      localLastVisitedAtByKey[routeKey],
      syncedSessionViews.get(routeKey),
    ) &&
    !isCandidateUnreadCompletion(
      routeActiveThread,
      localLastVisitedAtByKey[routeKey],
      syncedSessionViews.get(routeKey),
      input.snoozeNow,
    );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a dwell timer to refresh session viewed recency when revisiting an already-viewed thread
  useEffect(() => {
    if (!shouldScheduleRevisit || routeKey === null) return;
    const timer = window.setTimeout(() => {
      const viewedAtIso = new Date().toISOString();
      setSessionViewedAtByKey((current) => {
        const next = new Map(current);
        next.set(routeKey, {
          viewedAtIso,
          baseVisitedAtWhenOpened: current.get(routeKey)?.baseVisitedAtWhenOpened ?? null,
        });
        return next;
      });
    }, K3_INBOX_REVISIT_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [shouldScheduleRevisit, routeKey]);

  const activeReadHold =
    enabled && syncedReadHold !== null && syncedReadHold.threadKey === input.routeRowThreadKey
      ? syncedReadHold
      : null;

  const model = enabled
    ? buildK3SidebarInboxModel({
        activeThreads: input.activeThreads,
        allThreads: input.allThreads,
        localLastVisitedAtByKey,
        sessionViewedAtByKey: syncedSessionViews,
        readHold: activeReadHold,
        routeRowThreadKey: activeReadHold === null ? null : input.routeRowThreadKey,
        snoozeNow: input.snoozeNow,
      })
    : null;

  const visibleActiveThreads =
    model === null ? input.activeThreads : expanded ? model.orderedThreads : [];

  const notifyMarkThreadUnread = (threadKey: string) => {
    setReadHold((current) => (current?.threadKey === threadKey ? null : current));
    setSessionViewedAtByKey((current) => {
      if (!current.has(threadKey)) return current;
      const next = new Map(current);
      next.delete(threadKey);
      return next;
    });
  };

  return {
    enabled,
    expanded,
    toggleExpanded: () => setExpanded((value) => !value),
    model,
    visibleActiveThreads,
    notifyMarkThreadUnread,
  };
}
