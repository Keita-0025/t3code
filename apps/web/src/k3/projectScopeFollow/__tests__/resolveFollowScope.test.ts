import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
} from "../../../components/sidebar/routeReveal";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../../test-fixtures";
import type { Project } from "../../../types";
import { useUiStateStore } from "../../../uiStateStore";
import {
  resolveFollowScope,
  type FollowScopeProjectGroup,
  type FollowScopeThread,
} from "../resolveFollowScope";

const localEnv = EnvironmentId.make("env-local");
const remoteEnv = EnvironmentId.make("env-remote");

function makeGroup(
  projectKey: string,
  memberProjectRefs: ReadonlyArray<{ environmentId: string; projectId: string }>,
): FollowScopeProjectGroup {
  return { projectKey, memberProjectRefs };
}

function makeSimpleThread(
  id: string,
  projectId: string,
  environmentId: string = localEnv,
): FollowScopeThread {
  return { id, environmentId, projectId };
}

function makeProject(overrides: {
  id: string;
  environmentId?: EnvironmentId;
  title?: string;
  workspaceRoot?: string;
  repositoryIdentity?: Project["repositoryIdentity"];
  isScratch?: boolean;
}): Project {
  return {
    id: ProjectId.make(overrides.id),
    environmentId: overrides.environmentId ?? localEnv,
    title: overrides.title ?? overrides.id,
    workspaceRoot: overrides.workspaceRoot ?? `/workspace/${overrides.id}`,
    repositoryIdentity: overrides.repositoryIdentity ?? null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...(overrides.isScratch ? { isScratch: true } : {}),
  };
}

