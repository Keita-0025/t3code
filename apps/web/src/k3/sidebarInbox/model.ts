import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { canSnooze, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { isLatestRunSettled } from "../../session-logic";

export type K3InboxCategory = "approval" | "decision" | "unread_report" | "viewed";

export type K3InboxStatusKind =
  | "approval"
  | "decision"
  | "unread_report"
  | "viewed"
  | "failed"
  | "limited"
  | "working"
  | "waiting"
  | "connecting"
  | "reconnecting"
  | "offline"
  | "woke";

export interface K3InboxSessionView {
  readonly viewedAtIso: string;
  readonly baseVisitedAtWhenOpened: string | null;
}

export interface K3InboxReadHold {
  readonly threadKey: string;
  readonly completedAt: string;
  readonly viewedAtIso: string;
  readonly baseVisitedAtWhenOpened: string | null;
}

export interface K3InboxItem<TThread extends EnvironmentThreadShell = EnvironmentThreadShell> {
  readonly thread: TThread;
  readonly threadKey: string;
  /** Visual category used for badge/band/counts. A currently-open unread report shows as viewed immediately. */
  readonly category: K3InboxCategory;
  /** Sort category keeps a currently-open unread report in place until the user leaves it. */
  readonly sortCategory: K3InboxCategory;
  readonly statusKind: K3InboxStatusKind;
  readonly listStatus: ThreadListStatus;
  readonly isUnreadReport: boolean;
  readonly isAttentionBand: boolean;
  readonly isDeferredDemotion: boolean;
  readonly canSnoozeRow: boolean;
  readonly effectiveLastVisitedAt: string | null;
  readonly viewedAtMs: number | null;
  readonly waitStartedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly originalIndex: number;
}

export interface K3InboxCounts {
  readonly total: number;
  readonly approval: number;
  readonly decisionOnly: number;
  /** Includes approval + decision (判断待ち件数は承認込み). */
  readonly decision: number;
  /** Unread successful completions only (報告は未読成功のみ). */
  readonly unreadReport: number;
  readonly viewed: number;
}

export interface K3SidebarInboxModel<
  TThread extends EnvironmentThreadShell = EnvironmentThreadShell,
> {
  readonly items: readonly K3InboxItem<TThread>[];
  readonly orderedThreads: readonly TThread[];
  readonly itemByKey: ReadonlyMap<string, K3InboxItem<TThread>>;
  readonly counts: K3InboxCounts;
}

export interface BuildK3SidebarInboxModelInput<
  TThread extends EnvironmentThreadShell = EnvironmentThreadShell,
> {
  readonly activeThreads: readonly TThread[];
  /** All shells (including subagents/side chats) used only to read explicit child wait timestamps. */
  readonly allThreads?: readonly EnvironmentThreadShell[] | undefined;
  readonly localLastVisitedAtByKey: Readonly<Record<string, string | undefined>>;
  readonly sessionViewedAtByKey?: ReadonlyMap<string, K3InboxSessionView> | undefined;
  readonly readHold?: K3InboxReadHold | null | undefined;
  readonly routeRowThreadKey?: string | null | undefined;
  readonly snoozeNow: string;
}

const CATEGORY_RANK: Record<K3InboxCategory, number> = {
  approval: 0,
  decision: 1,
  unread_report: 2,
  viewed: 3,
};

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDateTimeUtcMs(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") return parseIsoMs(value);
  const ms = DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : null;
}

function threadKeyOf(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function isExplicitlyMarkedUnread(
  thread: Pick<EnvironmentThreadShell, "latestRun">,
  resolvedLastVisitedAt: string | undefined,
): boolean {
  const completedAtMs = parseIsoMs(thread.latestRun?.completedAt);
  const visitedAtMs = parseIsoMs(resolvedLastVisitedAt);
  return completedAtMs !== null && visitedAtMs !== null && visitedAtMs === completedAtMs - 1;
}

function isStalePreOpenMarkUnread(
  baseVisitedAt: string | undefined,
  openedAtBaseVisitedAt: string | null | undefined,
): boolean {
  return (
    baseVisitedAt !== undefined &&
    openedAtBaseVisitedAt != null &&
    baseVisitedAt === openedAtBaseVisitedAt
  );
}

function resolveEffectiveLastVisitedAt(input: {
  readonly thread: EnvironmentThreadShell;
  readonly threadKey: string;
  readonly localLastVisitedAt: string | undefined;
  readonly sessionView: K3InboxSessionView | undefined;
}): {
  readonly iso: string | null;
  readonly ms: number | null;
  readonly newlyMarkedUnread: boolean;
} {
  const baseVisited = resolveThreadLastVisitedAt(
    input.thread.lastVisitedAt,
    input.localLastVisitedAt,
  );
  const baseMs = parseIsoMs(baseVisited);
  const markedUnread = isExplicitlyMarkedUnread(input.thread, baseVisited);
  if (
    markedUnread &&
    !isStalePreOpenMarkUnread(baseVisited, input.sessionView?.baseVisitedAtWhenOpened)
  ) {
    return { iso: baseVisited ?? null, ms: baseMs, newlyMarkedUnread: true };
  }
  const sessionMs = parseIsoMs(input.sessionView?.viewedAtIso);
  const completedAtMs = parseIsoMs(input.thread.latestRun?.completedAt);
  // Session view bridges visit-RPC latency (including after opening a marked-unread thread),
  // but never hides a newer completion.
  if (
    sessionMs !== null &&
    (completedAtMs === null || sessionMs >= completedAtMs) &&
    (baseMs === null || sessionMs > baseMs)
  ) {
    return { iso: input.sessionView?.viewedAtIso ?? null, ms: sessionMs, newlyMarkedUnread: false };
  }
  return { iso: baseVisited ?? null, ms: baseMs, newlyMarkedUnread: false };
}

/** Collects earliest explicit wait-start timestamps rolled up from child subagents/side chats. */
function buildChildWaitTimestamps(allThreads: readonly EnvironmentThreadShell[] | undefined): {
  readonly approvalMsByParentKey: ReadonlyMap<string, number>;
  readonly inputMsByParentKey: ReadonlyMap<string, number>;
} {
  const approvalMsByParentKey = new Map<string, number>();
  const inputMsByParentKey = new Map<string, number>();
  if (!allThreads || allThreads.length === 0) {
    return { approvalMsByParentKey, inputMsByParentKey };
  }

  const byKey = new Map<string, EnvironmentThreadShell>();
  for (const thread of allThreads) {
    byKey.set(threadKeyOf(thread), thread);
  }

  const recordEarliest = (map: Map<string, number>, key: string, timestampMs: number) => {
    const existing = map.get(key);
    if (existing === undefined || timestampMs < existing) {
      map.set(key, timestampMs);
    }
  };

  for (const thread of allThreads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null) continue;
    if (thread.lineage.relationshipToParent !== "subagent" && thread.lineage.sideChat !== true) {
      continue;
    }
    const request = thread.source?.pendingRuntimeRequest;
    let approvalMs: number | null = null;
    let inputMs: number | null = null;
    if (request != null && request.kind !== "auth_refresh") {
      const createdAtMs = parseDateTimeUtcMs(request.createdAt);
      if (createdAtMs !== null) {
        if (request.kind === "user_input") inputMs = createdAtMs;
        else approvalMs = createdAtMs;
      }
    }
    const userInputAtMs = parseIsoMs(thread.pendingUserInputAt);
    if (userInputAtMs !== null && (inputMs === null || userInputAtMs < inputMs)) {
      inputMs = userInputAtMs;
    }
    if (approvalMs === null && inputMs === null) continue;

    let cursorParentId: typeof thread.lineage.parentThreadId = parentId;
    const seen = new Set<string>([thread.id]);
    while (cursorParentId !== null && !seen.has(cursorParentId)) {
      seen.add(cursorParentId);
      const parentKey = scopedThreadKey(scopeThreadRef(thread.environmentId, cursorParentId));
      if (approvalMs !== null) recordEarliest(approvalMsByParentKey, parentKey, approvalMs);
      if (inputMs !== null) recordEarliest(inputMsByParentKey, parentKey, inputMs);
      const parent = byKey.get(parentKey);
      cursorParentId =
        parent &&
        (parent.lineage.relationshipToParent === "subagent" || parent.lineage.sideChat === true)
          ? parent.lineage.parentThreadId
          : null;
    }
  }

  return { approvalMsByParentKey, inputMsByParentKey };
}

function resolveApprovalWaitStartedAtMs(
  thread: EnvironmentThreadShell,
  childApprovalMs: number | undefined,
): number | null {
  const request = thread.source?.pendingRuntimeRequest;
  const ownMs =
    request != null && request.kind !== "user_input" && request.kind !== "auth_refresh"
      ? parseDateTimeUtcMs(request.createdAt)
      : null;
  if (ownMs !== null && childApprovalMs !== undefined) {
    return Math.min(ownMs, childApprovalMs);
  }
  return ownMs ?? childApprovalMs ?? null;
}

function resolveInputWaitStartedAtMs(
  thread: EnvironmentThreadShell,
  childInputMs: number | undefined,
): number | null {
  let earliest: number | null = null;
  const consider = (ms: number | null | undefined) => {
    if (ms != null && (earliest === null || ms < earliest)) {
      earliest = ms;
    }
  };
  const request = thread.source?.pendingRuntimeRequest;
  if (request?.kind === "user_input") {
    consider(parseDateTimeUtcMs(request.createdAt));
  }
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (task.needsUserAction === true) {
      consider(parseIsoMs(task.needsUserActionAt));
    }
  }
  consider(parseIsoMs(thread.pendingUserInputAt));
  consider(childInputMs);
  return earliest;
}

