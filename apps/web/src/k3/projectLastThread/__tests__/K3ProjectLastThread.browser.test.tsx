import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
  useRouter,
} from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
} from "../../../components/sidebar/routeReveal";
import { SidebarProjectScopeMenu } from "../../../components/sidebar/SidebarProjectScopeMenu";
import { SidebarProvider } from "../../../components/ui/sidebar";
import { DraftId, useComposerDraftStore } from "../../../composerDraftStore";
import { useThreadRouteTarget } from "../../../hooks/useThreadRouteTarget";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../../test-fixtures";
import type { Project } from "../../../types";
import { useUiStateStore } from "../../../uiStateStore";
import { rememberProjectChat, resetK3ProjectLastThreadStorage } from "../storage";
import {
  useK3ProjectLastThreadController,
  useK3ProjectLastThreadSync,
} from "../useK3ProjectLastThread";

const ENV_LOCAL = EnvironmentId.make("local");
const ENV_REMOTE = EnvironmentId.make("remote");

function makeProject(id: string, title: string, environmentId: EnvironmentId = ENV_LOCAL): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/projects/${environmentId}/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function makeThread(
  id: string,
  projectId: ProjectId,
  title: string,
  options?: {
    environmentId?: EnvironmentId;
    updatedAt?: string;
    createdAt?: string;
    archivedAt?: string | null;
  },
): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: options?.environmentId ?? ENV_LOCAL,
    id: ThreadId.make(id),
    projectId,
    title,
    createdAt: options?.createdAt ?? "2026-12-19T00:00:00.000Z",
    updatedAt: options?.updatedAt ?? "2026-12-19T00:00:00.000Z",
    archivedAt: options?.archivedAt ?? null,
  });
}

interface HarnessProps {
  readonly projects: readonly Project[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeReveal: SidebarRouteReveal;
  readonly handleNewThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ draftId: DraftId; threadId: ThreadId } | null>;
  readonly onReverseFollow?: () => void;
}

function buildSnapshots(projects: readonly Project[]) {
  return buildSidebarProjectSnapshots({
    projects,
    settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    primaryEnvironmentId: ENV_LOCAL,
    resolveEnvironmentLabel: (envId) => (envId === ENV_LOCAL ? "Local" : "Remote"),
  });
}

