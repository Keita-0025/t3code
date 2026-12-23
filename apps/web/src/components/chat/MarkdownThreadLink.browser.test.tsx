import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { openUnloadedThreadLink } from "../../k3/threadLinkPanel/resolveThreadLinkOpen";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import {
  hostRightPanel,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("here"));
const panel = (ref = HERE) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);

const state = vi.hoisted(() => ({
  reply: null as unknown,
  remote: null as unknown,
  cached: null as unknown,
  shells: new Map<string, unknown>(),
  families: new Map<
    string,
    Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>
  >(),
  familyAtomCalls: [] as Array<string>,
  linked: new Map<string, string>(),
  connected: [] as Array<string>,
}));
vi.mock(import("../../state/entities"), () => ({
  useThreadShell: ((ref: { environmentId: string; threadId: string } | null) => {
    if (ref === null) return null;
    const key = `${ref.environmentId}:${ref.threadId}`;
    if (state.shells.has(key)) return state.shells.get(key) ?? null;
    return ref.environmentId === "remote"
      ? state.remote
      : ref.environmentId === "saved-vm"
        ? state.cached
        : null;
  }) as never,
  readThreadShell: ((ref: { environmentId: string; threadId: string }) => {
    const key = `${ref.environmentId}:${ref.threadId}`;
    if (state.shells.has(key)) return state.shells.get(key) ?? null;
    return ref.environmentId === "remote"
      ? state.remote
      : ref.environmentId === "saved-vm"
        ? state.cached
        : null;
  }) as never,
  // oxlint-disable-next-line typescript/no-useless-default-assignment -- mirrors the real useThreadRefs(enabled = true), which callers may call with no argument
  useThreadRefs: (enabled = true) =>
    enabled
      ? [{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("older-thread") }]
      : [],
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
}));
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: {
      ...actual.threadFamilies,
      familyAtom: ((environmentId: EnvironmentId, threadId: ThreadId) => {
        const key = `${environmentId}:${threadId}`;
        state.familyAtomCalls.push(key);
        return (
          state.families.get(key) ??
          Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
            AsyncResult.success({ snapshotSequence: 1, threads: [] }),
          )
        );
      }) as never,
      refresh: () => undefined,
    },
  };
});
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentIdentities: () => [
    { environmentId: EnvironmentId.make("environment"), label: "Here" },
    { environmentId: EnvironmentId.make("remote"), label: "Remote" },
    { environmentId: EnvironmentId.make("saved-vm"), label: "Saved VM" },
  ],
  useConnectedEnvironmentIds: () => state.connected as never,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  useLinkedEnvironments: ((environmentId: string | null) =>
    environmentId === null ? new Map() : state.linked) as never,
}));
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
}));

function makeThreadShell(input: {
  environmentId?: string;
  id: string;
  title: string;
  parentThreadId?: string | null;
  rootThreadId?: string;
  relationshipToParent?: "subagent" | null;
  sideChat?: boolean;
}) {
  const environmentId = EnvironmentId.make(input.environmentId ?? "environment");
  const id = ThreadId.make(input.id);
  const parentThreadId = input.parentThreadId ? ThreadId.make(input.parentThreadId) : null;
  return {
    environmentId,
    id,
    title: input.title,
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make(input.rootThreadId ?? parentThreadId ?? input.id),
      parentThreadId,
      relationshipToParent: input.relationshipToParent ?? null,
      ...(input.sideChat ? { sideChat: true } : {}),
    },
  };
}

const NATIVE_ONLY_GESTURES = [
  ["click", { button: 0, metaKey: true }],
  ["click", { button: 0, ctrlKey: true }],
  ["mousedown", { button: 1 }],
  ["auxclick", { button: 1 }],
  ["keydown", { key: "Enter", metaKey: true }],
  ["keydown", { key: "Enter", ctrlKey: true }],
] as const;
const NATIVE_ONLY_GESTURES_UNPREVENTED = NATIVE_ONLY_GESTURES.map(([type, init]) => ({
  type,
  init,
  defaultPrevented: false,
}));