describe("resolveFollowScope", () => {
  const alphaGroup = makeGroup("alpha", [{ environmentId: localEnv, projectId: "project-alpha" }]);
  const betaGroup = makeGroup("beta", [{ environmentId: localEnv, projectId: "project-beta" }]);
  const gammaGroup = makeGroup("gamma", [{ environmentId: localEnv, projectId: "project-gamma" }]);
  const scopeGroups = [alphaGroup, betaGroup, gammaGroup] as const;

  const alphaThread = makeSimpleThread("thread-alpha", "project-alpha");
  const betaThread = makeSimpleThread("thread-beta", "project-beta");
  const gammaThread = makeSimpleThread("thread-gamma", "project-gamma");
  const threads = [alphaThread, betaThread, gammaThread] as const;

  it("switches a single-project scope to the target thread's single project on the first frame", () => {
    const result = resolveFollowScope({
      widensScope: true,
      pendingKey: `${localEnv}:thread-beta`,
      threads,
      scopeGroups,
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(result.projectScopeKeys).toEqual(["beta"]);
    expect(result.scopedProjectGroups).toEqual([betaGroup]);
    expect(result.scopedProjectKeys).toEqual(new Set([`${localEnv}:project-beta`]));
    expect(result.persistedScopeKey).toBe("beta");
  });

  it("switches a multi-project scope to only the target thread's single project", () => {
    const result = resolveFollowScope({
      widensScope: true,
      pendingKey: `${localEnv}:thread-gamma`,
      threads,
      scopeGroups,
      chosenProjectScopeKeys: ["alpha", "beta"],
      chosenProjectGroups: [alphaGroup, betaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`, `${localEnv}:project-beta`]),
    });

    expect(result.projectScopeKeys).toEqual(["gamma"]);
    expect(result.scopedProjectGroups).toEqual([gammaGroup]);
    expect(result.scopedProjectKeys).toEqual(new Set([`${localEnv}:project-gamma`]));
    expect(result.persistedScopeKey).toBe("gamma");
  });

  it("does not intervene and preserves references when All projects is active", () => {
    const chosenProjectScopeKeys: readonly string[] = [];
    const chosenProjectGroups: readonly FollowScopeProjectGroup[] = [];

    const result = resolveFollowScope({
      widensScope: false,
      pendingKey: `${localEnv}:thread-beta`,
      threads,
      scopeGroups,
      chosenProjectScopeKeys,
      chosenProjectGroups,
      chosenScopeProjectKeys: null,
    });

    expect(result.projectScopeKeys).toBe(chosenProjectScopeKeys);
    expect(result.scopedProjectGroups).toBe(chosenProjectGroups);
    expect(result.scopedProjectKeys).toBeNull();
    expect(result.persistedScopeKey).toBeNull();
  });

  it.each([
    {
      label: "single-project",
      chosenProjectScopeKeys: ["alpha"] as readonly string[],
      chosenProjectGroups: [alphaGroup] as readonly FollowScopeProjectGroup[],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    },
    {
      label: "multi-project",
      chosenProjectScopeKeys: ["alpha", "beta"] as readonly string[],
      chosenProjectGroups: [alphaGroup, betaGroup] as readonly FollowScopeProjectGroup[],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`, `${localEnv}:project-beta`]),
    },
  ])(
    "preserves chosen scope references for in-scope transitions under $label scope",
    ({ chosenProjectScopeKeys, chosenProjectGroups, chosenScopeProjectKeys }) => {
      const result = resolveFollowScope({
        widensScope: false,
        pendingKey: `${localEnv}:thread-alpha`,
        threads,
        scopeGroups,
        chosenProjectScopeKeys,
        chosenProjectGroups,
        chosenScopeProjectKeys,
      });

      expect(result.projectScopeKeys).toBe(chosenProjectScopeKeys);
      expect(result.scopedProjectGroups).toBe(chosenProjectGroups);
      expect(result.scopedProjectKeys).toBe(chosenScopeProjectKeys);
      expect(result.persistedScopeKey).toBeNull();
    },
  );

  it("matches non-representative environment member refs and includes all group member refs", () => {
    const multiEnvRepoGroup = makeGroup("repo:shared/app", [
      { environmentId: localEnv, projectId: "app-local" },
      { environmentId: remoteEnv, projectId: "app-remote" },
    ]);
    const scratchGroup = makeGroup("scratch", [
      { environmentId: localEnv, projectId: "scratch-local" },
      { environmentId: remoteEnv, projectId: "scratch-remote" },
    ]);
    const remoteRepoThread = makeSimpleThread("thread-remote-repo", "app-remote", remoteEnv);
    const remoteScratchThread = makeSimpleThread(
      "thread-remote-scratch",
      "scratch-remote",
      remoteEnv,
    );

    const repoResult = resolveFollowScope({
      widensScope: true,
      pendingKey: `${remoteEnv}:thread-remote-repo`,
      threads: [alphaThread, remoteRepoThread, remoteScratchThread],
      scopeGroups: [alphaGroup, multiEnvRepoGroup, scratchGroup],
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(repoResult.projectScopeKeys).toEqual(["repo:shared/app"]);
    expect(repoResult.scopedProjectGroups).toEqual([multiEnvRepoGroup]);
    expect(repoResult.scopedProjectKeys).toEqual(
      new Set([`${localEnv}:app-local`, `${remoteEnv}:app-remote`]),
    );
    expect(repoResult.persistedScopeKey).toBe("repo:shared/app");

    const scratchResult = resolveFollowScope({
      widensScope: true,
      pendingKey: `${remoteEnv}:thread-remote-scratch`,
      threads: [alphaThread, remoteRepoThread, remoteScratchThread],
      scopeGroups: [alphaGroup, multiEnvRepoGroup, scratchGroup],
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(scratchResult.projectScopeKeys).toEqual(["scratch"]);
    expect(scratchResult.scopedProjectGroups).toEqual([scratchGroup]);
    expect(scratchResult.scopedProjectKeys).toEqual(
      new Set([`${localEnv}:scratch-local`, `${remoteEnv}:scratch-remote`]),
    );
    expect(scratchResult.persistedScopeKey).toBe("scratch");
  });

  it("falls back safely to All projects when the target project is archived or not pickable", () => {
    const archivedThread = makeSimpleThread("thread-archived", "project-archived");

    const result = resolveFollowScope({
      widensScope: true,
      pendingKey: `${localEnv}:thread-archived`,
      threads: [...threads, archivedThread],
      scopeGroups,
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(result.projectScopeKeys).toEqual([]);
    expect(result.scopedProjectGroups).toEqual([]);
    expect(result.scopedProjectKeys).toBeNull();
    expect(result.persistedScopeKey).toBeNull();
  });

  it("falls back safely to All projects when thread is missing or pendingKey is null", () => {
    const missingThreadResult = resolveFollowScope({
      widensScope: true,
      pendingKey: `${localEnv}:thread-missing`,
      threads,
      scopeGroups,
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(missingThreadResult).toEqual({
      projectScopeKeys: [],
      scopedProjectGroups: [],
      scopedProjectKeys: null,
      persistedScopeKey: null,
    });

    const nullPendingKeyResult = resolveFollowScope({
      widensScope: true,
      pendingKey: null,
      threads,
      scopeGroups,
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(nullPendingKeyResult).toEqual({
      projectScopeKeys: [],
      scopedProjectGroups: [],
      scopedProjectKeys: null,
      persistedScopeKey: null,
    });
    expect(missingThreadResult.projectScopeKeys).toBe(nullPendingKeyResult.projectScopeKeys);
    expect(missingThreadResult.scopedProjectGroups).toBe(nullPendingKeyResult.scopedProjectGroups);
  });

  it("falls back safely to All projects when a matched group has an empty projectKey", () => {
    const emptyKeyGroup = makeGroup("", [{ environmentId: localEnv, projectId: "project-empty" }]);
    const emptyKeyThread = makeSimpleThread("thread-empty", "project-empty");

    const result = resolveFollowScope({
      widensScope: true,
      pendingKey: `${localEnv}:thread-empty`,
      threads: [alphaThread, emptyKeyThread],
      scopeGroups: [alphaGroup, emptyKeyGroup],
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:project-alpha`]),
    });

    expect(result).toEqual({
      projectScopeKeys: [],
      scopedProjectGroups: [],
      scopedProjectKeys: null,
      persistedScopeKey: null,
    });
  });

  it("switches on frame 1 for a draft-promote transition and stays settled on frame 2 after persistence", () => {
    const projectAlphaId = ProjectId.make("project-alpha");
    const projectBetaId = ProjectId.make("project-beta");
    const draftPromotedThread = makeThreadFixture({
      id: ThreadId.make("thread-promoted-beta"),
      environmentId: localEnv,
      projectId: projectBetaId,
      title: "Promoted Draft",
    });
    const existingAlphaThread = makeThreadFixture({
      id: ThreadId.make("thread-alpha-existing"),
      environmentId: localEnv,
      projectId: projectAlphaId,
      title: "Existing Alpha",
    });
    const allThreads = [existingAlphaThread, draftPromotedThread];
    const promotedKey = `${localEnv}:${draftPromotedThread.id}`;
    const reveal: SidebarRouteReveal = {
      observedKey: "draft:draft-beta",
      pendingKey: null,
    };

    const frame1Reveal = resolveSidebarRouteReveal({
      reveal,
      routeKey: promotedKey,
      routeKeyInPlace: true,
      isSearching: false,
      scopedProjectKeys: new Set([`${localEnv}:${projectAlphaId}`]),
      delegatedUnderParent: new Set(),
      findThread: (key) =>
        allThreads.find((candidate) => `${candidate.environmentId}:${candidate.id}` === key),
    });

    expect(frame1Reveal).toEqual({ pendingKey: promotedKey, widensScope: true });
    expect(reveal.pendingInPlace).toBe(true);

    const frame1Scope = resolveFollowScope({
      widensScope: frame1Reveal.widensScope,
      pendingKey: frame1Reveal.pendingKey,
      threads: allThreads,
      scopeGroups,
      chosenProjectScopeKeys: ["alpha"],
      chosenProjectGroups: [alphaGroup],
      chosenScopeProjectKeys: new Set([`${localEnv}:${projectAlphaId}`]),
    });

    expect(frame1Scope.projectScopeKeys).toEqual(["beta"]);
    expect(frame1Scope.persistedScopeKey).toBe("beta");

    const frame1VisibleIds = filterVisibleThreadListThreads(allThreads, {
      scopedProjectKeys: frame1Scope.scopedProjectKeys,
      delegatedUnderParent: new Set(),
    }).map((thread) => thread.id);
    expect(frame1VisibleIds).toEqual([draftPromotedThread.id]);

    const frame2Reveal = resolveSidebarRouteReveal({
      reveal,
      routeKey: promotedKey,
      routeKeyInPlace: true,
      isSearching: false,
      scopedProjectKeys: frame1Scope.scopedProjectKeys,
      delegatedUnderParent: new Set(),
      findThread: (key) =>
        allThreads.find((candidate) => `${candidate.environmentId}:${candidate.id}` === key),
    });

    expect(frame2Reveal).toEqual({ pendingKey: promotedKey, widensScope: false });

    const frame2Scope = resolveFollowScope({
      widensScope: frame2Reveal.widensScope,
      pendingKey: frame2Reveal.pendingKey,
      threads: allThreads,
      scopeGroups,
      chosenProjectScopeKeys: [frame1Scope.persistedScopeKey!],
      chosenProjectGroups: [betaGroup],
      chosenScopeProjectKeys: frame1Scope.scopedProjectKeys,
    });

    expect(frame2Scope.projectScopeKeys).toEqual(["beta"]);
    expect(frame2Scope.scopedProjectGroups).toEqual([betaGroup]);
    expect(frame2Scope.persistedScopeKey).toBeNull();
  });
});

describe("resolveFollowScope full sidebar pipeline integration", () => {
  const initialUiState = useUiStateStore.getState();

  afterEach(() => {
    useUiStateStore.setState(initialUiState, true);
  });

  it("integrates resolveSidebarProjectScope, resolveSidebarRouteReveal, resolveFollowScope, thread visibility, and useUiStateStore", () => {
    const settings = selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS);
    const projects = [
      makeProject({ id: "project-alpha", title: "Alpha" }),
      makeProject({ id: "project-beta", title: "Beta" }),
      makeProject({ id: "project-gamma", title: "Gamma" }),
    ];
    const projectGroups = buildSidebarProjectSnapshots({
      projects,
      settings,
      primaryEnvironmentId: localEnv,
      resolveEnvironmentLabel: () => null,
    });
    const scopeGroups = pickableProjectGroups(projectGroups);
    const alphaSnapshot = scopeGroups.find(
      (group) => group.id === ProjectId.make("project-alpha"),
    )!;
    const betaSnapshot = scopeGroups.find((group) => group.id === ProjectId.make("project-beta"))!;
    const gammaSnapshot = scopeGroups.find(
      (group) => group.id === ProjectId.make("project-gamma"),
    )!;

    useUiStateStore
      .getState()
      .setSidebarProjectScopeKeys([alphaSnapshot.projectKey, gammaSnapshot.projectKey]);

    const alphaThread = makeThreadFixture({
      id: ThreadId.make("thread-alpha"),
      environmentId: localEnv,
      projectId: alphaSnapshot.id,
      title: "Alpha Thread",
    });
    const betaThread = makeThreadFixture({
      id: ThreadId.make("thread-beta"),
      environmentId: localEnv,
      projectId: betaSnapshot.id,
      title: "Beta Thread",
    });
    const gammaThread = makeThreadFixture({
      id: ThreadId.make("thread-gamma"),
      environmentId: localEnv,
      projectId: gammaSnapshot.id,
      title: "Gamma Thread",
    });
    const allThreads = [alphaThread, betaThread, gammaThread];

    const reveal: SidebarRouteReveal = {
      observedKey: `${localEnv}:${alphaThread.id}`,
      pendingKey: null,
    };

    const runPipeline = (routeThreadKey: string) => {
      const persistedKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
      const chosen = resolveSidebarProjectScope({
        groups: projectGroups,
        keys: persistedKeys,
        settings,
        canClearMissingScope: true,
      });
      const revealDecision = resolveSidebarRouteReveal({
        reveal,
        routeKey: routeThreadKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: chosen.scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread: (key) =>
          allThreads.find((candidate) => `${candidate.environmentId}:${candidate.id}` === key),
      });
      const resolved = resolveFollowScope({
        widensScope: revealDecision.widensScope,
        pendingKey: revealDecision.pendingKey,
        threads: allThreads,
        scopeGroups,
        chosenProjectScopeKeys: chosen.projectScopeKeys,
        chosenProjectGroups: chosen.projectGroups,
        chosenScopeProjectKeys: chosen.scopedProjectKeys,
      });
      const visibleThreadIds = filterVisibleThreadListThreads(allThreads, {
        scopedProjectKeys: resolved.scopedProjectKeys,
        delegatedUnderParent: new Set(),
      }).map((thread) => thread.id);
      return { revealDecision, resolved, visibleThreadIds };
    };

    const frame1 = runPipeline(`${localEnv}:${betaThread.id}`);
    expect(frame1.revealDecision.widensScope).toBe(true);
    expect(frame1.resolved.projectScopeKeys).toEqual([betaSnapshot.projectKey]);
    expect(frame1.resolved.scopedProjectGroups).toEqual([betaSnapshot]);
    expect(frame1.resolved.persistedScopeKey).toBe(betaSnapshot.projectKey);
    expect(frame1.visibleThreadIds).toEqual([betaThread.id]);

    useUiStateStore
      .getState()
      .setSidebarProjectScopeKeys(
        frame1.resolved.persistedScopeKey === null ? [] : [frame1.resolved.persistedScopeKey],
      );
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([betaSnapshot.projectKey]);

    const frame2 = runPipeline(`${localEnv}:${betaThread.id}`);
    expect(frame2.revealDecision.widensScope).toBe(false);
    expect(frame2.resolved.projectScopeKeys).toEqual([betaSnapshot.projectKey]);
    expect(frame2.resolved.persistedScopeKey).toBeNull();
    expect(frame2.visibleThreadIds).toEqual([betaThread.id]);
  });

  it("handles Scratch grouping, archivedAt fallback, All projects non-intervention, and in-scope transitions through real upstream helpers", () => {
    const settings = selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS);
    const projects: Project[] = [
      makeProject({ id: "project-alpha", title: "Alpha" }),
      makeProject({ id: "project-beta", title: "Beta" }),
      makeProject({ id: "project-scratch", title: "Scratch", isScratch: true }),
      {
        ...makeProject({ id: "project-archived", title: "Archived" }),
        archivedAt: "2026-01-02T00:00:00.000Z",
      },
    ];
    const projectGroups = buildSidebarProjectSnapshots({
      projects,
      settings,
      groupScratchProjects: true,
      primaryEnvironmentId: localEnv,
      resolveEnvironmentLabel: () => null,
    });
    const scopeGroups = pickableProjectGroups(projectGroups);
    const alphaSnapshot = scopeGroups.find((g) => g.id === ProjectId.make("project-alpha"))!;
    const betaSnapshot = scopeGroups.find((g) => g.id === ProjectId.make("project-beta"))!;
    const scratchSnapshot = scopeGroups.find((g) => g.isScratch)!;

    const alphaThread = makeThreadFixture({
      id: ThreadId.make("t-alpha"),
      environmentId: localEnv,
      projectId: ProjectId.make("project-alpha"),
    });
    const betaThread = makeThreadFixture({
      id: ThreadId.make("t-beta"),
      environmentId: localEnv,
      projectId: ProjectId.make("project-beta"),
    });
    const scratchThread = makeThreadFixture({
      id: ThreadId.make("t-scratch"),
      environmentId: localEnv,
      projectId: ProjectId.make("project-scratch"),
    });
    const archivedThread = makeThreadFixture({
      id: ThreadId.make("t-archived"),
      environmentId: localEnv,
      projectId: ProjectId.make("project-archived"),
    });
    const allThreads = [alphaThread, betaThread, scratchThread, archivedThread];

    const runStep = (reveal: SidebarRouteReveal, routeKey: string) => {
      const chosen = resolveSidebarProjectScope({
        groups: projectGroups,
        keys: useUiStateStore.getState().sidebarProjectScopeKeys,
        settings,
        canClearMissingScope: true,
      });
      const decision = resolveSidebarRouteReveal({
        reveal,
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: chosen.scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread: (key) =>
          allThreads.find((candidate) => `${candidate.environmentId}:${candidate.id}` === key),
      });
      const resolved = resolveFollowScope({
        widensScope: decision.widensScope,
        pendingKey: decision.pendingKey,
        threads: allThreads,
        scopeGroups,
        chosenProjectScopeKeys: chosen.projectScopeKeys,
        chosenProjectGroups: chosen.projectGroups,
        chosenScopeProjectKeys: chosen.scopedProjectKeys,
      });
      return { decision, resolved };
    };

    useUiStateStore
      .getState()
      .setSidebarProjectScopeKeys([alphaSnapshot.projectKey, betaSnapshot.projectKey]);
    const inScopeReveal: SidebarRouteReveal = {
      observedKey: `${localEnv}:${alphaThread.id}`,
      pendingKey: null,
    };
    const inScope = runStep(inScopeReveal, `${localEnv}:${betaThread.id}`);
    expect(inScope.decision.widensScope).toBe(false);
    expect(inScope.resolved.projectScopeKeys).toEqual([
      alphaSnapshot.projectKey,
      betaSnapshot.projectKey,
    ]);
    expect(inScope.resolved.persistedScopeKey).toBeNull();

    const scratchStep = runStep(inScopeReveal, `${localEnv}:${scratchThread.id}`);
    expect(scratchStep.decision.widensScope).toBe(true);
    expect(scratchStep.resolved.projectScopeKeys).toEqual([scratchSnapshot.projectKey]);
    expect(scratchStep.resolved.persistedScopeKey).toBe(scratchSnapshot.projectKey);

    useUiStateStore.getState().setSidebarProjectScopeKeys([alphaSnapshot.projectKey]);
    const archivedReveal: SidebarRouteReveal = {
      observedKey: `${localEnv}:${alphaThread.id}`,
      pendingKey: null,
    };
    const archivedStep = runStep(archivedReveal, `${localEnv}:${archivedThread.id}`);
    expect(archivedStep.decision.widensScope).toBe(true);
    expect(archivedStep.resolved.projectScopeKeys).toEqual([]);
    expect(archivedStep.resolved.scopedProjectGroups).toEqual([]);
    expect(archivedStep.resolved.scopedProjectKeys).toBeNull();
    expect(archivedStep.resolved.persistedScopeKey).toBeNull();

    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    const allProjectsReveal: SidebarRouteReveal = {
      observedKey: `${localEnv}:${alphaThread.id}`,
      pendingKey: null,
    };
    const allProjectsStep = runStep(allProjectsReveal, `${localEnv}:${betaThread.id}`);
    expect(allProjectsStep.decision.widensScope).toBe(false);
    expect(allProjectsStep.resolved.projectScopeKeys).toEqual([]);
    expect(allProjectsStep.resolved.scopedProjectKeys).toBeNull();
    expect(allProjectsStep.resolved.persistedScopeKey).toBeNull();
  });
});
