import {
  RunId,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import { createSubagentWakeMatcher } from "@t3tools/client-runtime/state/subagentRuntime";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { toolGroupAction } from "@t3tools/client-runtime/work-log/presentation";
import { claudeSkillInvocation, collectToolFilePaths } from "@t3tools/shared/toolActivity";
import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import {
  timelineEntryIsPersistentResourceCard,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import {
  classifySpotlightCandidate,
  type K3RawSpotlightCandidate,
  type K3SpotlightBadge,
  type K3SpotlightCategory,
  type K3SpotlightLink,
} from "./classifier";

export type { EnvironmentId, MessagesTimelineRow, ThreadId, TimelineEntry };

export interface K3SpotlightItem {
  readonly id: string;
  readonly createdAt: string;
  readonly itemType: WorkLogEntry["itemType"];
  readonly category: K3SpotlightCategory;
  readonly badge: K3SpotlightBadge;
  readonly summary: string;
  readonly commandText?: string | undefined;
  readonly rawCommand?: string | undefined;
  readonly detailText?: string | undefined;
  readonly outputText?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly failed: boolean;
  readonly skillName?: string | undefined;
  readonly skillPath?: string | undefined;
  readonly skillArgs?: string | undefined;
  readonly toolName?: string | undefined;
  readonly queryText?: string | undefined;
  readonly links: ReadonlyArray<K3SpotlightLink>;
  readonly input?: unknown;
  readonly projectedItem?: OrchestrationV2ProjectedTurnItem | undefined;
}

export interface K3TurnFoldInfo {
  readonly id: string;
  readonly runKey: string;
  readonly deferredWorkItemIds: ReadonlyArray<string>;
  readonly hasDeferredWork: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringifyOutput(output: unknown): string | undefined {
  if (typeof output === "string") {
    return output.length > 0 ? output : undefined;
  }
  if (output === null || output === undefined) {
    return undefined;
  }
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

function isSteerUserMessage(
  entry: TimelineEntry,
): entry is Extract<TimelineEntry, { kind: "message" }> {
  return (
    entry.kind === "message" &&
    entry.message.role === "user" &&
    (entry.message.inputIntent === "steer" ||
      entry.message.inputIntent === "promoted_queued_to_steer")
  );
}

function startsResponseBoundary(entry: TimelineEntry): boolean {
  return (
    (entry.kind === "message" && entry.message.role === "user" && !isSteerUserMessage(entry)) ||
    (entry.kind === "work" && entry.entry.itemType === "notification")
  );
}

function boundaryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "message") {
    return entry.message.runId ?? null;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? null;
  }
  return null;
}

function entryBaseRunKey(entry: TimelineEntry, runlessKey: RunId | null): RunId | null {
  if (entry.kind === "work" && entry.entry.itemType === "system_notice") return null;
  if (entry.kind === "message" && entry.message.role === "assistant") {
    return entry.message.runId ?? runlessKey;
  }
  if (entry.kind === "work") {
    return entry.entry.runId ?? runlessKey;
  }
  if (
    entry.kind === "event" &&
    (timelineEntryIsPersistentResourceCard(entry) || entry.projectedItem.item.type === "subagent")
  ) {
    return entry.projectedItem.item.runId ?? runlessKey;
  }
  return null;
}

export function adaptWorkLogEntryToCandidate(entry: WorkLogEntry): K3RawSpotlightCandidate {
  const structured = entry.structuredPayload ?? entry.projectedItem?.item;
  const toolDataRecord = asRecord(entry.toolData);
  const itemType = entry.itemType ?? structured?.type;
  const toolName =
    structured?.type === "dynamic_tool"
      ? structured.toolName
      : typeof toolDataRecord?.toolName === "string"
        ? toolDataRecord.toolName
        : undefined;

  const rawCommand =
    entry.rawCommand?.trim() ||
    (structured?.type === "command_execution" ? structured.input.trim() : "") ||
    entry.command?.trim() ||
    undefined;

  const command = entry.command?.trim()
    ? commandDisplayText(entry.command)
    : rawCommand
      ? commandDisplayText(rawCommand)
      : undefined;

  const input =
    structured?.type === "dynamic_tool"
      ? structured.input
      : structured?.type === "command_execution"
        ? structured.input
        : (toolDataRecord?.rawInput ?? toolDataRecord?.input);

  const outputText =
    structured?.type === "command_execution"
      ? structured.output
      : structured?.type === "dynamic_tool"
        ? stringifyOutput(structured.output)
        : undefined;

  const exitCode = structured?.type === "command_execution" ? structured.exitCode : undefined;

  const filePathsSet = new Set<string>();
  for (const path of entry.changedFiles ?? []) {
    if (path.trim()) filePathsSet.add(path);
  }
  if (structured?.type === "dynamic_tool") {
    for (const path of collectToolFilePaths({ input: structured.input })) {
      if (path.trim()) filePathsSet.add(path);
    }
  }
  for (const path of collectToolFilePaths(toolDataRecord)) {
    if (path.trim()) filePathsSet.add(path);
  }

  const skillInvocation =
    structured?.type === "dynamic_tool"
      ? claudeSkillInvocation(structured.toolName, structured.input)
      : claudeSkillInvocation(toolName, input);

  const searchPattern = structured?.type === "file_search" ? structured.pattern : undefined;
  const webSearchPatterns = structured?.type === "web_search" ? structured.patterns : undefined;
  const webSearchResults = structured?.type === "web_search" ? structured.results : undefined;

  return {
    id: entry.id,
    createdAt: entry.createdAt,
    itemType,
    tone: entry.tone,
    toolAction: toolGroupAction(entry),
    toolName,
    toolTitle: entry.toolTitle,
    label: entry.label,
    detail: entry.detail,
    command,
    rawCommand,
    input,
    outputText,
    exitCode,
    failed: workEntryDisplayIndicatesToolFailure(entry),
    filePaths: [...filePathsSet],
    skillInvocation,
    searchPattern,
    webSearchPatterns,
    webSearchResults,
  };
}

export function adaptWorkLogEntryToSpotlightItem(entry: WorkLogEntry): K3SpotlightItem | null {
  if (entry.projectedItem?.item.deferredWork?.deferredTurn === true) {
    return null;
  }
  const candidate = adaptWorkLogEntryToCandidate(entry);
  const classified = classifySpotlightCandidate(candidate);
  if (!classified) return null;

  return {
    id: entry.id,
    createdAt: entry.createdAt,
    itemType: entry.itemType ?? entry.structuredPayload?.type ?? entry.projectedItem?.item.type,
    category: classified.category,
    badge: classified.badge,
    summary: classified.summary,
    commandText: classified.commandText,
    rawCommand: classified.rawCommand,
    detailText: entry.detail,
    outputText: candidate.outputText,
    exitCode: candidate.exitCode,
    failed: candidate.failed ?? false,
    skillName: classified.skillName,
    skillPath: classified.skillPath,
    skillArgs: classified.skillArgs,
    toolName: classified.toolName,
    queryText: classified.queryText,
    links: classified.links,
    input: candidate.input,
    projectedItem: entry.projectedItem,
  };
}

/**
 * Indexes K3 spotlight items by the exact `TurnFoldTimelineRow.row.runId` key
 * (supporting normal runs, `runless:${entry.id}` imported turns, `${baseRunId}:steer:${steer.id}` segments,
 * resumed-subagent `promptIndexByRunId` grouping, and `createSubagentWakeMatcher` wake merging).
 */
export function indexSpotlightItemsByRunKey(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<string, ReadonlyArray<K3SpotlightItem>> {
  const promptIndexByRunId = new Map<RunId, number>();
  for (const [index, entry] of timelineEntries.entries()) {
    if (!startsResponseBoundary(entry)) continue;
    const runId = boundaryRunId(entry);
    if (runId !== null && !promptIndexByRunId.has(runId)) {
      promptIndexByRunId.set(runId, index);
    }
  }

  const itemsByRunKey = new Map<string, K3SpotlightItem[]>();
  const entryCountByBaseRun = new Map<RunId, number>();
  const activeSegmentKeyByBaseRun = new Map<RunId, string>();
  const wakeTargetByRunId = new Map<RunId, RunId>();
  const wakes = createSubagentWakeMatcher();

  let runlessKey: RunId | null = null;
  let responseKey: RunId | null = null;
  let previousKey: RunId | null = null;

  for (const [index, entry] of timelineEntries.entries()) {
    const wake =
      entry.kind === "work" && entry.entry.itemType === "notification" ? entry.entry : null;
    if (
      previousKey !== null &&
      wake?.runId != null &&
      wake.runId !== previousKey &&
      wakes.matches(wake.projectedItem?.item, previousKey)
    ) {
      wakeTargetByRunId.set(wake.runId, previousKey);
    } else if (startsResponseBoundary(entry)) {
      const ownRunId = boundaryRunId(entry);
      runlessKey = ownRunId === null ? RunId.make(`runless:${entry.id}`) : null;
      responseKey = ownRunId ?? runlessKey;
      previousKey = responseKey;
      continue;
    }

    if (isSteerUserMessage(entry)) {
      const ownSteerRunId = entry.message.runId ?? responseKey;
      const steerBaseRun =
        ownSteerRunId === null ? null : (wakeTargetByRunId.get(ownSteerRunId) ?? ownSteerRunId);
      if (steerBaseRun !== null && (entryCountByBaseRun.get(steerBaseRun) ?? 0) > 0) {
        // Back-to-back steers overwrite to the last steer id, matching MessagesTimeline.logic.ts.
        activeSegmentKeyByBaseRun.set(steerBaseRun, `${String(steerBaseRun)}:steer:${entry.id}`);
      }
      continue;
    }

    const ownRunId = entryBaseRunKey(entry, runlessKey);
    if (ownRunId === null) {
      continue;
    }

    const resolvedRunId =
      responseKey !== null && (promptIndexByRunId.get(ownRunId) ?? -1) > index
        ? responseKey
        : ownRunId;
    const baseRunKey = wakeTargetByRunId.get(resolvedRunId) ?? resolvedRunId;

    if (entry.kind === "event") {
      wakes.record(entry.projectedItem.item, baseRunKey);
    }
    previousKey = baseRunKey;

    entryCountByBaseRun.set(baseRunKey, (entryCountByBaseRun.get(baseRunKey) ?? 0) + 1);
    const segmentKey = activeSegmentKeyByBaseRun.get(baseRunKey) ?? String(baseRunKey);

    if (entry.kind !== "work") {
      continue;
    }

    const item = adaptWorkLogEntryToSpotlightItem(entry.entry);
    if (!item) {
      continue;
    }

    const existing = itemsByRunKey.get(segmentKey);
    if (existing) {
      existing.push(item);
    } else {
      itemsByRunKey.set(segmentKey, [item]);
    }
  }

  return itemsByRunKey;
}

export function adaptLiveWorkRow(
  row: Extract<MessagesTimelineRow, { kind: "work-live" }>,
): K3RawSpotlightCandidate | null {
  if (row.entry.projectedItem?.item.type === "approval_request") {
    return null;
  }
  return adaptWorkLogEntryToCandidate(row.entry);
}

export function adaptTurnFoldRow(
  row: Extract<MessagesTimelineRow, { kind: "turn-fold" }>,
): K3TurnFoldInfo {
  const deferredWorkItemIds = row.deferredWorkItemIds ?? [];
  return {
    id: row.id,
    runKey: String(row.runId),
    deferredWorkItemIds,
    hasDeferredWork: deferredWorkItemIds.length > 0,
  };
}

export function resolveSkillOpenPath(
  item: Pick<K3SpotlightItem, "skillName" | "skillPath">,
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "path" | "displayName">>,
): string | null {
  if (item.skillPath?.trim()) {
    return item.skillPath.trim();
  }
  const rawName = item.skillName?.trim();
  if (!rawName) return null;

  const exact = skills.find((skill) => skill.name === rawName);
  if (exact) return exact.path;

  const normalized = rawName.replace(/^\/+/u, "").toLowerCase();
  const caseInsensitive = skills.find(
    (skill) =>
      skill.name.toLowerCase() === normalized || skill.displayName?.toLowerCase() === normalized,
  );
  if (caseInsensitive) return caseInsensitive.path;

  const suffix = normalized.split(":").at(-1);
  if (suffix && suffix !== normalized) {
    const bySuffix = skills.find((skill) => skill.name.toLowerCase() === suffix);
    if (bySuffix) return bySuffix.path;
  }

  return null;
}
