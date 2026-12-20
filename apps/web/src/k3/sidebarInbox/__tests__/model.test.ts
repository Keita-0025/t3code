import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProviderEntry } from "../../../components/sidebar/SidebarThreadRow";
import { resolveK3AccountInitials } from "../K3ProviderAvatar";
import {
  buildK3SidebarInboxModel,
  formatK3InboxViewedLabel,
  resolveK3InboxStatusText,
} from "../model";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("proj-k3");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const NOW = "2026-12-18T12:00:00.000Z";

function makeShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  pendingSubagentRequest: "approval" | "user_input" | null = null,
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  const createdAt = DateTime.makeUnsafe("2026-12-18T09:00:00.000Z");
  const updatedAt = DateTime.makeUnsafe("2026-12-18T11:00:00.000Z");
  return presentThreadShell(
    ENV_ID,
    {
      id: threadId,
      projectId: PROJECT_ID,
      title: `Thread ${id}`,
      providerInstanceId: PROVIDER_ID,
      modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      itemCount: 1,
      visibleItemCount: 1,
      createdAt,
      updatedAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      deletedAt: null,
      ...overrides,
    },
    pendingSubagentRequest,
  );
}

function keyOf(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

describe("K3 sidebar inbox model", () => {
  it("sorts approval (oldest wait) -> decision (oldest wait) -> unread report (newest completion) -> viewed (most recently viewed) and computes unified counts", () => {
    const approvalNewer = makeShell("approval-newer", {
      title: "新しい承認",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-a2"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:10:00.000Z"),
      },
    });
    const approvalOlder = makeShell("approval-older", {
      title: "古い承認",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-a1"),
        kind: "file-change",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:05:00.000Z"),
      },
    });
    const inputNewer = makeShell("input-newer", {
      title: "新しい判断",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-i2"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:20:00.000Z"),
      },
    });
    const inputOlder = makeShell("input-older", {
      title: "古い判断",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-i1"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:01:00.000Z"),
      },
    });
    const reportOlder = makeShell("report-older", {
      title: "古い報告",
      latestRunId: RunId.make("run-r1"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:15:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const reportNewer = makeShell("report-newer", {
      title: "新しい報告",
      latestRunId: RunId.make("run-r2"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const viewedOlder = makeShell("viewed-older", {
      title: "前に閲覧",
      latestRunId: RunId.make("run-v1"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:20:00.000Z"),
    });
    const viewedRecent = makeShell("viewed-recent", {
      title: "最近閲覧",
      latestRunId: RunId.make("run-v2"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:39:00.000Z"),
    });

    const model = buildK3SidebarInboxModel({
      activeThreads: [
        viewedOlder,
        reportOlder,
        inputNewer,
        approvalNewer,
        viewedRecent,
        reportNewer,
        inputOlder,
        approvalOlder,
      ],
      localLastVisitedAtByKey: {},
      snoozeNow: NOW,
    });

    expect(model.items.map((item) => item.thread.id)).toEqual([
      "approval-older",
      "approval-newer",
      "input-older",
      "input-newer",
      "report-newer",
      "report-older",
      "viewed-recent",
      "viewed-older",
    ]);
    expect(model.counts).toEqual({
      total: 8,
      approval: 2,
      decisionOnly: 2,
      decision: 4,
      unreadReport: 2,
      viewed: 2,
    });
  });

  it("never misclassifies failed, usage-limited, interrupted, cancelled, or background-held runs as unread reports", () => {
    const failed = makeShell("failed", {
      latestRunId: RunId.make("run-fail"),
      status: "failed",
      lastError: "boom",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const limited = makeShell("limited", {
      latestRunId: RunId.make("run-lim"),
      status: "failed",
      lastError: "limit",
      lastErrorClass: "usage_limit",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:41:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const interrupted = makeShell("interrupted", {
      latestRunId: RunId.make("run-int"),
      status: "interrupted",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:42:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const backgroundHeld = makeShell("bg-held", {
      latestRunId: RunId.make("run-bg"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:43:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      pendingBackgroundTasks: [
        {
          taskId: "bg-1",
          kind: "subagent",
          description: "running child",
        },
      ],
    });
    const successUnread = makeShell("success-unread", {
      latestRunId: RunId.make("run-ok"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:44:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });

    const model = buildK3SidebarInboxModel({
      activeThreads: [failed, limited, interrupted, backgroundHeld, successUnread],
      localLastVisitedAtByKey: {},
      snoozeNow: NOW,
    });

    expect(model.counts.unreadReport).toBe(1);
    expect(model.counts.decision).toBe(0);
    expect(model.itemByKey.get(keyOf(successUnread))?.statusKind).toBe("unread_report");
    expect(model.itemByKey.get(keyOf(failed))?.statusKind).toBe("failed");
    expect(model.itemByKey.get(keyOf(limited))?.statusKind).toBe("limited");
    expect(model.itemByKey.get(keyOf(interrupted))?.statusKind).toBe("viewed");
    expect(model.itemByKey.get(keyOf(backgroundHeld))?.statusKind).toBe("waiting");
    expect(resolveK3InboxStatusText(model.itemByKey.get(keyOf(failed))!, Date.parse(NOW))).toBe(
      "エラー",
    );
    expect(resolveK3InboxStatusText(model.itemByKey.get(keyOf(limited))!, Date.parse(NOW))).toBe(
      "上限到達",
    );
  });

  it("reads child subagent wait timestamps and falls back to stable existing order when timestamps are missing", () => {
    const parentLate = makeShell("parent-late", {}, "approval");
    const parentEarly = makeShell("parent-early", {}, "approval");
    const childForLate = makeShell("child-late", {
      lineage: {
        rootThreadId: parentLate.id,
        parentThreadId: parentLate.id,
        relationshipToParent: "subagent",
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-child-2"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:20:00.000Z"),
      },
    });
    const childForEarly = makeShell("child-early", {
      lineage: {
        rootThreadId: parentEarly.id,
        parentThreadId: parentEarly.id,
        relationshipToParent: "subagent",
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-child-1"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:05:00.000Z"),
      },
    });
    const noTimestampA = makeShell("no-ts-a", {}, "approval");
    const noTimestampB = makeShell("no-ts-b", {}, "approval");

    const model = buildK3SidebarInboxModel({
      activeThreads: [parentLate, noTimestampA, noTimestampB, parentEarly],
      allThreads: [
        parentLate,
        parentEarly,
        childForLate,
        childForEarly,
        noTimestampA,
        noTimestampB,
      ],
      localLastVisitedAtByKey: {},
      snoozeNow: NOW,
    });

    expect(model.items.map((item) => item.thread.id)).toEqual([
      "parent-early",
      "parent-late",
      "no-ts-a",
      "no-ts-b",
    ]);
  });

  it("updates unread report badge/count immediately on open while holding row position until leaving, and handles mark-unread", () => {
    const reportA = makeShell("report-a", {
      latestRunId: RunId.make("run-a"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const reportB = makeShell("report-b", {
      latestRunId: RunId.make("run-b"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:20:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const viewed = makeShell("viewed-c", {
      latestRunId: RunId.make("run-c"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:25:00.000Z"),
    });
    const keyA = keyOf(reportA);
    const hold = {
      threadKey: keyA,
      completedAt: "2026-12-18T11:30:00.000Z",
      viewedAtIso: "2026-12-18T11:59:00.000Z",
      baseVisitedAtWhenOpened: "2026-12-18T10:00:00.000Z",
    };
    const sessionViewA = {
      viewedAtIso: hold.viewedAtIso,
      baseVisitedAtWhenOpened: hold.baseVisitedAtWhenOpened,
    };

    const whileViewingA = buildK3SidebarInboxModel({
      activeThreads: [viewed, reportB, reportA],
      localLastVisitedAtByKey: {},
      sessionViewedAtByKey: new Map([[keyA, sessionViewA]]),
      readHold: hold,
      routeRowThreadKey: keyA,
      snoozeNow: NOW,
    });

    // Position stays above reportB while open, but visual state and count update immediately.
    expect(whileViewingA.items.map((item) => item.thread.id)).toEqual([
      "report-a",
      "report-b",
      "viewed-c",
    ]);
    expect(whileViewingA.itemByKey.get(keyA)?.category).toBe("viewed");
    expect(whileViewingA.itemByKey.get(keyA)?.isDeferredDemotion).toBe(true);
    expect(whileViewingA.counts.unreadReport).toBe(1);

    // After navigating to another thread, reportA demotes into viewed sorted by most recently viewed.
    const afterLeavingA = buildK3SidebarInboxModel({
      activeThreads: [viewed, reportB, reportA],
      localLastVisitedAtByKey: {},
      sessionViewedAtByKey: new Map([[keyA, sessionViewA]]),
      readHold: null,
      routeRowThreadKey: keyOf(viewed),
      snoozeNow: NOW,
    });
    expect(afterLeavingA.items.map((item) => item.thread.id)).toEqual([
      "report-b",
      "report-a",
      "viewed-c",
    ]);
    expect(afterLeavingA.counts.unreadReport).toBe(1);

    // Mark unread rewinds lastVisitedAt to completedAt - 1ms and restores unread report immediately.
    const markedUnreadAt = "2026-12-18T11:29:59.999Z";
    const markedUnreadA = makeShell("report-a", {
      latestRunId: RunId.make("run-a"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe(markedUnreadAt),
    });
    const afterMarkUnread = buildK3SidebarInboxModel({
      activeThreads: [viewed, reportB, markedUnreadA],
      localLastVisitedAtByKey: {},
      sessionViewedAtByKey: new Map([[keyA, sessionViewA]]),
      readHold: hold,
      routeRowThreadKey: keyA,
      snoozeNow: NOW,
    });
    expect(afterMarkUnread.itemByKey.get(keyA)?.category).toBe("unread_report");
    expect(afterMarkUnread.counts.unreadReport).toBe(2);

    // Re-opening a thread that was already marked unread (completedAt - 1ms) clears dot/count immediately
    // and holds position even before the server visit RPC updates lastVisitedAt.
    const reopenedHold = {
      threadKey: keyA,
      completedAt: "2026-12-18T11:30:00.000Z",
      viewedAtIso: "2026-12-18T11:59:30.000Z",
      baseVisitedAtWhenOpened: markedUnreadAt,
    };
    const reopenedMarkedUnread = buildK3SidebarInboxModel({
      activeThreads: [viewed, reportB, markedUnreadA],
      localLastVisitedAtByKey: {},
      sessionViewedAtByKey: new Map([
        [
          keyA,
          {
            viewedAtIso: reopenedHold.viewedAtIso,
            baseVisitedAtWhenOpened: markedUnreadAt,
          },
        ],
      ]),
      readHold: reopenedHold,
      routeRowThreadKey: keyA,
      snoozeNow: NOW,
    });
    expect(reopenedMarkedUnread.items.map((item) => item.thread.id)).toEqual([
      "report-a",
      "report-b",
      "viewed-c",
    ]);
    expect(reopenedMarkedUnread.itemByKey.get(keyA)?.category).toBe("viewed");
    expect(reopenedMarkedUnread.itemByKey.get(keyA)?.isDeferredDemotion).toBe(true);
    expect(reopenedMarkedUnread.counts.unreadReport).toBe(1);
  });

  it("reuses local visit timestamps when server lastVisitedAt is undefined and respects server override otherwise", () => {
    const legacyShell = makeShell("legacy", {
      latestRunId: RunId.make("run-legacy"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:00:00.000Z"),
      lastVisitedAt: undefined,
    });
    const key = keyOf(legacyShell);

    const unread = buildK3SidebarInboxModel({
      activeThreads: [legacyShell],
      localLastVisitedAtByKey: { [key]: "2026-12-18T10:30:00.000Z" },
      snoozeNow: NOW,
    });
    expect(unread.itemByKey.get(key)?.category).toBe("unread_report");

    const viewed = buildK3SidebarInboxModel({
      activeThreads: [legacyShell],
      localLastVisitedAtByKey: { [key]: "2026-12-18T11:39:00.000Z" },
      snoozeNow: NOW,
    });
    expect(viewed.itemByKey.get(key)?.category).toBe("viewed");
    expect(formatK3InboxViewedLabel(viewed.itemByKey.get(key)!.viewedAtMs, Date.parse(NOW))).toBe(
      "21分前に閲覧",
    );
  });

  it("keeps 1 conversation = 1 item and builds a 1000-thread model cleanly", () => {
    const baseMs = Date.parse("2026-12-18T00:00:00.000Z");
    const threads = Array.from({ length: 1000 }, (_, i) => {
      const ts = DateTime.makeUnsafe(new Date(baseMs + i * 1000).toISOString());
      if (i % 10 === 0) {
        return makeShell(`t-${i}`, {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(`req-a-${i}`),
            kind: "command",
            createdAt: ts,
          },
        });
      }
      if (i % 10 === 1) {
        return makeShell(`t-${i}`, {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(`req-i-${i}`),
            kind: "user_input",
            createdAt: ts,
          },
        });
      }
      if (i % 10 === 2) {
        return makeShell(`t-${i}`, {
          latestRunId: RunId.make(`run-${i}`),
          status: "completed",
          latestRunCompletedAt: ts,
          lastVisitedAt: DateTime.makeUnsafe("2026-12-17T23:00:00.000Z"),
        });
      }
      return makeShell(`t-${i}`, {
        latestRunId: RunId.make(`run-${i}`),
        status: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe("2026-12-17T23:00:00.000Z"),
        lastVisitedAt: ts,
      });
    });

    const model = buildK3SidebarInboxModel({
      activeThreads: [...threads, threads[0]!],
      localLastVisitedAtByKey: {},
      snoozeNow: NOW,
    });

    expect(model.counts).toEqual({
      total: 1000,
      approval: 100,
      decisionOnly: 100,
      decision: 200,
      unreadReport: 100,
      viewed: 700,
    });
    expect(model.items[0]?.thread.id).toBe("t-0");
    expect(model.items[99]?.thread.id).toBe("t-990");
    expect(model.items[100]?.thread.id).toBe("t-1");
    expect(model.items[200]?.thread.id).toBe("t-992");
    expect(model.items[300]?.thread.id).toBe("t-999");
  });

  it("re-classifies re-runs as unread reports, promotes new requests immediately, and keeps approval/decision active when visited", () => {
    const previouslyViewed = makeShell("rerun-thread", {
      latestRunId: RunId.make("run-2"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:50:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:10:00.000Z"),
    });
    const rerunKey = keyOf(previouslyViewed);

    // Earlier session visit timestamp must never hide a newer run completion.
    const afterRerun = buildK3SidebarInboxModel({
      activeThreads: [previouslyViewed],
      localLastVisitedAtByKey: { [rerunKey]: "2026-12-18T11:20:00.000Z" },
      sessionViewedAtByKey: new Map([
        [
          rerunKey,
          {
            viewedAtIso: "2026-12-18T11:30:00.000Z",
            baseVisitedAtWhenOpened: "2026-12-18T11:10:00.000Z",
          },
        ],
      ]),
      snoozeNow: NOW,
    });
    expect(afterRerun.itemByKey.get(rerunKey)?.category).toBe("unread_report");
    expect(afterRerun.counts.unreadReport).toBe(1);

    // Opening / visiting an approval or decision thread does NOT clear its pending category.
    const visitedApproval = makeShell("visited-approval", {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-open-a"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:05:00.000Z"),
      },
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:59:00.000Z"),
    });
    const visitedPlanDecision = makeShell("visited-plan", {
      interactionMode: "plan",
      latestRunId: RunId.make("run-plan"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:15:00.000Z"),
      hasActionableProposedPlan: true,
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:59:00.000Z"),
    });
    // A thread with an active readHold that receives a new user_input request promotes immediately.
    const heldPromotedToInput = makeShell("held-to-input", {
      latestRunId: RunId.make("run-hold"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-new-input"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-12-18T11:40:00.000Z"),
      },
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:31:00.000Z"),
    });
    const heldKey = keyOf(heldPromotedToInput);

    const promoted = buildK3SidebarInboxModel({
      activeThreads: [heldPromotedToInput, visitedPlanDecision, visitedApproval],
      localLastVisitedAtByKey: {
        [keyOf(visitedApproval)]: "2026-12-18T11:59:30.000Z",
        [keyOf(visitedPlanDecision)]: "2026-12-18T11:59:30.000Z",
      },
      readHold: {
        threadKey: heldKey,
        completedAt: "2026-12-18T11:30:00.000Z",
        viewedAtIso: "2026-12-18T11:31:00.000Z",
        baseVisitedAtWhenOpened: "2026-12-18T10:00:00.000Z",
      },
      routeRowThreadKey: heldKey,
      snoozeNow: NOW,
    });

    expect(promoted.items.map((item) => item.thread.id)).toEqual([
      "visited-approval",
      "visited-plan",
      "held-to-input",
    ]);
    expect(promoted.counts).toEqual({
      total: 3,
      approval: 1,
      decisionOnly: 2,
      decision: 3,
      unreadReport: 0,
      viewed: 0,
    });
    expect(promoted.itemByKey.get(heldKey)?.category).toBe("decision");
    expect(promoted.itemByKey.get(heldKey)?.isDeferredDemotion).toBe(false);
  });

  it("prioritizes Woke over pre-wake unread completion while surfacing newer post-wake completions as unread reports", () => {
    const preWakeUnread = makeShell("woke-pre", {
      latestRunId: RunId.make("run-pre"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T10:30:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      snoozedAt: DateTime.makeUnsafe("2026-12-18T10:40:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
    });
    const postWakeUnread = makeShell("woke-post", {
      latestRunId: RunId.make("run-post"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:45:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
      snoozedAt: DateTime.makeUnsafe("2026-12-18T10:40:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
    });

    const model = buildK3SidebarInboxModel({
      activeThreads: [preWakeUnread, postWakeUnread],
      localLastVisitedAtByKey: {},
      snoozeNow: NOW,
    });

    const preItem = model.itemByKey.get(keyOf(preWakeUnread))!;
    const postItem = model.itemByKey.get(keyOf(postWakeUnread))!;
    expect(preItem.category).toBe("viewed");
    expect(preItem.statusKind).toBe("woke");
    expect(resolveK3InboxStatusText(preItem, Date.parse(NOW))).toBe("再通知");
    expect(postItem.category).toBe("unread_report");
    expect(postItem.statusKind).toBe("unread_report");
    expect(model.counts.unreadReport).toBe(1);
    expect(model.counts.viewed).toBe(1);
    expect(preItem.canSnoozeRow).toBe(true);
    expect(postItem.canSnoozeRow).toBe(true);
  });

  it("resolves account initials only from real provider metadata and never spoofs when unknown", () => {
    const makeEntry = (
      id: string,
      driver: "codex" | "claudeAgent" | "antigravity",
      displayName: string,
      accentColor?: string,
    ): SidebarProviderEntry => ({
      instanceId: ProviderInstanceId.make(id),
      driverKind: ProviderDriverKind.make(driver),
      enabled: true,
      displayName,
      accentColor,
      acpRegistryAgentId: undefined,
      acpRegistryIconUrl: undefined,
      models: [],
    });

    const singleDefault = makeEntry("codex", "codex", "Codex");
    const customNamed = makeEntry("claude-work", "claudeAgent", "Addness Claude");
    const numberedAccount = makeEntry("codex-k1", "codex", "Keita 1");
    const accentedDefault = makeEntry("antigravity", "antigravity", "Antigravity", "#60a5fa");

    const singleMap = new Map<string, SidebarProviderEntry>([["codex", singleDefault]]);
    const multiMap = new Map<string, SidebarProviderEntry>([
      ["codex", singleDefault],
      ["codex-k1", numberedAccount],
      ["claude-work", customNamed],
      ["antigravity", accentedDefault],
    ]);

    expect(resolveK3AccountInitials(null, multiMap)).toBeNull();
    expect(resolveK3AccountInitials(singleDefault, singleMap)).toBeNull();
    expect(resolveK3AccountInitials(singleDefault, multiMap)).toBe("CO");
    expect(resolveK3AccountInitials(customNamed, multiMap)).toBe("AC");
    expect(resolveK3AccountInitials(numberedAccount, multiMap)).toBe("K1");
    expect(resolveK3AccountInitials(accentedDefault, multiMap)).toBe("AN");
  });
});