function isSuccessfulUnreadReport(
  thread: EnvironmentThreadShell,
  listStatus: ThreadListStatus,
  effectiveLastVisitedAt: string | null,
): boolean {
  if (listStatus !== "ready") return false;
  if (thread.latestRun?.status !== "completed") return false;
  if (thread.runtime?.status === "failed") return false;
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return false;
  return hasUnseenCompletion({
    latestRun: thread.latestRun,
    lastVisitedAt: effectiveLastVisitedAt,
  });
}

function isPlanReadyDecision(
  thread: EnvironmentThreadShell,
  listStatus: ThreadListStatus,
): boolean {
  if (listStatus !== "ready") return false;
  if (thread.hasPendingUserInput) return false;
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return false;
  return (
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan
  );
}

function isReadHoldActive(
  readHold: K3InboxReadHold | null | undefined,
  routeRowThreadKey: string | null | undefined,
  threadKey: string,
  thread: EnvironmentThreadShell,
  listStatus: ThreadListStatus,
  baseLastVisitedAt: string | undefined,
): boolean {
  if (!readHold) return false;
  if (readHold.threadKey !== threadKey) return false;
  if (routeRowThreadKey !== threadKey) return false;
  if (listStatus !== "ready") return false;
  if (thread.latestRun?.status !== "completed") return false;
  if (thread.latestRun.completedAt !== readHold.completedAt) return false;
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return false;
  if (
    isExplicitlyMarkedUnread(thread, baseLastVisitedAt) &&
    !isStalePreOpenMarkUnread(baseLastVisitedAt, readHold.baseVisitedAtWhenOpened)
  ) {
    return false;
  }
  return true;
}

