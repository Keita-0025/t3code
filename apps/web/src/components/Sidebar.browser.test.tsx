import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import { useEnvironmentIdentities } from "../state/environments";
import { useEnvironmentScopeDenied } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";
import { K3_SIDEBAR_INBOX_EXPANDED_KEY, setK3SidebarInboxEnabled } from "../k3/sidebarInbox/config";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
    { key: "mod+shift+]", command: "thread.next" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function setScopedLocalStorageValue(
  stack: DisposableStack,
  key: string,
  value: string | null,
): void {
  const previous = window.localStorage.getItem(key);
  if (value === null) window.localStorage.removeItem(key);
  else window.localStorage.setItem(key, value);
  stack.defer(() => {
    if (previous === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, previous);
  });
}

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    setK3SidebarInboxEnabled(false);
    stack.defer(() => setK3SidebarInboxEnabled(true));
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);
    await expect
      .element(screen.getByTestId("k3-sidebar-scope-header-label"))
      .toHaveTextContent("project-095");

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    const projectList = page.getByRole("listbox");
    await expect.element(projectList.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(projectList.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(projectList.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect
      .element(screen.getByTestId("k3-sidebar-scope-header-label"))
      .toHaveTextContent("project-095, project-096");
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    setK3SidebarInboxEnabled(false);
    stack.defer(() => setK3SidebarInboxEnabled(true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    setK3SidebarInboxEnabled(false);
    stack.defer(() => setK3SidebarInboxEnabled(true));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, serverConfig],
        [remoteId, serverConfig],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    setK3SidebarInboxEnabled(false);
    stack.defer(() => setK3SidebarInboxEnabled(true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });
});

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, "t3code:sidebar:collapsed-groups", null);
    setScopedLocalStorageValue(stack, "t3code:sidebar:snoozed-expanded", "true");
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [proj.environmentId, { environment: { environmentId: proj.environmentId } } as never],
      ]),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("K3 sidebar inbox integration on real Sidebar", () => {
  it("isolates K3SidebarInboxRow renders when switching inbox threads or toggling terminal with inbox enabled", async () => {
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    setK3SidebarInboxEnabled(true);
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("inbox-iso");
    const threads = Array.from({ length: 12 }, (_, index) =>
      makeThreadFixture({
        environmentId: EnvironmentId.make("local"),
        id: ThreadId.make(`inbox-${index}`),
        projectId: activeProject.id,
        title: `Inbox ${index}`,
        createdAt: `2026-01-01T00:${String(index).padStart(2, "0")}:00.000Z`,
        updatedAt: `2026-01-01T00:${String(index).padStart(2, "0")}:00.000Z`,
        lastVisitedAt: `2026-01-01T00:${String(20 - index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const keys = threads.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/inbox-0"] }),
      disableGlobalCatchBoundary: true,
    });

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      { router: false },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");

    using _timers = fakeTimers();
    const inboxRowRenderCount = () => vi.mocked(useEnvironmentScopeDenied).mock.calls.length;
    const beforeSwitch = inboxRowRenderCount();
    await userEvent.click(screen.getByText("Inbox 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    // Across 12 inbox rows, only the hovered/activated/deactivated rows may re-render (<= 3, never 12).
    expect(
      inboxRowRenderCount() - beforeSwitch,
      "unaffected inbox rows re-rendered on thread switch",
    ).toBeLessThanOrEqual(3);

    const beforeQuickMod = inboxRowRenderCount();
    const terminalTarget = scopeThreadRef(threads[1]!.environmentId, threads[1]!.id);
    useTerminalUiStateStore.getState().setTerminalOpen(terminalTarget, false);
    const modKey = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modKey}>}j{/${modKey}}`);
    expect(inboxRowRenderCount() - beforeQuickMod, "inbox rows re-rendered on quick Mod+J").toBe(0);
  });

  it("defaults inbox, Working, and Settled to collapsed when unsaved, restores saved state, and handles collapsed inbox navigation and selection cleanup on real Sidebar", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, null);
    setScopedLocalStorageValue(stack, "t3code:sidebar:working-expanded", null);
    setScopedLocalStorageValue(stack, "t3code:sidebar:settled-expanded", null);
    setK3SidebarInboxEnabled(true);
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true });

    const proj = project("inbox-nav");
    const pinnedThread = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("pinned-0"),
      projectId: proj.id,
      title: "Pinned Zero",
      pinnedAt: "2026-01-01T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const activeA = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("active-0"),
      projectId: proj.id,
      title: "Active Zero",
      group: { id: "g1" as never, name: "Group One" },
    });
    const activeB = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("active-1"),
      projectId: proj.id,
      title: "Active One",
    });
    const workingThread = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("working-0"),
      projectId: proj.id,
      title: "Working Zero",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-w"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-w"),
        status: "running",
        requestedAt: "2026-01-01T00:00:00.000Z",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const settledThread = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("settled-0"),
      projectId: proj.id,
      title: "Settled Zero",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const activeAKey = scopedThreadKey(scopeThreadRef(activeA.environmentId, activeA.id));
    const activeBKey = scopedThreadKey(scopeThreadRef(activeB.environmentId, activeB.id));
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pinnedThread,
      activeA,
      activeB,
      workingThread,
      settledThread,
    ]);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          proj.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    const createSidebarRouter = () => {
      const root = createRootRoute({
        component: () => (
          <SidebarProvider>
            <div style={{ height: "600px", width: "256px", overflowY: "auto" }}>
              <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
            </div>
          </SidebarProvider>
        ),
      });
      return createRouter({
        routeTree: root.addChildren([
          createRoute({ getParentRoute: () => root, path: "/" }),
          createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
        ]),
        history: createMemoryHistory({ initialEntries: ["/local/active-1"] }),
        disableGlobalCatchBoundary: true,
      });
    };

    const router = createSidebarRouter();
    {
      await using screen = await render(
        <I18nProvider>
          <RouterProvider router={router} />
        </I18nProvider>,
        { router: false },
      );

      // With no saved values, inbox, Working, and Settled all start collapsed
      const header = screen.getByTestId("k3-sidebar-inbox-header");
      const toggle = screen.getByTestId("k3-sidebar-inbox-toggle").element() as HTMLElement;
      const workingToggle = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-row="shelf:working"]',
      )!;
      const settledToggle = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-row="shelf:settled"]',
      )!;
      await expect.element(header).toHaveAttribute("data-k3-inbox-closed", "true");
      await expect.element(page.elementLocator(toggle)).toHaveAttribute("aria-expanded", "false");
      await expect
        .element(page.elementLocator(workingToggle))
        .toHaveAttribute("aria-expanded", "false");
      await expect
        .element(page.elementLocator(settledToggle))
        .toHaveAttribute("aria-expanded", "false");
      expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]').length).toBe(
        0,
      );

      // Manual expand opens inbox and persists saved state; ArrowRight enters Active group
      await userEvent.click(page.elementLocator(toggle));
      await expect.element(header).toHaveAttribute("data-k3-inbox-closed", "false");
      await expect.element(page.elementLocator(toggle)).toHaveAttribute("aria-expanded", "true");
      expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("true");
      toggle.focus();
      await userEvent.keyboard("{ArrowRight}");
      expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe("group:active:g1");

      // Collapsing inbox clears hidden Active multi-selection and keeps prev/next working from hidden open route
      await act(() => {
        useThreadSelectionStore.setState({
          selectedThreadKeys: new Set([activeAKey, activeBKey]),
          anchorThreadKey: activeAKey,
        });
      });
      await userEvent.click(page.elementLocator(workingToggle));
      await expect
        .element(page.elementLocator(workingToggle))
        .toHaveAttribute("aria-expanded", "true");
      expect(window.localStorage.getItem("t3code:sidebar:working-expanded")).toBe("true");

      await userEvent.click(page.elementLocator(toggle));
      await expect.element(page.elementLocator(toggle)).toHaveAttribute("aria-expanded", "false");
      expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("false");
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);

      const modKey = isMacPlatform(navigator.platform) ? "Meta" : "Control";
      await userEvent.keyboard(`{${modKey}>}{Shift>}{BracketRight}{/Shift}{/${modKey}}`);
      await vi.waitFor(() => expect(router.state.location.pathname).toBe("/local/working-0"));

      await act(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: "local", threadId: "active-1" },
        }),
      );
      await userEvent.keyboard(`{${modKey}>}{Shift>}{BracketLeft}{/Shift}{/${modKey}}`);
      await vi.waitFor(() => expect(router.state.location.pathname).toBe("/local/pinned-0"));

      // Re-open inbox and collapse Working before remounting to verify saved states restore without launch reset
      await userEvent.click(page.elementLocator(toggle));
      await expect.element(page.elementLocator(toggle)).toHaveAttribute("aria-expanded", "true");
      expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("true");
      await userEvent.click(page.elementLocator(workingToggle));
      await expect
        .element(page.elementLocator(workingToggle))
        .toHaveAttribute("aria-expanded", "false");
      expect(window.localStorage.getItem("t3code:sidebar:working-expanded")).toBe("false");
    }

    {
      await using remounted = await render(
        <I18nProvider>
          <RouterProvider router={createSidebarRouter()} />
        </I18nProvider>,
        { router: false },
      );
      await expect
        .element(remounted.getByTestId("k3-sidebar-inbox-toggle"))
        .toHaveAttribute("aria-expanded", "true");
      await expect
        .element(
          page.elementLocator(
            remounted.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:working"]')!,
          ),
        )
        .toHaveAttribute("aria-expanded", "false");
      await expect
        .element(
          page.elementLocator(
            remounted.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]')!,
          ),
        )
        .toHaveAttribute("aria-expanded", "false");
    }
  });

  it("strictly hides rows in collapsed Working, Inbox, Snoozed, Settled, groups, and project folders even when selected or after status transitions", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "false");
    setScopedLocalStorageValue(stack, "t3code:sidebar:working-expanded", "false");
    setScopedLocalStorageValue(stack, "t3code:sidebar:snoozed-expanded", "false");
    setScopedLocalStorageValue(stack, "t3code:sidebar:settled-expanded", "false");
    setScopedLocalStorageValue(stack, "t3code:sidebar:collapsed-groups", null);
    const previousProjectExpandedById = useUiStateStore.getState().projectExpandedById;
    useUiStateStore.setState({ projectExpandedById: {} });
    stack.defer(() =>
      useUiStateStore.setState({ projectExpandedById: previousProjectExpandedById }),
    );
    setK3SidebarInboxEnabled(true);
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true });

    const proj = project("strict-collapse");
    const makeWorking = (id: string, title: string) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title,
        runtime: {
          status: "running",
          activeRunId: RunId.make(`run-${id}`),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "codex",
          lastError: null,
          updatedAt: "2026-01-01T00:05:00.000Z",
        },
        latestRun: {
          runId: RunId.make(`run-${id}`),
          status: "running",
          requestedAt: "2026-01-01T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:00.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
      });

    const pinned = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("pinned-strict"),
      projectId: proj.id,
      title: "Pinned Strict",
      pinnedAt: "2026-01-01T00:00:00.000Z",
      pinOrderKey: "a",
    });
    const inboxGroupedA = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("inbox-g-1"),
      projectId: proj.id,
      title: "Grouped Inbox 1",
      group: { id: "g-strict" as never, name: "Strict Group" },
    });
    const inboxGroupedB = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("inbox-g-2"),
      projectId: proj.id,
      title: "Grouped Inbox 2",
      group: { id: "g-strict" as never, name: "Strict Group" },
    });
    const workingThreads = Array.from({ length: 5 }, (_, index) =>
      makeWorking(`working-${index + 1}`, `Working ${index + 1}`),
    );
    const snoozed = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("snoozed-strict"),
      projectId: proj.id,
      title: "Snoozed Strict",
      snoozedAt: "2026-01-01T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    const settled = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("settled-strict"),
      projectId: proj.id,
      title: "Settled Strict",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });

    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());

    let currentThreads: EnvironmentThreadShell[] = [
      pinned,
      inboxGroupedA,
      inboxGroupedB,
      ...workingThreads,
      snoozed,
      settled,
    ];
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockImplementation(() => currentThreads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          proj.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    let setThreadsVersion: React.Dispatch<React.SetStateAction<number>> | null = null;
    const root = createRootRoute({
      component: () => {
        const [, setVersion] = useState(0);
        setThreadsVersion = setVersion;
        return (
          <SidebarProvider>
            <div style={{ height: "640px", width: "280px", overflowY: "auto" }}>
              <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
            </div>
          </SidebarProvider>
        );
      },
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/working-2"] }),
      disableGlobalCatchBoundary: true,
    });

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // Router is supplied directly above to exercise real route-to-sidebar synchronization.
        router: false,
      },
    );

    const sectionRows = (section: string) =>
      screen.container.querySelectorAll(`li[data-thread-item][data-sidebar-section="${section}"]`);
    const workingToggle = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:working"]',
    )!;
    const snoozedToggle = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:snoozed"]',
    )!;
    const settledToggle = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    const inboxToggle = screen.getByTestId("k3-sidebar-inbox-toggle").element() as HTMLElement;

    // 1. Working has 5 items and is collapsed while working-2 is selected -> 0 rows rendered, count=5, chevron rotated
    await expect
      .element(page.elementLocator(workingToggle))
      .toHaveAttribute("aria-expanded", "false");
    expect(workingToggle.textContent).toContain("5");
    expect(workingToggle.querySelector("svg")?.getAttribute("class")).toContain("-rotate-90");
    expect(sectionRows("working")).toHaveLength(0);
    expect(sectionRows("active")).toHaveLength(0);
    expect(sectionRows("snoozed")).toHaveLength(0);
    expect(sectionRows("settled")).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/local/working-2");

    // 2. Tree keyboard navigation skips straight across collapsed Working -> Snoozed -> Settled
    workingToggle.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe("shelf:snoozed");
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe("shelf:settled");

    // 3. Global next/previous thread shortcut still works from a selected thread inside collapsed Working
    const modKey = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modKey}>}{Shift>}{BracketLeft}{/Shift}{/${modKey}}`);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/local/pinned-strict"));

    // 4. Selecting a Snoozed or Settled thread keeps those collapsed shelves at 0 rows
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: "snoozed-strict" },
      }),
    );
    expect(sectionRows("snoozed")).toHaveLength(0);
    expect(snoozedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(snoozedToggle.textContent).toContain("1");

    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: "settled-strict" },
      }),
    );
    expect(sectionRows("settled")).toHaveLength(0);
    expect(settledToggle.getAttribute("aria-expanded")).toBe("false");
    expect(settledToggle.textContent).toContain("1");

    // 5. Status transition (selected inbox thread starts working) while Working is collapsed -> stays 0 rows, count=6
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "local", threadId: "inbox-g-1" },
      }),
    );
    await act(() => {
      currentThreads = currentThreads.map((t) =>
        t.id === inboxGroupedA.id ? makeWorking("inbox-g-1", "Grouped Inbox 1") : t,
      );
      setThreadsVersion?.((v) => v + 1);
    });
    expect(workingToggle.getAttribute("aria-expanded")).toBe("false");
    expect(workingToggle.textContent).toContain("6");
    expect(sectionRows("working")).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/local/inbox-g-1");

    // Restore original workingThreads (5 items) and verify expanding Working reveals all 5 items
    await act(() => {
      currentThreads = [pinned, inboxGroupedA, inboxGroupedB, ...workingThreads, snoozed, settled];
      setThreadsVersion?.((v) => v + 1);
    });
    await userEvent.click(page.elementLocator(workingToggle));
    await expect
      .element(page.elementLocator(workingToggle))
      .toHaveAttribute("aria-expanded", "true");
    expect(sectionRows("working")).toHaveLength(5);

    // Multi-select a working row, then collapse Working -> 0 rows and selection cleaned up
    const workingKey = scopedThreadKey(
      scopeThreadRef(workingThreads[0]!.environmentId, workingThreads[0]!.id),
    );
    await act(() => {
      useThreadSelectionStore.setState({
        selectedThreadKeys: new Set([workingKey]),
        anchorThreadKey: workingKey,
      });
    });
    await userEvent.click(page.elementLocator(workingToggle));
    await expect
      .element(page.elementLocator(workingToggle))
      .toHaveAttribute("aria-expanded", "false");
    expect(sectionRows("working")).toHaveLength(0);
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);

    // 6. Collapsing a thread group while one of its members is selected hides all group rows
    await userEvent.click(page.elementLocator(inboxToggle));
    await expect.element(page.elementLocator(inboxToggle)).toHaveAttribute("aria-expanded", "true");
    const groupHeading = screen.container.querySelector<HTMLButtonElement>(
      'button[data-sidebar-row="group:active:g-strict"]',
    )!;
    expect(sectionRows("active")).toHaveLength(2);
    await userEvent.click(page.elementLocator(groupHeading));
    await expect
      .element(page.elementLocator(groupHeading))
      .toHaveAttribute("aria-expanded", "false");
    expect(sectionRows("active")).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/local/inbox-g-1");

    // 7. Boring-mode project folder collapse hides all rows including selected thread and shows full count
    await act(() => {
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: true,
        sidebarWorkingShelfEnabled: false,
      });
      setThreadsVersion?.((v) => v + 1);
    });
    const folderButton = screen.container.querySelector<HTMLButtonElement>(
      'button[data-sidebar-row^="folder:"]',
    )!;
    await expect
      .element(page.elementLocator(folderButton))
      .toHaveAttribute("aria-expanded", "true");
    await userEvent.click(page.elementLocator(folderButton));
    await expect
      .element(page.elementLocator(folderButton))
      .toHaveAttribute("aria-expanded", "false");
    expect(sectionRows("active")).toHaveLength(0);
    expect(folderButton.textContent).toContain("7");
    expect(router.state.location.pathname).toBe("/local/inbox-g-1");
  });

  it("windows 1000 Active inbox threads in real Sidebar to keep mounted DOM rows bounded", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, null);
    setK3SidebarInboxEnabled(true);
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const proj = project("inbox-1000");
    const manyThreads = Array.from({ length: 1000 }, (_, i) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(`mass-${i}`),
        projectId: proj.id,
        title: `Mass thread ${i}`,
        createdAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
        updatedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
        lastVisitedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
      }),
    );

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue(manyThreads);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          proj.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div style={{ height: "600px", width: "256px", overflowY: "auto" }}>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-total-count"))
      .toHaveTextContent("1000");
    const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]').length).toBe(
      0,
    );

    await userEvent.click(toggle);
    const mountedCount = screen.container.querySelectorAll(
      '[data-testid="k3-sidebar-inbox-row"]',
    ).length;
    expect(mountedCount).toBeGreaterThan(0);
    expect(mountedCount).toBeLessThan(65);
    expect(screen.container.querySelector('[data-k3-inbox-spacer="bottom"]')).not.toBeNull();

    await userEvent.click(toggle);
    expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]').length).toBe(
      0,
    );
    await userEvent.click(toggle);
    const remountedCount = screen.container.querySelectorAll(
      '[data-testid="k3-sidebar-inbox-row"]',
    ).length;
    expect(remountedCount).toBeGreaterThan(0);
    expect(remountedCount).toBeLessThan(65);
  });

  it("anchors windowed ungrouped rows after a tall Active group (>600px) and recalculates when the group collapses", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    setScopedLocalStorageValue(stack, "t3code:sidebar:collapsed-groups", null);
    setK3SidebarInboxEnabled(true);
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => {
      style.remove();
    });
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const proj = project("inbox-tall-group");
    const groupThreads = Array.from({ length: 16 }, (_, i) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(`grp-${i}`),
        projectId: proj.id,
        title: `Grouped item ${i}`,
        group: { id: "g-tall" as never, name: "Tall Active Group" },
        lastVisitedAt: new Date(Date.parse("2026-01-01T00:59:00.000Z") - i * 1000).toISOString(),
      }),
    );
    const ungroupedThreads = Array.from({ length: 100 }, (_, i) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(`ungrouped-${i}`),
        projectId: proj.id,
        title: `Ungrouped thread ${i}`,
        createdAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
        updatedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
        // Reverse so ungrouped-0 is most recently viewed (first ungrouped item)
        lastVisitedAt: new Date(Date.parse("2026-01-01T00:50:00.000Z") - i * 1000).toISOString(),
      }),
    );

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...groupThreads, ...ungroupedThreads]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          proj.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    await using screen = await render(
      <SidebarProvider className="!min-h-0 h-[600px] w-64">
        <div
          style={{
            height: "600px",
            width: "256px",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const firstKey = scopedThreadKey(
      scopeThreadRef(ungroupedThreads[0]!.environmentId, ungroupedThreads[0]!.id),
    );
    const deeperKey = scopedThreadKey(
      scopeThreadRef(ungroupedThreads[30]!.environmentId, ungroupedThreads[30]!.id),
    );
    const scroller = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    expect(scroller).not.toBeNull();
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    const firstRowBefore = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${firstKey}"]`,
    )!;
    expect(firstRowBefore).not.toBeNull();
    const ungroupedStartOffset =
      firstRowBefore.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    // Confirm the expanded group pushes ungrouped-0 past 600px (> 400px overscan).
    expect(ungroupedStartOffset).toBeGreaterThanOrEqual(600);

    // Scroll deep into ungrouped items so top spacer mounts, then scroll back to the exact
    // 1st ungrouped item and verify ungrouped-0 re-mounts with no blank topSpacer gap.
    scroller.scrollTop = ungroupedStartOffset + 1200;
    scroller.dispatchEvent(new Event("scroll"));
    await expect
      .poll(() => screen.container.querySelector('[data-k3-inbox-spacer="top"]') !== null)
      .toBe(true);

    scroller.scrollTop = ungroupedStartOffset;
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(600);
    scroller.dispatchEvent(new Event("scroll"));
    await expect
      .poll(() => screen.container.querySelector(`[data-sidebar-row="${firstKey}"]`) !== null)
      .toBe(true);
    expect(screen.container.querySelector('[data-k3-inbox-spacer="top"]')).toBeNull();
    expect(screen.container.querySelector(`[data-sidebar-row="${deeperKey}"]`)).toBeNull();

    // Collapse the tall group while scrolled at ~ungroupedStartOffset -> list resize recalculates
    // immediately so a top spacer appears and deeperKey (previously offscreen) mounts.
    const groupHeading = screen.container.querySelector<HTMLButtonElement>(
      'button[data-sidebar-row="group:active:g-tall"]',
    )!;
    await act(() => groupHeading.click());
    await expect
      .element(page.elementLocator(groupHeading))
      .toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(() => screen.container.querySelector('[data-k3-inbox-spacer="top"]') !== null)
      .toBe(true);
    expect(screen.container.querySelector(`[data-sidebar-row="${deeperKey}"]`)).not.toBeNull();

    // Re-expanding the tall group while scrolled at the same offset recalculates back so ungrouped-0 reappears with no blank gap.
    await act(() => groupHeading.click());
    await expect
      .element(page.elementLocator(groupHeading))
      .toHaveAttribute("aria-expanded", "true");
    await expect
      .poll(() => screen.container.querySelector(`[data-sidebar-row="${firstKey}"]`) !== null)
      .toBe(true);
    expect(screen.container.querySelector('[data-k3-inbox-spacer="top"]')).toBeNull();
  });

  it("unifies Inbox, Working (running/waiting), and Settled shelves with aligned 10px sheen frames, 36px headers, 41px rows, bottom alignment, legacy Custom CSS protection, and bottom-row scroll reachability", async () => {
    using stack = new DisposableStack();
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    setScopedLocalStorageValue(stack, "t3code:sidebar:working-expanded", "true");
    setScopedLocalStorageValue(stack, "t3code:sidebar:settled-expanded", "true");
    setK3SidebarInboxEnabled(true);

    const style = document.createElement("style");
    style.textContent = `
      ${appCss}
      li[data-sidebar-section],
      li[data-testid="sidebar-working-header"],
      li[data-testid="sidebar-settled-header"] {
        background: rgb(255, 0, 255);
        box-shadow: 0 4px 14px rgb(0, 0, 0);
        margin: 14px;
      }
    `;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true });

    const proj = project("shelves-unified");
    const inboxThread = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("inbox-main"),
      projectId: proj.id,
      title: "受信箱のアクティブ会話タイトル（長文省略確認用）",
      lastVisitedAt: "2026-01-01T00:50:00.000Z",
    });
    const workingRunning = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("working-run"),
      projectId: proj.id,
      title: "実行中のワーキング会話",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-w1"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-01-01T00:58:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-w1"),
        status: "running",
        requestedAt: "2026-01-01T00:57:00.000Z",
        startedAt: "2026-01-01T00:57:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const workingWaiting = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("working-wait"),
      projectId: proj.id,
      title: "バックグラウンド待機中の会話",
      latestRun: {
        runId: RunId.make("run-w2"),
        status: "completed",
        requestedAt: "2026-01-01T00:50:00.000Z",
        startedAt: "2026-01-01T00:50:00.000Z",
        completedAt: "2026-01-01T00:55:00.000Z",
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [
        {
          taskId: "bg-wait-1",
          kind: "subagent",
          description: "waiting on child",
        },
      ],
    });
    const settledThreads = Array.from({ length: 12 }, (_, idx) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(`settled-${idx}`),
        projectId: proj.id,
        title: `完了済みの会話 ${idx}`,
        settledOverride: "settled",
        settledAt: new Date(Date.parse("2026-01-01T00:40:00.000Z") - idx * 60_000).toISOString(),
      }),
    );

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      inboxThread,
      workingRunning,
      workingWaiting,
      ...settledThreads,
    ]);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          proj.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider className="!min-h-0 h-[560px] w-64">
          <div className="dark flex h-[560px] w-64 flex-col overflow-hidden bg-sidebar text-sidebar-foreground">
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </div>
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/inbox-main"] }),
      disableGlobalCatchBoundary: true,
    });

    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      { router: false },
    );

    const inboxShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="inbox"]')!;
    const workingShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="working"]')!;
    const settledShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="settled"]')!;
    expect(inboxShelf).not.toBeNull();
    expect(workingShelf).not.toBeNull();
    expect(settledShelf).not.toBeNull();

    // All 3 shelves align horizontally with identical width, 10px rounded 1px static sheen frame
    const inboxRect = inboxShelf.getBoundingClientRect();
    const workingRect = workingShelf.getBoundingClientRect();
    const settledRect = settledShelf.getBoundingClientRect();
    expect(Math.abs(inboxRect.left - workingRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(inboxRect.left - settledRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(inboxRect.width - workingRect.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(inboxRect.width - settledRect.width)).toBeLessThanOrEqual(1);
    expect(getComputedStyle(inboxShelf).borderRadius).toBe("10px");
    expect(getComputedStyle(workingShelf).borderRadius).toBe("10px");
    expect(getComputedStyle(settledShelf).borderRadius).toBe("10px");
    expect(getComputedStyle(workingShelf).backgroundImage).toContain("linear-gradient(118deg");
    expect(Math.round(settledRect.top - workingRect.bottom)).toBe(10);

    // Drop placeholders stay directly above their shelf body rows in monotone DOM order
    const activePlaceholder = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-placeholder"]',
    )!;
    const settledPlaceholder = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-settled-placeholder"]',
    )!;
    expect(inboxShelf.contains(activePlaceholder)).toBe(true);
    expect(settledShelf.contains(settledPlaceholder)).toBe(true);
    expect(
      Boolean(
        activePlaceholder.compareDocumentPosition(
          screen.container.querySelector('[data-testid="k3-sidebar-inbox-row"]')!,
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      Boolean(
        settledPlaceholder.compareDocumentPosition(
          screen.container.querySelector('[data-testid="k3-sidebar-settled-row"]')!,
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Unified 36px headers and 41px single-line rows across all 3 shelves
    const workingToggle = screen.getByTestId("sidebar-working-shelf-toggle").element();
    const settledToggle = screen.getByTestId("sidebar-settled-shelf-toggle").element();
    expect(Math.round(workingToggle.getBoundingClientRect().height)).toBe(36);
    expect(Math.round(settledToggle.getBoundingClientRect().height)).toBe(36);

    const inboxRow = screen.container.querySelector<HTMLElement>(
      '[data-testid="k3-sidebar-inbox-row"]',
    )!;
    const workingRows = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-working-row"]'),
    );
    const settledRows = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-settled-row"]'),
    );
    expect(Math.round(inboxRow.getBoundingClientRect().height)).toBe(41);
    expect(workingRows.length).toBe(2);
    expect(Math.round(workingRows[0]!.getBoundingClientRect().height)).toBe(41);
    expect(settledRows.length).toBeGreaterThan(0);
    expect(Math.round(settledRows[0]!.getBoundingClientRect().height)).toBe(41);

    // Working shelf shows running (green dot + sr-only label + elapsed) and waiting (yellow dot + 待機中)
    const waitingRow = screen.container.querySelector<HTMLElement>(
      '[data-k3-working-state="waiting"] [data-testid="k3-sidebar-working-row"]',
    )!;
    const runningRow = screen.container.querySelector<HTMLElement>(
      '[data-k3-working-state="running"] [data-testid="k3-sidebar-working-row"]',
    )!;
    expect(waitingRow).not.toBeNull();
    expect(runningRow).not.toBeNull();
    expect(waitingRow.querySelector('[data-k3-working-dot="waiting"]')).not.toBeNull();
    expect(waitingRow.textContent).toContain("待機中");
    expect(runningRow.querySelector('[data-k3-working-dot="running"]')).not.toBeNull();
    expect(runningRow.textContent).toContain("実行中");

    // Legacy Custom CSS on li[data-sidebar-section] must not bleed shadow or magenta background into shelf rows
    const workingRowLi = workingRows[0]!.closest("li")!;
    expect(getComputedStyle(workingRowLi).boxShadow).toBe("none");
    expect(getComputedStyle(workingRowLi).backgroundColor).toBe("rgba(0, 0, 0, 0)");

    // Active row uses 6px rounded highlight; inactive Working row stays transparent; selection ring survives legacy CSS reset
    expect(getComputedStyle(inboxRow).borderRadius).toBe("6px");
    expect(getComputedStyle(inboxRow).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(workingRows[0]!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    await act(() => {
      useThreadSelectionStore.setState({
        selectedThreadKeys: new Set([runningRow.dataset.sidebarRow!]),
        anchorThreadKey: runningRow.dataset.sidebarRow!,
      });
    });
    expect(getComputedStyle(runningRow).boxShadow).not.toBe("none");
    await act(() => {
      useThreadSelectionStore.getState().clearSelection();
    });

    // Collapsing Working keeps identical shelf width and strictly hides all Working rows (including the open route)
    const widthBeforeCollapse = workingShelf.getBoundingClientRect().width;
    await userEvent.click(page.elementLocator(runningRow));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/local/working-run"));
    await userEvent.click(page.elementLocator(workingToggle));
    expect(
      Math.abs(workingShelf.getBoundingClientRect().width - widthBeforeCollapse),
    ).toBeLessThanOrEqual(1);
    expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-working-row"]').length).toBe(
      0,
    );
    expect(router.state.location.pathname).toBe("/local/working-run");

    // Long Settled list scrolls cleanly and tail row remains clickable
    const tailRow = settledRows.at(-1)!;
    tailRow.scrollIntoView({ block: "end" });
    await userEvent.click(page.elementLocator(tailRow));
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/local/settled-${settledRows.length - 1}`),
    );
  });
});

describe("k3 sidebar scoped empty state", () => {
  function setupScopedSidebarHarness(
    stack: DisposableStack,
    options: {
      readonly projects: readonly Project[];
      readonly threads: readonly EnvironmentThreadShell[];
      readonly scopeKeys: readonly string[];
      readonly k3InboxEnabled: boolean;
    },
  ) {
    setScopedLocalStorageValue(stack, K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    setScopedLocalStorageValue(stack, "t3code:sidebar:settled-expanded", "false");
    setK3SidebarInboxEnabled(options.k3InboxEnabled);
    stack.defer(() => setK3SidebarInboxEnabled(true));

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys(options.scopeKeys);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T01:00");
    vi.mocked(useProjects).mockReturnValue([...options.projects]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...options.threads]);
    vi.mocked(useHandleNewThread).mockReset();
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          EnvironmentId.make("local"),
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    });

    return (
      <SidebarProvider className="!min-h-0 h-[560px] w-64">
        <div className="dark flex h-[560px] w-64 flex-col overflow-hidden bg-sidebar text-sidebar-foreground">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>
    );
  }

  it("hides the redundant empty state block for single and multi project scopes when K3 inbox is enabled and settled threads exist", async () => {
    using stack = new DisposableStack();
    const alpha = project("alpha");
    const beta = project("beta");
    const threads = [
      makeThreadFixture({
        environmentId: alpha.environmentId,
        id: ThreadId.make("alpha-settled-1"),
        projectId: alpha.id,
        title: "Alpha settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:40:00.000Z",
      }),
      makeThreadFixture({
        environmentId: beta.environmentId,
        id: ThreadId.make("beta-settled-1"),
        projectId: beta.id,
        title: "Beta settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:35:00.000Z",
      }),
    ];

    const ui = setupScopedSidebarHarness(stack, {
      projects: [alpha, beta],
      threads,
      scopeKeys: ["local:/projects/alpha"],
      k3InboxEnabled: true,
    });

    await using screen = await render(ui);

    await expect.element(screen.getByTestId("k3-sidebar-scope-header")).toBeVisible();
    await expect
      .element(screen.getByTestId("k3-sidebar-scope-header-label"))
      .toHaveTextContent("alpha");
    await expect.element(screen.getByTestId("k3-sidebar-inbox-header")).toBeVisible();
    await expect.element(screen.getByTestId("k3-sidebar-inbox-empty")).toBeVisible();
    expect(screen.container.querySelector('[data-k3-shelf="settled"]')).not.toBeNull();
    expect(screen.container.textContent).not.toContain("No active threads in alpha");
    expect(screen.container.textContent).not.toContain("Show all projects");

    await act(() => {
      useUiStateStore
        .getState()
        .setSidebarProjectScopeKeys(["local:/projects/alpha", "local:/projects/beta"]);
    });

    await expect
      .element(screen.getByTestId("k3-sidebar-scope-header-label"))
      .toHaveTextContent("alpha, beta");
    await expect.element(screen.getByTestId("k3-sidebar-inbox-header")).toBeVisible();
    expect(screen.container.textContent).not.toContain("No active threads in these projects");
    expect(screen.container.textContent).not.toContain("Show all projects");
  });

  it("keeps the scoped empty state block when K3 inbox is enabled and the scoped project has zero threads including settled", async () => {
    using stack = new DisposableStack();
    const emptyProj = project("empty-proj");
    const otherProj = project("other-proj");
    const otherSettled = makeThreadFixture({
      environmentId: otherProj.environmentId,
      id: ThreadId.make("other-settled-1"),
      projectId: otherProj.id,
      title: "Other project settled thread",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:40:00.000Z",
    });

    const ui = setupScopedSidebarHarness(stack, {
      projects: [emptyProj, otherProj],
      threads: [otherSettled],
      scopeKeys: ["local:/projects/empty-proj"],
      k3InboxEnabled: true,
    });

    await using screen = await render(ui);

    await expect.element(screen.getByTestId("k3-sidebar-scope-header")).toBeVisible();
    await expect.element(screen.getByText("No threads in empty-proj yet")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Show all projects" })).toBeVisible();
    expect(screen.container.querySelector('[data-testid="k3-sidebar-inbox-header"]')).toBeNull();
  });

  it("keeps the scoped empty state block when K3 inbox is disabled and settled threads exist", async () => {
    using stack = new DisposableStack();
    const alpha = project("alpha");
    const settled = makeThreadFixture({
      environmentId: alpha.environmentId,
      id: ThreadId.make("alpha-settled-disabled"),
      projectId: alpha.id,
      title: "Alpha settled thread",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:40:00.000Z",
    });

    const ui = setupScopedSidebarHarness(stack, {
      projects: [alpha],
      threads: [settled],
      scopeKeys: ["local:/projects/alpha"],
      k3InboxEnabled: false,
    });

    await using screen = await render(ui);

    await expect.element(screen.getByText("No active threads in alpha")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Show all projects" })).toBeVisible();
    expect(screen.container.querySelector('[data-testid="k3-sidebar-inbox-header"]')).toBeNull();
  });
});
