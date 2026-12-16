import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { MessagesTimelineRow } from "../../../components/chat/MessagesTimeline.logic";
import type { TimelineEntry, WorkLogEntry } from "../../../session-logic";
import {
  adaptLiveWorkRow,
  adaptTurnFoldRow,
  indexSpotlightItemsByRunKey,
  resolveSkillOpenPath,
} from "../adapter";

const NOW = "2026-12-15T23:00:00.000Z";
const NOW_DT = DateTime.makeUnsafe(NOW);

function makeUserMessage(
  id: string,
  options?: {
    runId?: RunId | null;
    inputIntent?: "turn_start" | "steer" | "promoted_queued_to_steer";
  },
): TimelineEntry {
  return {
    id,
    kind: "message",
    createdAt: NOW,
    message: {
      id: MessageId.make(id),
      role: "user",
      text: "hello",
      createdAt: NOW,
      updatedAt: NOW,
      streaming: false,
      runId: options?.runId ?? null,
      ...(options?.inputIntent ? { inputIntent: options.inputIntent } : {}),
    },
  };
}

function makeWorkEntry(id: string, entry: Partial<WorkLogEntry>): TimelineEntry {
  return {
    id,
    kind: "work",
    createdAt: NOW,
    entry: {
      id,
      createdAt: NOW,
      label: "Work",
      tone: "tool",
      ...entry,
    },
  };
}

describe("indexSpotlightItemsByRunKey", () => {
  it("indexes normal runs, runless turns, and post-steer segments to match TurnFoldTimelineRow runId", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");

    const entries: TimelineEntry[] = [
      // Normal turn (run-1)
      makeUserMessage("u-1", { runId: run1 }),
      makeWorkEntry("w-reason", {
        runId: run1,
        itemType: "reasoning",
        tone: "thinking",
        detail: "thinking",
      }),
      makeWorkEntry("w-aws", {
        runId: run1,
        itemType: "command_execution",
        command: "aws s3 ls",
      }),
      // Steer splits run-1 into run-1:steer:steer-1
      makeUserMessage("steer-1", { runId: run1, inputIntent: "steer" }),
      makeWorkEntry("w-sql", {
        runId: run1,
        itemType: "command_execution",
        command: "psql -c 'SELECT 1'",
      }),
      // Runless turn (imported V1)
      makeUserMessage("u-runless", { runId: null }),
      makeWorkEntry("w-runless-cmd", {
        runId: null,
        itemType: "command_execution",
        command: "git status",
      }),
      // Normal turn (run-2) with SKILL.md read and normal file read
      makeUserMessage("u-2", { runId: run2 }),
      makeWorkEntry("w-read-normal", {
        runId: run2,
        itemType: "dynamic_tool",
        requestKind: "file-read",
        changedFiles: ["/repo/src/main.ts"],
      }),
      makeWorkEntry("w-read-skill", {
        runId: run2,
        itemType: "dynamic_tool",
        requestKind: "file-read",
        changedFiles: ["/repo/.agents/skills/my-skill/SKILL.md"],
      }),
    ];

    const indexed = indexSpotlightItemsByRunKey(entries);

    expect(indexed.get("run-1")?.map((item) => [item.id, item.badge])).toEqual([["w-aws", "AWS"]]);
    expect(indexed.get("run-1:steer:steer-1")?.map((item) => [item.id, item.badge])).toEqual([
      ["w-sql", "QUERY"],
    ]);
    expect(indexed.get("runless:u-runless")?.map((item) => [item.id, item.badge])).toEqual([
      ["w-runless-cmd", "CMD"],
    ]);
    expect(indexed.get("run-2")?.map((item) => [item.id, item.badge, item.skillName])).toEqual([
      ["w-read-skill", "SKILL", "my-skill"],
    ]);
  });

  it("handles steer even when preceding segment only had reasoning/non-spotlight work", () => {
    const run1 = RunId.make("run-steer-after-thought");
    const entries: TimelineEntry[] = [
      makeUserMessage("u-1", { runId: run1 }),
      makeWorkEntry("w-thought", {
        runId: run1,
        itemType: "reasoning",
        tone: "thinking",
        detail: "inspecting",
      }),
      makeUserMessage("steer-2", { runId: run1, inputIntent: "promoted_queued_to_steer" }),
      makeWorkEntry("w-cmd", {
        runId: run1,
        itemType: "command_execution",
        command: "pnpm test",
      }),
    ];

    const indexed = indexSpotlightItemsByRunKey(entries);
    expect(indexed.get("run-steer-after-thought")).toBeUndefined();
    expect(indexed.get("run-steer-after-thought:steer:steer-2")?.map((i) => i.id)).toEqual([
      "w-cmd",
    ]);
  });
});

