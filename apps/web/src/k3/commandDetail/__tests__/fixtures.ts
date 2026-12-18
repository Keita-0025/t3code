import {
  EnvironmentId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  type WorkLogEntry,
} from "../../../session-logic";
import { adaptWorkLogEntryToSpotlightItem } from "../../commandSpotlight/adapter";

export const ENV_ID = EnvironmentId.make("env-k3");
export const THREAD_ID = ThreadId.make("thread-k3");
export const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
export const RUN_ID = RunId.make("run-main");

const NOW = DateTime.makeUnsafe("2026-12-15T23:00:00.000Z");

type ItemBody =
  | {
      readonly type: "command_execution";
      readonly input: string;
      readonly output: string;
      readonly exitCode?: number;
    }
  | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
  | {
      readonly type: "web_search";
      readonly patterns: ReadonlyArray<string>;
      readonly results: ReadonlyArray<{ url: string; title?: string; snippet?: string }>;
    };

export function projectedItem(
  id: string,
  body: ItemBody,
  status: "running" | "completed" | "failed" = "completed",
): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    sourceThreadId: THREAD_ID,
    sourceItemId: TurnItemId.make(id),
    visibility: "local",
    item: {
      id: TurnItemId.make(id),
      threadId: THREAD_ID,
      runId: RUN_ID,
      nodeId: NodeId.make("node-1"),
      parentItemId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      title: null,
      ordinal: 1,
      status,
      startedAt: NOW,
      updatedAt: NOW,
      completedAt: status === "running" ? null : NOW,
      ...body,
    } as OrchestrationV2ProjectedTurnItem["item"],
  };
}

export function workEntryOf(row: OrchestrationV2ProjectedTurnItem): WorkLogEntry {
  const entry = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [row],
    optimisticMessages: [],
  }).find((candidate) => candidate.kind === "work");
  if (entry?.kind !== "work") throw new Error("fixture is not a work entry");
  return entry.entry;
}

export function spotlightItemOf(row: OrchestrationV2ProjectedTurnItem) {
  const item = adaptWorkLogEntryToSpotlightItem(workEntryOf(row));
  if (item === null) throw new Error("fixture is not a spotlight item");
  return item;
}

export const commandItem = (id: string, input: string, output = "", exitCode = 0) =>
  projectedItem(id, { type: "command_execution", input, output, exitCode });

export const skillItem = (id: string, skill: string, args?: string) =>
  projectedItem(id, {
    type: "dynamic_tool",
    toolName: "Skill",
    input: { skill, ...(args ? { args } : {}) },
  });

export const fetchItem = (id: string, url: string) =>
  projectedItem(id, { type: "dynamic_tool", toolName: "WebFetch", input: { url } });

export const webSearchItem = (id: string) =>
  projectedItem(id, {
    type: "web_search",
    patterns: ["t3code spotlight"],
    results: [
      { url: "https://example.com/a", title: "result-a", snippet: "first" },
      { url: "https://example.com/b", title: "result-b" },
    ],
  });