function compareInboxItems<TThread extends EnvironmentThreadShell>(
  left: K3InboxItem<TThread>,
  right: K3InboxItem<TThread>,
): number {
  const rankDiff = CATEGORY_RANK[left.sortCategory] - CATEGORY_RANK[right.sortCategory];
  if (rankDiff !== 0) return rankDiff;

  switch (left.sortCategory) {
    case "approval":
    case "decision": {
      if (left.waitStartedAtMs !== null && right.waitStartedAtMs !== null) {
        if (left.waitStartedAtMs !== right.waitStartedAtMs) {
          return left.waitStartedAtMs - right.waitStartedAtMs;
        }
      } else if (left.waitStartedAtMs !== null) {
        return -1;
      } else if (right.waitStartedAtMs !== null) {
        return 1;
      }
      return left.originalIndex - right.originalIndex;
    }
    case "unread_report": {
      if (left.completedAtMs !== null && right.completedAtMs !== null) {
        if (left.completedAtMs !== right.completedAtMs) {
          return right.completedAtMs - left.completedAtMs;
        }
      } else if (left.completedAtMs !== null) {
        return -1;
      } else if (right.completedAtMs !== null) {
        return 1;
      }
      return left.originalIndex - right.originalIndex;
    }
    case "viewed": {
      if (left.viewedAtMs !== null && right.viewedAtMs !== null) {
        if (left.viewedAtMs !== right.viewedAtMs) {
          return right.viewedAtMs - left.viewedAtMs;
        }
      } else if (left.viewedAtMs !== null) {
        return -1;
      } else if (right.viewedAtMs !== null) {
        return 1;
      }
      return left.originalIndex - right.originalIndex;
    }
  }
}

