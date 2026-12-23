import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ScopedProjectRef, ThreadId } from "@t3tools/contracts";

import type {
  K3ProjectLastThreadCandidate,
  K3ProjectLastThreadDraftRecord,
  K3ProjectLastThreadGroup,
  K3ProjectLastThreadRef,
  K3ProjectSwitchAction,
  K3ProjectSwitchRouteState,
  K3RememberedProjectChat,
} from "./types";

export interface ResolveProjectSwitchTargetInput<
  TGroup extends K3ProjectLastThreadGroup = K3ProjectLastThreadGroup,
  TThread extends K3ProjectLastThreadCandidate = K3ProjectLastThreadCandidate,
> {
  readonly scopeKeys: readonly string[];
  readonly scopeGroups: readonly TGroup[];
  readonly currentRoute: K3ProjectSwitchRouteState;
  readonly rememberedByProjectKey: (projectKey: string) => K3RememberedProjectChat | null;
  /** All live threads across connected environments, used to validate remembered targets. */
  readonly allThreads: readonly TThread[];
  /**
   * Keys (`environmentId:threadId`) of threads that are currently live/valid for this project
   * (active, pinned, or working — excluding archived, deleted, snoozed, settled, and delegated children).
   */
  readonly validThreadKeys: ReadonlySet<string>;
  /**
   * Ordered inbox threads for the target project (already ranked by K3 Sidebar Inbox when
   * attached, or upstream Active order when detached).
   */
  readonly inboxThreads: readonly TThread[];
  /** Existing unpromoted draft sessions in composerDraftStore. */
  readonly drafts: readonly K3ProjectLastThreadDraftRecord[];
  /** Optional resolver to pick the preferred member ScopedProjectRef for a multi-env project group. */
  readonly resolveNewDraftProjectRef?: (group: TGroup) => ScopedProjectRef;
}

export function projectRefKey(
  ref: Pick<K3ProjectLastThreadRef, "environmentId" | "projectId">,
): string {
  return scopedProjectKey(
    scopeProjectRef(EnvironmentId.make(ref.environmentId), ProjectId.make(ref.projectId)),
  );
}

export function threadCandidateKey(
  thread: Pick<K3ProjectLastThreadCandidate, "environmentId" | "id">,
): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function buildGroupProjectRefKeys(group: K3ProjectLastThreadGroup): ReadonlySet<string> {
  return new Set(group.memberProjectRefs.map((ref) => projectRefKey(ref)));
}

export function isRefInProjectGroup(
  group: K3ProjectLastThreadGroup,
  ref: { readonly environmentId: string; readonly projectId: string },
): boolean {
  return group.memberProjectRefs.some(
    (member) => member.environmentId === ref.environmentId && member.projectId === ref.projectId,
  );
}

export function findProjectGroupForRef<TGroup extends K3ProjectLastThreadGroup>(
  scopeGroups: readonly TGroup[],
  ref: { readonly environmentId: string; readonly projectId: string },
): TGroup | null {
  for (const group of scopeGroups) {
    if (isRefInProjectGroup(group, ref)) {
      return group;
    }
  }
  return null;
}

function isValidThreadForGroup<TThread extends K3ProjectLastThreadCandidate>(
  thread: TThread | undefined,
  groupRefKeys: ReadonlySet<string>,
  validThreadKeys: ReadonlySet<string>,
): thread is TThread {
  if (thread === undefined) return false;
  if (thread.archivedAt !== null) return false;
  if (!groupRefKeys.has(projectRefKey(thread))) return false;
  return validThreadKeys.has(threadCandidateKey(thread));
}

function parseTimestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function findThreadByScopedIds<TThread extends K3ProjectLastThreadCandidate>(
  threads: readonly TThread[],
  environmentId: string,
  threadId: string,
): TThread | undefined {
  return threads.find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === threadId,
  );
}

function defaultNewDraftProjectRef(group: K3ProjectLastThreadGroup): ScopedProjectRef {
  const primaryMember = group.memberProjectRefs.find(
    (member) => member.environmentId === group.environmentId && member.projectId === group.id,
  );
  if (primaryMember !== undefined) {
    return scopeProjectRef(primaryMember.environmentId, primaryMember.projectId);
  }
  const fallback = group.memberProjectRefs[0];
  if (fallback !== undefined) {
    return scopeProjectRef(fallback.environmentId, fallback.projectId);
  }
  return scopeProjectRef(group.environmentId, group.id);
}

/**
 * Resolves the target chat on explicit single-project scope switches:
 * remembered chat -> inbox top -> existing user draft -> new draft.
 */
export function resolveProjectSwitchTarget<
  TGroup extends K3ProjectLastThreadGroup,
  TThread extends K3ProjectLastThreadCandidate,