describe("adaptLiveWorkRow and adaptTurnFoldRow", () => {
  it("returns null from adaptLiveWorkRow when projectedItem is an approval_request", () => {
    const approvalProjectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      sourceThreadId: ThreadId.make("t1"),
      sourceItemId: TurnItemId.make("item-1"),
      visibility: "local",
      item: {
        id: TurnItemId.make("item-1"),
        threadId: ThreadId.make("t1"),
        runId: RunId.make("r1"),
        nodeId: NodeId.make("n1"),
        parentItemId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        title: null,
        ordinal: 1,
        status: "running",
        startedAt: NOW_DT,
        updatedAt: NOW_DT,
        completedAt: null,
        type: "approval_request",
        requestId: "req-1" as never,
        requestKind: "command",
        prompt: "Run rm -rf?",
      },
    };

    const row: Extract<MessagesTimelineRow, { kind: "work-live" }> = {
      kind: "work-live",
      id: "live-1",
      createdAt: NOW,
      groupId: "g-1",
      expanded: false,
      active: true,
      groupedEntries: [],
      entry: {
        id: "e-approval",
        createdAt: NOW,
        label: "Approval",
        tone: "tool",
        command: "rm -rf /tmp/x",
        projectedItem: approvalProjectedItem,
      },
    };

    expect(adaptLiveWorkRow(row)).toBeNull();
  });

  it("extracts deferredWorkItemIds and runKey from turn-fold row", () => {
    const row: Extract<MessagesTimelineRow, { kind: "turn-fold" }> = {
      kind: "turn-fold",
      id: "turn-fold:run-9",
      createdAt: NOW,
      runId: RunId.make("run-9"),
      label: "Worked for 12s",
      expanded: false,
      deferredWorkItemIds: ["anchor-1", "anchor-2"],
    };

    expect(adaptTurnFoldRow(row)).toEqual({
      id: "turn-fold:run-9",
      runKey: "run-9",
      deferredWorkItemIds: ["anchor-1", "anchor-2"],
      hasDeferredWork: true,
    });
  });
});

describe("resolveSkillOpenPath", () => {
  const skills = [
    {
      name: "poteto-mode",
      path: "/home/user/.agents/skills/poteto-mode/SKILL.md",
      displayName: "Poteto Mode",
    },
    {
      name: "keta-pr-evidence",
      path: "/home/user/.agents/skills/keta-pr-evidence/SKILL.md",
    },
  ];

  it("prefers direct skillPath when present", () => {
    expect(
      resolveSkillOpenPath(
        { skillName: "poteto-mode", skillPath: "/custom/path/SKILL.md" },
        skills,
      ),
    ).toBe("/custom/path/SKILL.md");
  });

  it("resolves skill by exact, case-insensitive, or namespaced name", () => {
    expect(resolveSkillOpenPath({ skillName: "poteto-mode" }, skills)).toBe(
      "/home/user/.agents/skills/poteto-mode/SKILL.md",
    );
    expect(resolveSkillOpenPath({ skillName: "KETA-PR-EVIDENCE" }, skills)).toBe(
      "/home/user/.agents/skills/keta-pr-evidence/SKILL.md",
    );
    expect(resolveSkillOpenPath({ skillName: "pstack:poteto-mode" }, skills)).toBe(
      "/home/user/.agents/skills/poteto-mode/SKILL.md",
    );
    expect(resolveSkillOpenPath({ skillName: "unknown-skill" }, skills)).toBeNull();
  });
});