export function buildK3SidebarInboxModel<TThread extends EnvironmentThreadShell>(
  input: BuildK3SidebarInboxModelInput<TThread>,
): K3SidebarInboxModel<TThread> {
  const { approvalMsByParentKey, inputMsByParentKey } = buildChildWaitTimestamps(input.allThreads);
  const groupedItems: K3InboxItem<TThread>[] = [];
  const ungroupedItems: K3InboxItem<TThread>[] = [];
  const seenKeys = new Set<string>();

  let approvalCount = 0;
  let decisionOnlyCount = 0;
  let unreadReportCount = 0;
  let viewedCount = 0;

  for (let index = 0; index < input.activeThreads.length; index += 1) {
    const thread = input.activeThreads[index]!;
    const threadKey = threadKeyOf(thread);
    // Guarantee one item per conversation even if upstream ever passes a duplicate reference.
    if (seenKeys.has(threadKey)) continue;
    seenKeys.add(threadKey);

    const baseLastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      input.localLastVisitedAtByKey[threadKey],
    );
    const effectiveVisit = resolveEffectiveLastVisitedAt({
      thread,
      threadKey,
      localLastVisitedAt: input.localLastVisitedAtByKey[threadKey],
      sessionView: input.sessionViewedAtByKey?.get(threadKey),
    });

    const listStatus = resolveThreadListRowStatus({
      ...thread,
      lastVisitedAt: effectiveVisit.iso,
    });
    const completedAtMs = parseIsoMs(thread.latestRun?.completedAt);

    let category: K3InboxCategory;
    let sortCategory: K3InboxCategory;
    let statusKind: K3InboxStatusKind;
    let waitStartedAtMs: number | null = null;
    let isDeferredDemotion = false;
    let effectiveLastVisitedAt = effectiveVisit.iso;
    const openedAtMs =
      !effectiveVisit.newlyMarkedUnread &&
      thread.opens?.openedAt != null &&
      Number.isFinite(thread.opens.openedAt)
        ? thread.opens.openedAt
        : null;
    let viewedAtMs =
      effectiveVisit.ms !== null && openedAtMs !== null
        ? Math.max(effectiveVisit.ms, openedAtMs)
        : (effectiveVisit.ms ?? openedAtMs);

    const wokeAtIso = threadWokeAt(thread, { now: input.snoozeNow });
    const wokeAtMs = parseIsoMs(wokeAtIso);
    const isWoke =
      wokeAtMs !== null &&
      (effectiveVisit.ms === null || effectiveVisit.ms < wokeAtMs) &&
      thread.settledOverride !== "settled";
    const wokeOverridesUnread =
      isWoke && (completedAtMs === null || wokeAtMs === null || completedAtMs <= wokeAtMs);

    if (listStatus === "approval") {
      category = "approval";
      sortCategory = "approval";
      statusKind = "approval";
      waitStartedAtMs = resolveApprovalWaitStartedAtMs(
        thread,
        approvalMsByParentKey.get(threadKey),
      );
      approvalCount += 1;
    } else if (listStatus === "input") {
      category = "decision";
      sortCategory = "decision";
      statusKind = "decision";
      waitStartedAtMs = resolveInputWaitStartedAtMs(thread, inputMsByParentKey.get(threadKey));
      decisionOnlyCount += 1;
    } else if (listStatus === "request") {
      category = "decision";
      sortCategory = "decision";
      statusKind = "decision";
      waitStartedAtMs = null;
      decisionOnlyCount += 1;
    } else if (isPlanReadyDecision(thread, listStatus)) {
      category = "decision";
      sortCategory = "decision";
      statusKind = "decision";
      waitStartedAtMs = completedAtMs;
      decisionOnlyCount += 1;
    } else if (
      !wokeOverridesUnread &&
      isReadHoldActive(
        input.readHold,
        input.routeRowThreadKey,
        threadKey,
        thread,
        listStatus,
        baseLastVisitedAt,
      )
    ) {
      // Viewing an unread completion updates badge/count immediately, while holding row position until navigation away.
      category = "viewed";
      sortCategory = "unread_report";
      statusKind = "viewed";
      isDeferredDemotion = true;
      const holdVisitedIso = input.readHold!.viewedAtIso;
      const holdVisitedMs = parseIsoMs(holdVisitedIso);
      if (holdVisitedMs !== null && (viewedAtMs === null || holdVisitedMs > viewedAtMs)) {
        effectiveLastVisitedAt = holdVisitedIso;
        viewedAtMs = holdVisitedMs;
      }
      viewedCount += 1;
    } else if (
      !wokeOverridesUnread &&
      isSuccessfulUnreadReport(thread, listStatus, effectiveVisit.iso)
    ) {
      category = "unread_report";
      sortCategory = "unread_report";
      statusKind = "unread_report";
      unreadReportCount += 1;
    } else {
      category = "viewed";
      sortCategory = "viewed";
      viewedCount += 1;
      if (listStatus === "failed") statusKind = "failed";
      else if (listStatus === "limited") statusKind = "limited";
      else if (listStatus === "connecting") statusKind = "connecting";
      else if (listStatus === "reconnecting") statusKind = "reconnecting";
      else if (listStatus === "offline") statusKind = "offline";
      else if (listStatus === "preparing" || listStatus === "working") statusKind = "working";
      else if (listStatus === "waiting") statusKind = "waiting";
      else if (isWoke) statusKind = "woke";
      else statusKind = "viewed";
    }

    const item: K3InboxItem<TThread> = {
      thread,
      threadKey,
      category,
      sortCategory,
      statusKind,
      listStatus,
      isUnreadReport: category === "unread_report",
      isAttentionBand: category === "approval" || category === "decision",
      isDeferredDemotion,
      canSnoozeRow: canSnooze(thread, { now: input.snoozeNow }),
      effectiveLastVisitedAt,
      viewedAtMs,
      waitStartedAtMs,
      completedAtMs,
      originalIndex: index,
    };

    if (thread.group != null) {
      groupedItems.push(item);
    } else {
      ungroupedItems.push(item);
    }
  }

  ungroupedItems.sort(compareInboxItems);
  // Active lists thread groups before ungrouped threads so upstream drag bounds stay valid.
  const items = groupedItems.length === 0 ? ungroupedItems : [...groupedItems, ...ungroupedItems];
  const itemByKey = new Map<string, K3InboxItem<TThread>>();
  const orderedThreads: TThread[] = [];
  for (const item of items) {
    itemByKey.set(item.threadKey, item);
    orderedThreads.push(item.thread);
  }

  return {
    items,
    orderedThreads,
    itemByKey,
    counts: {
      total: items.length,
      approval: approvalCount,
      decisionOnly: decisionOnlyCount,
      decision: approvalCount + decisionOnlyCount,
      unreadReport: unreadReportCount,
      viewed: viewedCount,
    },
  };
}