// Reads defaultPrevented after React's root listener, then cancels so the browser stays on this page.
function dispatchNativeOnlyGestures(element: Element) {
  return NATIVE_ONLY_GESTURES.map(([type, init]) => {
    let defaultPrevented: boolean | null = null;
    const observe = (event: Event) => {
      defaultPrevented = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener(type, observe, { once: true });
    const options = { ...init, bubbles: true, cancelable: true };
    element.dispatchEvent(
      type === "keydown" ? new KeyboardEvent(type, options) : new MouseEvent(type, options),
    );
    document.removeEventListener(type, observe);
    return { type, init, defaultPrevented };
  });
}

function setup() {
  __resetClientSettingsPersistenceForTests();
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  state.reply = reply;
  state.shells = new Map();
  state.families = new Map();
  state.familyAtomCalls = [];
  state.linked = new Map();
  state.cached = null;
  state.connected = ["environment", "remote"];
  useRightPanelStore.setState({ byThreadKey: {} });
  state.remote = {
    environmentId: EnvironmentId.make("remote"),
    id: ThreadId.make("older-thread"),
    title: "Remote thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("older-thread"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  return { reply, registry: AtomRegistry.make() };
}

it.each([{ legacy: false, encoded: false }])(
  "resolves an unloaded thread with its icon and the correct destination, %j",
  async ({ legacy, encoded }) => {
    const { reply, registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const environmentId = EnvironmentId.make("environment");
    const threadId = ThreadId.make(encoded ? "older%2Dthread" : "older-thread");
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          link={{ environmentId: legacy ? null : environmentId, threadId }}
          label={null}
        />
      </RegistryContext>,
    );
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
    await expect
      .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
      .toBeVisible();
    await act(() =>
      registry.set(
        reply,
        AsyncResult.success({
          [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
          ...(encoded
            ? {
                "older-thread": {
                  title: "Decoded essay",
                  projectId: ProjectId.make("essay-project"),
                },
              }
            : {}),
        }),
      ),
    );
    const link = screen.getByRole("link", { name: "Thread, Older essay" });
    await expect.element(link).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
    await link.click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        `/environment/${encodeURIComponent(threadId)}`,
      ),
    );
    if (encoded) {
      await act(() =>
        registry.set(
          reply,
          AsyncResult.success({
            "older-thread": { title: "Decoded essay", projectId: ProjectId.make("essay-project") },
          }),
        ),
      );
      const decoded = screen.getByRole("link", { name: "Thread, Decoded essay" });
      await expect.element(decoded).toBeVisible();
      await decoded.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
      );
    }
    await act(() => registry.set(reply, AsyncResult.success({})));
    if (legacy) {
      const remote = screen.getByRole("link", { name: "Thread, Remote thread" });
      await expect.element(remote).toBeVisible();
      await remote.click();
      await vi.waitFor(() =>
        expect(screen.router?.state.location.pathname).toBe("/remote/older-thread"),
      );
    } else {
      await expect
        .element(screen.getByText("Thread no longer available", { exact: true }))
        .toBeVisible();
    }
  },
);