>(input: ResolveProjectSwitchTargetInput<TGroup, TThread>): K3ProjectSwitchAction {
  if (input.scopeKeys.length !== 1) {
    return { kind: "stay", reason: "not-single-project" };
  }

  const targetKey = input.scopeKeys[0]!;
  const targetGroup = input.scopeGroups.find((group) => group.projectKey === targetKey);
  if (targetGroup === undefined) {
    return { kind: "stay", reason: "project-not-found" };
  }

  const groupRefKeys = buildGroupProjectRefKeys(targetGroup);

  // If the user is already viewing a live thread or draft in this exact project & environment,
  // stay put so we never unexpectedly jump away or disrupt an active draft.
  if (input.currentRoute.kind === "thread") {
    const currentThread = findThreadByScopedIds(
      input.allThreads,
      input.currentRoute.environmentId,
      input.currentRoute.threadId,
    );
    if (
      currentThread !== undefined &&
      currentThread.archivedAt === null &&
      groupRefKeys.has(projectRefKey(currentThread))
    ) {
      return { kind: "stay", reason: "already-in-project" };
    }
  } else if (input.currentRoute.kind === "draft") {
    if (input.currentRoute.promotedTo != null) {
      const promotedThread = findThreadByScopedIds(
        input.allThreads,
        input.currentRoute.promotedTo.environmentId,
        input.currentRoute.promotedTo.threadId,
      );
      if (
        promotedThread !== undefined &&
        promotedThread.archivedAt === null &&
        groupRefKeys.has(projectRefKey(promotedThread))
      ) {
        return { kind: "stay", reason: "already-in-project" };
      }
    } else if (groupRefKeys.has(projectRefKey(input.currentRoute))) {
      return { kind: "stay", reason: "already-in-project" };
    }
  }

  const draftById = new Map(input.drafts.map((draft) => [draft.draftId, draft] as const));

  // Tier 1: Remembered last chat for this exact project group (environment-strict).
  const remembered = input.rememberedByProjectKey(targetGroup.projectKey);
  if (remembered !== null) {
    if (remembered.kind === "thread") {
      if (
        groupRefKeys.has(
          projectRefKey({
            environmentId: EnvironmentId.make(remembered.environmentId),
            projectId: ProjectId.make(remembered.projectId),
          }),
        )
      ) {
        const candidate = findThreadByScopedIds(
          input.allThreads,
          remembered.environmentId,
          remembered.threadId,
        );
        if (isValidThreadForGroup(candidate, groupRefKeys, input.validThreadKeys)) {
          return {
            kind: "thread",
            threadRef: scopeThreadRef(candidate.environmentId, candidate.id),
            source: "remembered",
          };
        }
      }
    } else {
      const rememberedDraft = draftById.get(
        remembered.draftId as K3ProjectLastThreadDraftRecord["draftId"],
      );
      if (
        rememberedDraft !== undefined &&
        rememberedDraft.environmentId === remembered.environmentId &&
        rememberedDraft.projectId === remembered.projectId &&
        groupRefKeys.has(projectRefKey(rememberedDraft))
      ) {
        if (rememberedDraft.promotedTo != null) {
          const promotedThread = findThreadByScopedIds(
            input.allThreads,
            rememberedDraft.promotedTo.environmentId,
            rememberedDraft.promotedTo.threadId,
          );
          if (isValidThreadForGroup(promotedThread, groupRefKeys, input.validThreadKeys)) {
            return {
              kind: "thread",
              threadRef: scopeThreadRef(promotedThread.environmentId, promotedThread.id),
              source: "promoted-draft",
            };
          }
        } else {
          return {
            kind: "draft",
            draftId: rememberedDraft.draftId,
            source: "remembered-draft",
          };
        }
      }
    }
  }

  // Tier 2: Inbox top thread for this project (strictly matching memberProjectRefs & non-archived).
  for (const inboxCandidate of input.inboxThreads) {
    if (inboxCandidate.archivedAt === null && groupRefKeys.has(projectRefKey(inboxCandidate))) {
      return {
        kind: "thread",
        threadRef: scopeThreadRef(inboxCandidate.environmentId, inboxCandidate.id),
        source: "inbox-top",
      };
    }
  }

  // Tier 3: Empty inbox -> preserve any existing unpromoted user-content draft in this project
  // before creating a brand-new blank draft.
  let latestUserDraft: K3ProjectLastThreadDraftRecord | null = null;
  for (const draft of input.drafts) {
    if (draft.promotedTo != null) continue;
    if (!draft.hasUserContent) continue;
    if (!groupRefKeys.has(projectRefKey(draft))) continue;
    if (
      latestUserDraft === null ||
      parseTimestampMs(draft.createdAt) >= parseTimestampMs(latestUserDraft.createdAt)
    ) {
      latestUserDraft = draft;
    }
  }
  if (latestUserDraft !== null) {
    return {
      kind: "draft",
      draftId: latestUserDraft.draftId,
      source: "existing-user-draft",
    };
  }

  const projectRef = input.resolveNewDraftProjectRef
    ? input.resolveNewDraftProjectRef(targetGroup)
    : defaultNewDraftProjectRef(targetGroup);

  return {
    kind: "new-draft",
    projectRef: scopeProjectRef(
      EnvironmentId.make(projectRef.environmentId),
      ProjectId.make(projectRef.projectId),
    ),
    source: "empty-project",
  };
}

export function buildThreadSwitchRouteKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}