export function formatK3InboxViewedLabel(viewedAtMs: number | null, nowMs: number): string {
  if (viewedAtMs === null || !Number.isFinite(viewedAtMs)) {
    return "閲覧済み";
  }
  const diffMs = Math.max(0, nowMs - viewedAtMs);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) {
    return "たった今閲覧";
  }
  if (minutes < 60) {
    return `${minutes}分前に閲覧`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}時間前に閲覧`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}日前に閲覧`;
  }
  const weeks = Math.floor(days / 7);
  return `${weeks}週間前に閲覧`;
}

export function resolveK3InboxStatusText(
  item: Pick<K3InboxItem, "statusKind" | "viewedAtMs">,
  nowMs: number,
): string {
  switch (item.statusKind) {
    case "approval":
      return "承認待ち";
    case "decision":
      return "判断待ち";
    case "unread_report":
      return "完了報告";
    case "failed":
      return "エラー";
    case "limited":
      return "上限到達";
    case "working":
      return "実行中";
    case "waiting":
      return "待機中";
    case "connecting":
      return "接続中";
    case "reconnecting":
      return "再接続中";
    case "offline":
      return "オフライン";
    case "woke":
      return "再通知";
    case "viewed":
      return formatK3InboxViewedLabel(item.viewedAtMs, nowMs);
  }
}

