import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useUiStateStore } from "../../uiStateStore";
import { K3_SIDEBAR_INBOX_EXPANDED_KEY, useK3SidebarInboxEnabled } from "./config";
import {
  buildK3SidebarInboxModel,
  isCandidateUnreadCompletion,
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
    true,
    Schema.Boolean,
  );
  const localLastVisitedAtByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [readHold, setReadHold] = useState<K3InboxReadHold | null>(null);
  const [sessionViewedAtByKey, setSessionViewedAtByKey] =
    useState<ReadonlyMap<string, K3InboxSessionView>>(EMPTY_SESSION_VIEWS);
  const [lastObservedRouteKey, setLastObservedRouteKey] = useState<string | null>(
    input.routeRowThreadKey,
  );

  // When navigating to an unread completion, immediately show it as viewed and decrement the report count
  // while keeping its row position fixed until the user moves to another conversation.
  if (enabled && input.routeRowThreadKey !== lastObservedRouteKey) {
    setLastObservedRouteKey(input.routeRowThreadKey);
    const nextRouteKey = input.routeRowThreadKey;
    const nextThread =
      nextRouteKey === null
        ? undefined
        : input.activeThreads.find((candidate) => threadKeyOf(candidate) === nextRouteKey);

    if (
      nextThread !== undefined &&
      nextRouteKey !== null &&
      nextThread.latestRun?.completedAt != null &&
      isCandidateUnreadCompletion(
        nextThread,
        localLastVisitedAtByKey[nextRouteKey],
        sessionViewedAtByKey.get(nextRouteKey),
      )
    ) {
      // oxlint-disable-next-line react/purity -- Captures the exact visit timestamp when switching onto an unread completion.
      const viewedAtIso = new Date().toISOString();
      const baseVisitedAtWhenOpened =
        resolveThreadLastVisitedAt(
          nextThread.lastVisitedAt,
          localLastVisitedAtByKey[nextRouteKey],
        ) ?? null;
      setReadHold({
        threadKey: nextRouteKey,
        completedAt: nextThread.latestRun.completedAt,
        viewedAtIso,
        baseVisitedAtWhenOpened,
      });
      setSessionViewedAtByKey((current) => {
        const next = new Map(current);
        next.set(nextRouteKey, { viewedAtIso, baseVisitedAtWhenOpened });
        return next;
      });
    } else if (readHold !== null) {
      setReadHold(null);
    }
  } else if (
    readHold !== null &&
    (!enabled ||
      readHold.threadKey !== input.routeRowThreadKey ||
      !input.activeThreads.some((candidate) => threadKeyOf(candidate) === readHold.threadKey))
  ) {
    setReadHold(null);
  }

  const activeReadHold =
    enabled && readHold !== null && readHold.threadKey === input.routeRowThreadKey
      ? readHold
      : null;

  const model = enabled
    ? buildK3SidebarInboxModel({
        activeThreads: input.activeThreads,
        allThreads: input.allThreads,
        localLastVisitedAtByKey,
        sessionViewedAtByKey,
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
