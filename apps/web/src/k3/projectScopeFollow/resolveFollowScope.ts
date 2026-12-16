export interface FollowScopeProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface FollowScopeProjectGroup {
  readonly projectKey: string;
  readonly memberProjectRefs: readonly FollowScopeProjectRef[];
}

export interface FollowScopeThread {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string;
}

export interface ResolveFollowScopeInput<TGroup extends FollowScopeProjectGroup> {
  readonly widensScope: boolean;
  readonly pendingKey: string | null;
  readonly threads: readonly FollowScopeThread[];
  readonly scopeGroups: readonly TGroup[];
  readonly chosenProjectScopeKeys: readonly string[];
  readonly chosenProjectGroups: readonly TGroup[];
  readonly chosenScopeProjectKeys: ReadonlySet<string> | null;
}

export interface ResolveFollowScopeResult<TGroup extends FollowScopeProjectGroup> {
  readonly projectScopeKeys: readonly string[];
  readonly scopedProjectGroups: readonly TGroup[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly persistedScopeKey: string | null;
}

const EMPTY_SCOPE_KEYS: readonly string[] = [];
const EMPTY_SCOPE_GROUPS: readonly never[] = [];

function threadKey(thread: FollowScopeThread): string {
  return `${thread.environmentId}:${thread.id}`;
}

function projectRefKey(ref: FollowScopeProjectRef): string {
  return `${ref.environmentId}:${ref.projectId}`;
}

export function resolveFollowScope<TGroup extends FollowScopeProjectGroup>(
  input: ResolveFollowScopeInput<TGroup>,
): ResolveFollowScopeResult<TGroup> {
  if (!input.widensScope) {
    return {
      projectScopeKeys: input.chosenProjectScopeKeys,
      scopedProjectGroups: input.chosenProjectGroups,
      scopedProjectKeys: input.chosenScopeProjectKeys,
      persistedScopeKey: null,
    };
  }

  const thread =
    input.pendingKey === null
      ? undefined
      : input.threads.find((candidate) => threadKey(candidate) === input.pendingKey);
  const targetGroup =
    thread === undefined
      ? undefined
      : input.scopeGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === thread.environmentId && ref.projectId === thread.projectId,
          ),
        );

  if (targetGroup !== undefined && targetGroup.projectKey.length > 0) {
    return {
      projectScopeKeys: [targetGroup.projectKey],
      scopedProjectGroups: [targetGroup],
      scopedProjectKeys: new Set(targetGroup.memberProjectRefs.map(projectRefKey)),
      persistedScopeKey: targetGroup.projectKey,
    };
  }

  return {
    projectScopeKeys: EMPTY_SCOPE_KEYS,
    scopedProjectGroups: EMPTY_SCOPE_GROUPS,
    scopedProjectKeys: null,
    persistedScopeKey: null,
  };
}