export function isCandidateUnreadCompletion(
  thread: EnvironmentThreadShell,
  localLastVisitedAt: string | undefined,
  sessionView: K3InboxSessionView | undefined,
  snoozeNow: string,
): boolean {
  const effectiveVisit = resolveEffectiveLastVisitedAt({
    thread,
    threadKey: threadKeyOf(thread),
    localLastVisitedAt,
    sessionView,
  });
  const listStatus = resolveThreadListRowStatus({
    ...thread,
    lastVisitedAt: effectiveVisit.iso,
  });
  const wokeAtIso = threadWokeAt(thread, { now: snoozeNow });
  const wokeAtMs = parseIsoMs(wokeAtIso);
  const completedAtMs = parseIsoMs(thread.latestRun?.completedAt);
  const isWoke =
    wokeAtMs !== null &&
    (effectiveVisit.ms === null || effectiveVisit.ms < wokeAtMs) &&
    thread.settledOverride !== "settled";
  if (isWoke && (completedAtMs === null || completedAtMs <= wokeAtMs)) {
    return false;
  }
  return isSuccessfulUnreadReport(thread, listStatus, effectiveVisit.iso);
}

export function isInboxPendingAttention(
  thread: EnvironmentThreadShell,
  localLastVisitedAt: string | undefined,
  sessionView: K3InboxSessionView | undefined,
): boolean {
  const effectiveVisit = resolveEffectiveLastVisitedAt({
    thread,
    threadKey: threadKeyOf(thread),
    localLastVisitedAt,
    sessionView,
  });
  const listStatus = resolveThreadListRowStatus({
    ...thread,
    lastVisitedAt: effectiveVisit.iso,
  });
  return (
    listStatus === "approval" ||
    listStatus === "input" ||
    listStatus === "request" ||
    isPlanReadyDecision(thread, listStatus)
  );
}