it.for([{ name: "a machine only this environment links to", linkedId: "linked-vm" }])(
  "opens a thread on $name as a read through the link",
  async ({ linkedId }) => {
    const { registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    state.linked = new Map([[linkedId, "fs-17"]]);
    const environmentId = EnvironmentId.make("environment");
    const link = { environmentId: EnvironmentId.make(linkedId), threadId: ThreadId.make("there") };
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </RegistryContext>,
    );
    const chip = screen.getByRole("button", { name: "Thread, Thread on fs-17" });
    await chip.click();
    const surface = linkedThreadSurface({
      viaEnvironmentId: environmentId,
      ...link,
      label: "fs-17",
      title: null,
    });
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    });
    await chip.click();
    expect(panel().surfaces).toHaveLength(1);
    expect(screen.router?.state.location.pathname).toBe("/");
    // The modifier reads it on the main screen instead, through the same environment.
    await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/linked/environment/${linkedId}/there`),
    );
    expect(panel().surfaces).toHaveLength(1);
  },
);

it("opens running subagent links as right-panel tabs without changing main route and honors modifiers and settings", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const child1 = ThreadId.make("sub-running-1");
  const child2 = ThreadId.make("sub-running-2");
  state.shells.set("environment:here", makeThreadShell({ id: "here", title: "Parent thread" }));
  state.shells.set(
    `environment:${child1}`,
    makeThreadShell({
      id: child1,
      title: "Running Child 1",
      parentThreadId: "here",
      relationshipToParent: "subagent",
    }),
  );
  state.shells.set(
    `environment:${child2}`,
    makeThreadShell({
      id: child2,
      title: "Running Child 2",
      parentThreadId: "here",
      relationshipToParent: "subagent",
    }),
  );

  await using screen = await render(
    <RegistryContext value={registry}>
      <div>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: child1 }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: child2 }}
          label={null}
        />
      </div>
    </RegistryContext>,
    { router: "/environment/here" },
  );

  const link1 = screen.getByRole("link", { name: "Thread, Running Child 1" });
  const link2 = screen.getByRole("link", { name: "Thread, Running Child 2" });

  await link1.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: `thread:${child1}`,
    surfaces: [{ id: `thread:${child1}`, kind: "thread", threadId: child1 }],
  });
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  // Clicking a second subagent appends another tab instead of replacing the first.
  await link2.click();
  expect(panel().activeSurfaceId).toBe(`thread:${child2}`);
  expect(panel().surfaces.map((surface) => surface.id)).toEqual([
    `thread:${child1}`,
    `thread:${child2}`,
  ]);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  // Clicking the first subagent again activates its existing tab without duplicating it.
  await link1.click();
  expect(panel().activeSurfaceId).toBe(`thread:${child1}`);
  expect(panel().surfaces.map((surface) => surface.id)).toEqual([
    `thread:${child1}`,
    `thread:${child2}`,
  ]);

  // Enter opens in the panel; middle-click opens on the opposite side (main view).
  const link2El = link2.element() as HTMLElement;
  link2El.focus();
  await userEvent.keyboard("{Enter}");
  expect(panel().activeSurfaceId).toBe(`thread:${child2}`);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  await link1.click({ button: "middle" });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/environment/${child1}`),
  );

  // When sideThreadOpenTarget is "main", plain click goes to main and modifier opens the panel.
  await screen.router?.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: ThreadId.make("here") },
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  __setClientSettingsForTests({ ...getClientSettings(), sideThreadOpenTarget: "main" });

  await link1.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  expect(panel().activeSurfaceId).toBe(`thread:${child1}`);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  await link2.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/environment/${child2}`),
  );
  expect(state.familyAtomCalls).toEqual([]);
});

it("resolves completed subagents omitted from shell via family read on click only", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const child1 = ThreadId.make("sub-done-1");
  const child2 = ThreadId.make("sub-done-2");
  state.shells.set("environment:here", makeThreadShell({ id: "here", title: "Parent thread" }));
  const completed1 = makeThreadShell({
    id: child1,
    title: "Completed Child 1",
    parentThreadId: "here",
    relationshipToParent: "subagent",
  });
  const completed2 = makeThreadShell({
    id: child2,
    title: "Completed Child 2",
    parentThreadId: "here",
    relationshipToParent: "subagent",
  });
  const familyAtom = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
    AsyncResult.success({
      snapshotSequence: 2,
      threads: [completed1 as never, completed2 as never],
    }),
  );
  state.families.set(`environment:${child1}`, familyAtom);
  state.families.set(`environment:${child2}`, familyAtom);
  registry.set(
    reply,
    AsyncResult.success({
      [child1]: { title: "Completed Child 1", projectId: ProjectId.make("essay-project") },
      [child2]: { title: "Completed Child 2", projectId: ProjectId.make("essay-project") },
    }),
  );

  await using screen = await render(
    <RegistryContext value={registry}>
      <div>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: child1 }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: child2 }}
          label={null}
        />
      </div>
    </RegistryContext>,
    { router: "/environment/here" },
  );

  const link1 = screen.getByRole("link", { name: "Thread, Completed Child 1" });
  const link2 = screen.getByRole("link", { name: "Thread, Completed Child 2" });
  await expect.element(link1).toBeVisible();
  await expect.element(link2).toBeVisible();
  // Rendering links must not eagerly read thread families.
  expect(state.familyAtomCalls).toEqual([]);

  await link1.click();
  await vi.waitFor(() => expect(panel().activeSurfaceId).toBe(`thread:${child1}`));
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  await link2.click();
  await vi.waitFor(() => expect(panel().activeSurfaceId).toBe(`thread:${child2}`));
  expect(panel().surfaces.map((surface) => surface.id)).toEqual([
    `thread:${child1}`,
    `thread:${child2}`,
  ]);

  await link1.click();
  await vi.waitFor(() => expect(panel().activeSurfaceId).toBe(`thread:${child1}`));
  expect(panel().surfaces).toHaveLength(2);

  // Until the family read says what it is, a modified or middle click stays the browser's.
  const callsBefore = state.familyAtomCalls.length;
  expect(dispatchNativeOnlyGestures(link2.element())).toEqual(NATIVE_ONLY_GESTURES_UNPREVENTED);
  expect(state.familyAtomCalls).toHaveLength(callsBefore);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");
  expect(panel().activeSurfaceId).toBe(`thread:${child1}`);
  expect(panel().surfaces).toHaveLength(2);
});

it("keeps a superseded unloaded click dead after a later click has settled", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const staleId = ThreadId.make("sub-stale");
  const settledId = ThreadId.make("normal-settled");
  const latestId = ThreadId.make("sub-latest");
  state.shells.set("environment:here", makeThreadShell({ id: "here", title: "Parent thread" }));
  const pendingFamily = (threadId: ThreadId) => {
    const atom = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
      AsyncResult.initial(),
    );
    state.families.set(`environment:${threadId}`, atom);
    return atom;
  };
  const childFamily = (threadId: ThreadId) =>
    AsyncResult.success({
      snapshotSequence: 2,
      threads: [
        makeThreadShell({
          id: threadId,
          title: threadId,
          parentThreadId: "here",
          relationshipToParent: "subagent",
        }) as never,
      ],
    });
  const staleFamily = pendingFamily(staleId);
  const latestFamily = pendingFamily(latestId);
  state.families.set(
    `environment:${settledId}`,
    Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
      AsyncResult.success({
        snapshotSequence: 2,
        threads: [makeThreadShell({ id: settledId, title: "Settled" }) as never],
      }),
    ),
  );
  const navigated: Array<ThreadId> = [];
  const click = (threadId: ThreadId) =>
    openUnloadedThreadLink({
      registry,
      targetRef: scopeThreadRef(environmentId, threadId),
      panelRef: HERE,
      intent: "primary",
      fromPopout: false,
      isLocationUnchanged: () => true,
      navigateToThread: (ref) => navigated.push(ref.threadId),
    });

  const staleClick = click(staleId);
  await click(settledId);
  expect(navigated).toEqual([settledId]);
  const latestClick = click(latestId);

  registry.set(staleFamily, childFamily(staleId));
  await staleClick;
  expect(panel().isOpen).toBe(false);
  expect(navigated).toEqual([settledId]);

  registry.set(latestFamily, childFamily(latestId));
  await latestClick;
  expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: `thread:${latestId}` });
});

it("opens normal threads and failed family reads in the main view", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const normalId = ThreadId.make("normal-older");
  const failedId = ThreadId.make("family-failed");
  state.shells.set("environment:here", makeThreadShell({ id: "here", title: "Parent thread" }));
  state.families.set(
    `environment:${normalId}`,
    Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
      AsyncResult.success({
        snapshotSequence: 3,
        threads: [makeThreadShell({ id: normalId, title: "Normal Older" }) as never],
      }),
    ),
  );
  state.families.set(
    `environment:${failedId}`,
    Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(
      AsyncResult.failure<OrchestrationV2ThreadFamily, string>(Cause.fail("rpc error")),
    ),
  );
  registry.set(
    reply,
    AsyncResult.success({
      [normalId]: { title: "Normal Older", projectId: ProjectId.make("essay-project") },
      [failedId]: { title: "Unknown Child", projectId: ProjectId.make("essay-project") },
    }),
  );

  await using screen = await render(
    <RegistryContext value={registry}>
      <div>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: normalId }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: failedId }}
          label={null}
        />
      </div>
    </RegistryContext>,
    { router: "/environment/here" },
  );

  const normalLink = screen.getByRole("link", { name: "Thread, Normal Older" });
  await expect.element(normalLink).toBeVisible();
  expect(dispatchNativeOnlyGestures(normalLink.element())).toEqual(
    NATIVE_ONLY_GESTURES_UNPREVENTED,
  );
  expect(state.familyAtomCalls).toEqual([]);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");
  expect(panel().isOpen).toBe(false);

  await normalLink.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/environment/${normalId}`),
  );
  expect(panel().isOpen).toBe(false);

  await screen.getByRole("link", { name: "Thread, Unknown Child" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/environment/${failedId}`),
  );
  expect(panel().isOpen).toBe(false);
});

it("routes subagent links inside a hosted child pane to the parent panel and keeps own-parent, side-chat, and cross-env links intact", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const child1 = scopeThreadRef(environmentId, ThreadId.make("hosted-child-1"));
  const child2 = ThreadId.make("hosted-child-2");
  const grandParent = ThreadId.make("grand-parent");
  const midParent = ThreadId.make("mid-parent");
  const leafChild = scopeThreadRef(environmentId, ThreadId.make("leaf-child"));
  const sideChat = ThreadId.make("side-chat-1");
  const remoteEnv = EnvironmentId.make("remote");
  const remoteSub = ThreadId.make("remote-sub");

  state.shells.set("environment:here", makeThreadShell({ id: "here", title: "Parent" }));
  state.shells.set(
    `environment:${child1.threadId}`,
    makeThreadShell({
      id: child1.threadId,
      title: "Hosted Child 1",
      parentThreadId: "here",
      relationshipToParent: "subagent",
    }),
  );
  state.shells.set(
    `environment:${child2}`,
    makeThreadShell({
      id: child2,
      title: "Hosted Child 2",
      parentThreadId: "here",
      relationshipToParent: "subagent",
    }),
  );
  state.shells.set(
    `environment:${midParent}`,
    makeThreadShell({
      id: midParent,
      title: "Mid Parent",
      parentThreadId: grandParent,
      rootThreadId: grandParent,
      relationshipToParent: "subagent",
    }),
  );
  state.shells.set(
    `environment:${leafChild.threadId}`,
    makeThreadShell({
      id: leafChild.threadId,
      title: "Leaf Child",
      parentThreadId: midParent,
      rootThreadId: grandParent,
      relationshipToParent: "subagent",
    }),
  );
  state.shells.set(
    `environment:${sideChat}`,
    makeThreadShell({
      id: sideChat,
      title: "Side Chat 1",
      parentThreadId: "here",
      sideChat: true,
    }),
  );
  state.shells.set(
    `remote:${remoteSub}`,
    makeThreadShell({
      environmentId: "remote",
      id: remoteSub,
      title: "Remote Subagent",
      parentThreadId: "remote-parent",
      relationshipToParent: "subagent",
    }),
  );

  const unhost = hostRightPanel(child1, HERE);
  using _unhost = { [Symbol.dispose]: unhost };

  await using screen = await render(
    <RegistryContext value={registry}>
      <div>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={child1}
          link={{ environmentId, threadId: child2 }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: sideChat }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={leafChild}
          link={{ environmentId, threadId: midParent }}
          label={null}
        />
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId: remoteEnv, threadId: remoteSub }}
          label={null}
        />
      </div>
    </RegistryContext>,
    { router: "/environment/here" },
  );

  // Link inside hosted right-panel child opens in parent's right panel.
  await screen.getByRole("link", { name: "Thread, Hosted Child 2" }).click();
  expect(panel(HERE).activeSurfaceId).toBe(`thread:${child2}`);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  // Side chat link inside parent opens in parent's right panel without switching main route.
  await screen.getByRole("link", { name: "Thread, Side Chat 1" }).click();
  expect(panel(HERE).surfaces.map((surface) => surface.id)).toEqual([
    `thread:${child2}`,
    `thread:${sideChat}`,
  ]);
  expect(screen.router?.state.location.pathname).toBe("/environment/here");

  // Link to displayed thread's own parent navigates to main view even if parent is a subagent.
  await screen.getByRole("link", { name: "Thread, Mid Parent" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/environment/${midParent}`),
  );

  // Cross-environment subagent link navigates to main view.
  await screen.getByRole("link", { name: "Thread, Remote Subagent" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/remote/${remoteSub}`),
  );
});