function K3ProjectSwitchHarness({
  projects,
  threads,
  routeReveal,
  handleNewThread,
  onReverseFollow,
}: HarnessProps) {
  const router = useRouter();
  const routeTarget = useThreadRouteTarget();
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );

  const groupingSettings = selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS);
  const projectGroups = buildSnapshots(projects);
  const scopeGroups = pickableProjectGroups(projectGroups);

  const k3ProjectLastThread = useK3ProjectLastThreadController();
  const setProjectScopeKeys = (keys: readonly string[]) => {
    setPersistedProjectScopeKeys(keys);
    k3ProjectLastThread.handleExplicitScopeChange(keys);
  };

  const {
    projectScopeKeys: chosenProjectScopeKeys,
    projectGroups: chosenProjectGroups,
    scopedProjectKeys: chosenScopeProjectKeys,
  } = resolveSidebarProjectScope({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: groupingSettings,
    canClearMissingScope: true,
  });

  const routeThreadRef: ScopedThreadRef | null =
    routeTarget?.kind === "server"
      ? routeTarget.threadRef
      : (routeDraftThread?.promotedTo ?? routeDraftRedirect ?? null);
  const routeRowThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const routeRevealKey =
    routeRowThreadKey ?? (routeTarget?.kind === "draft" ? `draft:${routeTarget.draftId}` : null);
  k3ProjectLastThread.suppressStaleRouteReveal(routeReveal, routeRevealKey);

  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRevealKey,
    routeKeyInPlace: routeDraftThread?.promotedTo != null,
    isSearching: false,
    scopedProjectKeys: chosenScopeProjectKeys,
    delegatedUnderParent: new Set(),
    findThread: (key) =>
      key === routeRowThreadKey
        ? threads.find(
            (candidate) =>
              scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id)) === key,
          )
        : undefined,
  });

  const targetFollowGroup =
    revealWidensScope && routeRowThreadKey !== null
      ? (() => {
          const found = threads.find(
            (candidate) =>
              scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id)) ===
              routeRowThreadKey,
          );
          if (!found) return null;
          return (
            scopeGroups.find((group) =>
              group.memberProjectRefs.some(
                (ref) =>
                  ref.environmentId === found.environmentId && ref.projectId === found.projectId,
              ),
            ) ?? null
          );
        })()
      : null;

  const projectScopeKeys = revealWidensScope
    ? targetFollowGroup
      ? [targetFollowGroup.projectKey]
      : []
    : chosenProjectScopeKeys;
  const scopedProjectGroups = revealWidensScope
    ? targetFollowGroup
      ? [targetFollowGroup]
      : []
    : chosenProjectGroups;
  const scopedProjectKeys = revealWidensScope
    ? targetFollowGroup
      ? new Set(
          targetFollowGroup.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
        )
      : null
    : chosenScopeProjectKeys;

  // Mirrors Sidebar's reverse follow writeback (projectScopeFollow).
  useEffect(() => {
    if (!revealWidensScope) return;
    onReverseFollow?.();
    setPersistedProjectScopeKeys(targetFollowGroup ? [targetFollowGroup.projectKey] : []);
  }, [onReverseFollow, revealWidensScope, setPersistedProjectScopeKeys, targetFollowGroup]);

  const activeThreads = threads
    .filter((thread) => {
      if (thread.archivedAt !== null) return false;
      if (scopedProjectKeys === null) return true;
      return scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`);
    })
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));

  const navigateToThread = (threadRef: ScopedThreadRef) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: threadRef.environmentId, threadId: threadRef.threadId },
    });

  const navigateToDraft = (draftId: DraftId) => {
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  useK3ProjectLastThreadSync(k3ProjectLastThread, {
    routeTarget,
    routeThreadRef,
    routeRowThreadKey,
    routeDraftThread,
    routeDraftRedirect,
    routeRevealKey,
    threads,
    scopeGroups,
    projectScopeKeys,
    scopedProjectGroups,
    activeThreads,
    pinnedThreads: [],
    workingThreads: [],
    navigateToThread,
    navigateToDraft,
    handleNewThread,
    resolveNewDraftProjectRef: (group) => scopeProjectRef(group.environmentId, group.id),
  });

  const toggleProjectScopeKey = (key: string) => {
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    );
  };

  return (
    <div className="flex h-screen w-full gap-4 p-4">
      <div className="w-72 space-y-3">
        <SidebarProjectScopeMenu
          scopeGroups={scopeGroups}
          scopedProjectGroups={scopedProjectGroups}
          projectScopeKeys={projectScopeKeys}
          showProjectEnvironments
          primaryEnvironmentId={ENV_LOCAL}
          environmentMachineById={new Map()}
          keybindings={[]}
          onSetProjectScopeKeys={setProjectScopeKeys}
          onToggleProjectScopeKey={toggleProjectScopeKey}
          onOpenProjectSettings={() => {}}
          onOpenAddProject={() => {}}
        />
        <div data-testid="active-scope">{projectScopeKeys.join(",") || "ALL"}</div>
        <ul>
          {activeThreads.map((thread) => (
            <li key={`${thread.environmentId}:${thread.id}`}>
              <button
                type="button"
                onClick={() =>
                  void navigateToThread(scopeThreadRef(thread.environmentId, thread.id))
                }
              >
                {thread.title}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div data-testid="main-outlet">
        <Outlet />
      </div>
    </div>
  );
}

function ThreadRouteView() {
  const params = useParams({ strict: false });
  return (
    <div data-testid="route-thread">{`${params.environmentId ?? ""}:${params.threadId ?? ""}`}</div>
  );
}

function DraftRouteView() {
  const params = useParams({ strict: false });
  return <div data-testid="route-draft">{`draft:${params.draftId ?? ""}`}</div>;
}

function createHarnessRouter(initialEntry: string, props: HarnessProps) {
  const rootRoute = createRootRoute({
    component: () => (
      <SidebarProvider>
        <K3ProjectSwitchHarness {...props} />
      </SidebarProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="route-index">index</div>,
  });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: ThreadRouteView,
  });
  const draftRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/draft/$draftId",
    component: DraftRouteView,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, threadRoute, draftRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    disableGlobalCatchBoundary: true,
  });
}

async function selectProjectFromPicker(name: string, options?: { shift?: boolean }) {
  const trigger = page.getByRole("combobox");
  await userEvent.click(trigger);
  const option = page.getByRole("option", { name: new RegExp(name) }).first();
  await expect.element(option).toBeVisible();
  if (options?.shift) {
    await userEvent.click(option, { modifiers: ["Shift"] });
    await userEvent.keyboard("{Escape}");
  } else {
    await userEvent.click(option);
  }
}

function registerCleanups(stack: DisposableStack) {
  stack.defer(() => {
    resetK3ProjectLastThreadStorage();
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
    });
  });
}

describe("K3 project-last-thread browser flows", () => {
  it("restores last chat on A -> B -> A, falls back to inbox top when invalid, preserves drafts, and skips All/Multi", async () => {
    using stack = new DisposableStack();
    registerCleanups(stack);

    const projA = makeProject("proj-a", "Alpha");
    const projB = makeProject("proj-b", "Beta");
    const projC = makeProject("proj-c", "EmptyGamma");

    const threadA1 = makeThread("a-1", projA.id, "Alpha Older", {
      updatedAt: "2026-12-19T08:00:00.000Z",
    });
    const threadA2 = makeThread("a-2", projA.id, "Alpha Active", {
      updatedAt: "2026-12-19T09:00:00.000Z",
    });
    const threadB1 = makeThread("b-1", projB.id, "Beta Top", {
      updatedAt: "2026-12-19T11:00:00.000Z",
    });
    const threadB2 = makeThread("b-2", projB.id, "Beta Second", {
      updatedAt: "2026-12-19T10:00:00.000Z",
    });

    const routeReveal: SidebarRouteReveal = { observedKey: null, pendingKey: null };
    let draftCounter = 0;
    let routerRef: ReturnType<typeof createHarnessRouter> | null = null;
    const handleNewThread = vi.fn(async (projectRef: ScopedProjectRef) => {
      draftCounter += 1;
      const draftId = DraftId.make(`draft-${draftCounter}`);
      const threadId = ThreadId.make(`draft-thread-${draftCounter}`);
      useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
        threadId,
        createdAt: "2026-12-19T12:00:00.000Z",
      });
      await routerRef!.navigate({ to: "/draft/$draftId", params: { draftId } });
      return { draftId, threadId };
    });

    const router = createHarnessRouter("/local/a-2", {
      projects: [projA, projB, projC],
      threads: [threadA1, threadA2, threadB1, threadB2],
      routeReveal,
      handleNewThread,
    });
    routerRef = router;

    const projectGroups = buildSnapshots([projA, projB, projC]);
    const alphaScopeKey = projectGroups.find((g) => g.id === projA.id)!.projectKey;
    const betaScopeKey = projectGroups.find((g) => g.id === projB.id)!.projectKey;
    useUiStateStore.getState().setSidebarProjectScopeKeys([alphaScopeKey]);

    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByTestId("route-thread")).toHaveTextContent("local:a-2");

    // 1. A -> B: Beta has no remembered chat yet -> opens inbox top (b-1).
    await selectProjectFromPicker("Beta");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/b-1");
    });

    // Click Beta Second (b-2) inside Beta so Beta remembers b-2.
    await userEvent.click(screen.getByRole("button", { name: "Beta Second" }));
    await expect.element(screen.getByTestId("route-thread")).toHaveTextContent("local:b-2");

    // 2. B -> A: Alpha remembers a-2 -> restores a-2!
    await selectProjectFromPicker("Alpha");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/a-2");
    });

    // 3. A -> B: Beta remembers b-2 -> restores b-2!
    await selectProjectFromPicker("Beta");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/b-2");
    });

    // 4. All projects -> no navigation.
    await selectProjectFromPicker("All projects");
    await expect.element(screen.getByTestId("active-scope")).toHaveTextContent("ALL");
    expect(router.state.location.pathname).toBe("/local/b-2");

    // 5. Alpha then Shift-select Beta (multi-project) -> no navigation away from a-2.
    await selectProjectFromPicker("Alpha");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/a-2");
    });
    await selectProjectFromPicker("Beta", { shift: true });
    await vi.waitFor(() => {
      expect(useUiStateStore.getState().sidebarProjectScopeKeys.length).toBe(2);
    });
    expect(router.state.location.pathname).toBe("/local/a-2");

    // 6. Empty project -> opens new draft for projC.
    await selectProjectFromPicker("EmptyGamma");
    await vi.waitFor(() => {
      expect(handleNewThread).toHaveBeenCalledTimes(1);
      expect(handleNewThread).toHaveBeenCalledWith({
        environmentId: ENV_LOCAL,
        projectId: projC.id,
      });
      expect(router.state.location.pathname).toBe("/draft/draft-1");
    });

    // 7. Type into draft-1, switch C -> A -> C: draft-1 and its text stay intact without creating a new draft.
    await act(() => {
      useComposerDraftStore.getState().setPrompt(DraftId.make("draft-1"), "Keep this draft text");
    });
    await selectProjectFromPicker("Alpha");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/a-2");
    });
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[DraftId.make("draft-1")]?.prompt,
    ).toBe("Keep this draft text");
    await selectProjectFromPicker("EmptyGamma");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/draft/draft-1");
    });
    expect(handleNewThread).toHaveBeenCalledTimes(1);
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[DraftId.make("draft-1")]?.prompt,
    ).toBe("Keep this draft text");

    // 8. Invalidate Beta's remembered thread -> switching to Beta falls back to inbox top (b-1).
    await selectProjectFromPicker("Alpha");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/a-2");
    });
    rememberProjectChat(betaScopeKey, {
      kind: "thread",
      environmentId: ENV_LOCAL,
      threadId: "deleted-thread-id",
      projectId: projB.id,
      recordedAt: "2026-12-19T12:10:00.000Z",
    });
    await selectProjectFromPicker("Beta");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/b-1");
    });
  });

  it("prevents rapid-switch races, async new-draft hijacking, reverse-follow loops, and cross-environment confusion", async () => {
    using stack = new DisposableStack();
    registerCleanups(stack);

    const projLocal = makeProject("shared-id", "LocalApp", ENV_LOCAL);
    const projRemote = makeProject("shared-id", "RemoteApp", ENV_REMOTE);
    const projEmpty = makeProject("empty-id", "EmptySlow", ENV_LOCAL);

    const threadLocal = makeThread("same-thread", projLocal.id, "Local Thread", {
      environmentId: ENV_LOCAL,
    });
    const threadRemote = makeThread("same-thread", projRemote.id, "Remote Thread", {
      environmentId: ENV_REMOTE,
    });

    const routeReveal: SidebarRouteReveal = { observedKey: null, pendingKey: null };
    let resolveSlowDraft!: (value: { draftId: DraftId; threadId: ThreadId } | null) => void;
    const handleNewThread = vi.fn(
      () =>
        new Promise<{ draftId: DraftId; threadId: ThreadId } | null>((resolve) => {
          resolveSlowDraft = resolve;
        }),
    );

    const onReverseFollow = vi.fn();
    const router = createHarnessRouter("/local/same-thread", {
      projects: [projLocal, projRemote, projEmpty],
      threads: [threadLocal, threadRemote],
      routeReveal,
      handleNewThread,
      onReverseFollow,
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByTestId("route-thread")).toHaveTextContent("local:same-thread");

    // 1. Cross-environment isolation: selecting RemoteApp opens remote:same-thread.
    await selectProjectFromPicker("RemoteApp");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/remote/same-thread");
    });

    // 2. Rapid switch: RemoteApp -> EmptySlow (slow async draft) -> immediately LocalApp!
    await selectProjectFromPicker("EmptySlow");
    await vi.waitFor(() => {
      expect(handleNewThread).toHaveBeenCalledTimes(1);
    });
    await selectProjectFromPicker("LocalApp");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/same-thread");
    });

    // Stale slow draft resolves late and briefly moves router -> reconciled cleanly back to LocalApp.
    const staleDraftId = DraftId.make("stale-empty-draft");
    await act(async () => {
      await router.navigate({ to: "/draft/$draftId", params: { draftId: staleDraftId } });
      resolveSlowDraft({ draftId: staleDraftId, threadId: ThreadId.make("stale-thread") });
    });

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/local/same-thread");
    });

    // 3. Reverse follow (external navigation to RemoteApp while scoped to LocalApp) follows once without looping.
    const beforeFollowCount = onReverseFollow.mock.calls.length;
    await act(async () => {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENV_REMOTE, threadId: threadRemote.id },
      });
    });
    await expect
      .element(screen.getByTestId("route-thread"))
      .toHaveTextContent("remote:same-thread");
    await vi.waitFor(() => {
      expect(onReverseFollow.mock.calls.length).toBe(beforeFollowCount + 1);
    });
    expect(router.state.location.pathname).toBe("/remote/same-thread");
  });
});