describe("indexSpotlightItemsByRunKey upstream alignment", () => {
  it("merges subagent wake turn work entries into the originating turn", () => {
    const parentRunId = RunId.make("run-parent");
    const wakeRunId = RunId.make("run-wake");
    const childThreadId = ThreadId.make("child-thread-1");

    const subagentEvent: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: TurnItemId.make("subagent-item-1"),
      item: {
        id: TurnItemId.make("subagent-item-1"),
        threadId: ThreadId.make("thread-1"),
        runId: parentRunId,
        nodeId: NodeId.make("node-1"),
        parentItemId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        title: "Subagent",
        ordinal: 1,
        status: "completed",
        startedAt: NOW_DT,
        updatedAt: NOW_DT,
        completedAt: NOW_DT,
        type: "subagent",
        subagentId: NodeId.make("sub-1"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId,
        prompt: "inspect",
        result: "done",
      },
    };

    const wakeNotification: OrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: TurnItemId.make("notif-1"),
      item: {
        id: TurnItemId.make("notif-1"),
        threadId: ThreadId.make("thread-1"),
        runId: wakeRunId,
        nodeId: NodeId.make("node-2"),
        parentItemId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        title: null,
        ordinal: 2,
        status: "completed",
        startedAt: NOW_DT,
        updatedAt: NOW_DT,
        completedAt: NOW_DT,
        type: "notification",
        source: { kind: "subagent", childThreadId },
        outcome: "completed",
        summary: "Subagent finished",
      },
    };

    const entries: TimelineEntry[] = [
      makeUserMessage("u1", { runId: parentRunId }),
      {
        id: "ev-subagent",
        kind: "event",
        createdAt: NOW,
        projectedItem: subagentEvent,
      },
      {
        id: "w-notif",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-notif",
          createdAt: NOW,
          runId: wakeRunId,
          label: "Notification",
          tone: "info",
          itemType: "notification",
          projectedItem: wakeNotification,
        },
      },
      {
        id: "w-after-wake",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-after-wake",
          createdAt: NOW,
          runId: wakeRunId,
          label: "Run aws",
          tone: "tool",
          itemType: "command_execution",
          command: "aws s3 ls",
        },
      },
    ];

    const indexed = indexSpotlightItemsByRunKey(entries);
    expect(indexed.get("run-parent")?.map((item) => item.id)).toEqual(["w-after-wake"]);
    expect(indexed.has("run-wake")).toBe(false);
  });

  it("does not split a steer segment after a non-foldable checkpoint event", () => {
    const runId = RunId.make("run-ckpt");
    const checkpointEvent: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: TurnItemId.make("ckpt-1"),
      item: {
        id: TurnItemId.make("ckpt-1"),
        threadId: ThreadId.make("thread-1"),
        runId,
        nodeId: NodeId.make("node-1"),
        parentItemId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        title: null,
        ordinal: 1,
        status: "completed",
        startedAt: NOW_DT,
        updatedAt: NOW_DT,
        completedAt: NOW_DT,
        type: "checkpoint",
        checkpointId: "cp-1" as never,
        scopeId: "scope-1" as never,
        files: [],
      },
    };

    const entries: TimelineEntry[] = [
      makeUserMessage("u1", { runId }),
      { id: "ev-ckpt", kind: "event", createdAt: NOW, projectedItem: checkpointEvent },
      makeUserMessage("steer-1", { runId, inputIntent: "steer" }),
      {
        id: "w-cmd-1",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-cmd-1",
          createdAt: NOW,
          runId,
          label: "git diff",
          tone: "tool",
          itemType: "command_execution",
          command: "git diff",
        },
      },
    ];

    const indexed = indexSpotlightItemsByRunKey(entries);
    expect(indexed.get("run-ckpt")?.map((item) => item.id)).toEqual(["w-cmd-1"]);
    expect(indexed.has("run-ckpt:steer:steer-1")).toBe(false);
  });
});
