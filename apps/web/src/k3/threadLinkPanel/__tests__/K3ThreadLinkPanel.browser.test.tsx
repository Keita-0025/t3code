import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ComposerContextId, ORCHESTRATION_V2_WS_METHODS, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { TimelineRowCtx, type TimelineRowSharedState } from "~/components/chat/timelineRowContext";
import { UserMessageContextReferenceChip } from "~/components/chat/UserMessageContextChips";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { readThreadShell } from "~/state/entities";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../../test/fakeEnvironment";
import { render } from "../../../../test/render";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- installs fakeEnvironment's ConnectionDriver transport for real shellThreadFamilies RPC coverage
vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

function withAssistantMarkdown(thread: FakeThread, title: string, markdown: string): FakeThread {
  return {
    ...thread,
    title,
    items: thread.items.map((item) =>
      item.type === "assistant_message" ? { ...item, text: markdown } : item,
    ),
  };
}

function resetTestSettings(): Disposable {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sideThreadOpenTarget: "panel",
  });
  return {
    [Symbol.dispose]: () => {
      __resetClientSettingsPersistenceForTests();
    },
  };
}

it("opens running and shell-omitted completed subagent markdown links as right-panel tabs via real threadFamilies RPC", async () => {
  const parentId = ThreadId.make("parent-main");
  const runningSubId = ThreadId.make("sub-live");
  const completedSub1Id = ThreadId.make("sub-completed-1");
  const completedSub2Id = ThreadId.make("sub-completed-2");
  const normalId = ThreadId.make("normal-chat");

  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parentId);
  const runningRef = scopeThreadRef(ENVIRONMENT_ID, runningSubId);
  const completed1Ref = scopeThreadRef(ENVIRONMENT_ID, completedSub1Id);
  const completed2Ref = scopeThreadRef(ENVIRONMENT_ID, completedSub2Id);
  const normalRef = scopeThreadRef(ENVIRONMENT_ID, normalId);

  const parentThread = withAssistantMarkdown(
    threadWithHistory(parentId, 1),
    "Main Feature Task",
    [
      "Child sessions:",
      `- ${formatHostedThreadLink(completed1Ref, "Completed Worker 1")}`,
      `- ${formatHostedThreadLink(runningRef, "Active Worker")}`,
      `- ${formatHostedThreadLink(normalRef, "Unrelated Chat")}`,
    ].join("\n"),
  );

  const runningSub: FakeThread = {
    ...withAssistantMarkdown(
      threadWithHistory(runningSubId, 1),
      "Active Worker",
      `Follow-up report: ${formatHostedThreadLink(completed2Ref, "Completed Worker 2")}`,
    ),
    providerSubagentOf: parentId,
  };

  const completedSub1: FakeThread = {
    ...withAssistantMarkdown(
      threadWithHistory(completedSub1Id, 1),
      "Completed Worker 1",
      "Completed Worker 1 summary body.",
    ),
    providerSubagentOf: parentId,
    olderSettled: true,
  };

  const completedSub2: FakeThread = {
    ...withAssistantMarkdown(
      threadWithHistory(completedSub2Id, 1),
      "Completed Worker 2",
      "Completed Worker 2 summary body.",
    ),
    providerSubagentOf: parentId,
    olderSettled: true,
  };

  const normalThread = withAssistantMarkdown(
    threadWithHistory(normalId, 1),
    "Unrelated Chat",
    "Unrelated chat body.",
  );

  useRightPanelStore.setState({ byThreadKey: {} });
  using _settings = resetTestSettings();
  using _environment = installFakeEnvironment([
    parentThread,
    runningSub,
    completedSub1,
    completedSub2,
    normalThread,
  ]);
  using _linkMetadata = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    (input: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
      Effect.succeed(
        Object.fromEntries(
          input.threadIds.flatMap((id) => {
            if (id === completedSub1Id) {
              return [[id, { title: "Completed Worker 1", projectId: PROJECT_ID }]];
            }
            if (id === completedSub2Id) {
              return [[id, { title: "Completed Worker 2", projectId: PROJECT_ID }]];
            }
            return [];
          }),
        ),
      ),
  );

  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  await page.viewport(1400, 900);

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parentId}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const completedLink1 = page.getByRole("link", { name: "Thread, Completed Worker 1" });
  const runningLink = page.getByRole("link", { name: "Thread, Active Worker" });
  const normalLink = page.getByRole("link", { name: "Thread, Unrelated Chat" });

  await expect.element(completedLink1).toBeVisible();
  await expect.element(runningLink).toBeVisible();
  await expect.element(normalLink).toBeVisible();

  // Confirm shellThreadFamilies omitted the completed subagent from the live shell before click.
  expect(readThreadShell(completed1Ref)).toBeNull();
  expect(readThreadShell(runningRef)).not.toBeNull();

  // 1. Click completed subagent omitted from shell -> resolves via real getThreadFamily RPC and opens right panel tab.
  await completedLink1.click();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.isOpen).toBe(true);
    expect(panelState.activeSurfaceId).toBe(`thread:${completedSub1Id}`);
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual([`thread:${completedSub1Id}`]);
  });
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${parentId}`);
  await expect.element(page.getByText("Completed Worker 1 summary body.")).toBeVisible();

  // 2. Click running subagent -> appends second tab without leaving the main chat.
  await runningLink.click();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.activeSurfaceId).toBe(`thread:${runningSubId}`);
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual([
      `thread:${completedSub1Id}`,
      `thread:${runningSubId}`,
    ]);
  });
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${parentId}`);

  // 3. Click a completed subagent link inside the right-panel child -> appends third tab in the same parent panel.
  const nestedCompletedLink = page.getByRole("link", { name: "Thread, Completed Worker 2" });
  await expect.element(nestedCompletedLink).toBeVisible();
  await nestedCompletedLink.click();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.activeSurfaceId).toBe(`thread:${completedSub2Id}`);
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual([
      `thread:${completedSub1Id}`,
      `thread:${runningSubId}`,
      `thread:${completedSub2Id}`,
    ]);
  });
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${parentId}`);

  // 4. Clicking an already-open child switches to its tab without duplicating.
  await completedLink1.click();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.activeSurfaceId).toBe(`thread:${completedSub1Id}`);
    expect(panelState.surfaces).toHaveLength(3);
  });

  // 5. Clicking a normal thread still navigates the main view.
  await normalLink.click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${normalId}`),
  );
});

it("falls back to main on real getThreadFamily failure, cancels stale async clicks when another link is clicked, and opens UserMessageContextChips subagent in right panel", async () => {
  const parentId = ThreadId.make("parent-race");
  const slowCompletedId = ThreadId.make("sub-slow");
  const failingCompletedId = ThreadId.make("sub-fail");
  const liveSubId = ThreadId.make("sub-live-race");

  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parentId);
  const slowRef = scopeThreadRef(ENVIRONMENT_ID, slowCompletedId);
  const failRef = scopeThreadRef(ENVIRONMENT_ID, failingCompletedId);
  const liveRef = scopeThreadRef(ENVIRONMENT_ID, liveSubId);

  const parentThread = withAssistantMarkdown(
    threadWithHistory(parentId, 1),
    "Race Parent",
    [
      `- ${formatHostedThreadLink(slowRef, "Slow Completed")}`,
      `- ${formatHostedThreadLink(failRef, "Failing Completed")}`,
      `- ${formatHostedThreadLink(liveRef, "Live Sibling")}`,
    ].join("\n"),
  );
  const slowSub: FakeThread = {
    ...withAssistantMarkdown(threadWithHistory(slowCompletedId, 1), "Slow Completed", "Slow body"),
    providerSubagentOf: parentId,
    olderSettled: true,
  };
  const failSub: FakeThread = {
    ...withAssistantMarkdown(
      threadWithHistory(failingCompletedId, 1),
      "Failing Completed",
      "Fail body",
    ),
    providerSubagentOf: parentId,
    olderSettled: true,
  };
  const liveSub: FakeThread = {
    ...withAssistantMarkdown(threadWithHistory(liveSubId, 1), "Live Sibling", "Live body"),
    providerSubagentOf: parentId,
  };

  class FamilyReadFailed extends Schema.TaggedError<FamilyReadFailed>()("FamilyReadFailed", {}) {}
  let releaseSlow = () => {};
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });

  useRightPanelStore.setState({ byThreadKey: {} });
  using _settings = resetTestSettings();
  using _environment = installFakeEnvironment([parentThread, slowSub, failSub, liveSub]);
  using _linkMetadata = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    (input: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
      Effect.succeed(
        Object.fromEntries(
          input.threadIds.flatMap((id) => {
            if (id === slowCompletedId) {
              return [[id, { title: "Slow Completed", projectId: PROJECT_ID }]];
            }
            if (id === failingCompletedId) {
              return [[id, { title: "Failing Completed", projectId: PROJECT_ID }]];
            }
            return [];
          }),
        ),
      ),
  );
  using _familyOverride = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    (input: { readonly threadId: ThreadId }) => {
      if (input.threadId === failingCompletedId) {
        return Effect.fail(new FamilyReadFailed());
      }
      if (input.threadId === slowCompletedId) {
        return Effect.promise(() => slowGate).pipe(
          Effect.as({
            snapshotSequence: 99,
            threads: [
              {
                ...readThreadShell(liveRef)!.source,
                id: slowCompletedId,
                title: "Slow Completed",
              },
            ],
          }),
        );
      }
      return Effect.succeed({ snapshotSequence: 99, threads: [] });
    },
  );

  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  await page.viewport(1400, 900);

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parentId}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const slowLink = page.getByRole("link", { name: "Thread, Slow Completed" });
  const liveLink = page.getByRole("link", { name: "Thread, Live Sibling" });
  const failLink = page.getByRole("link", { name: "Thread, Failing Completed" });
  await expect.element(slowLink).toBeVisible();
  await expect.element(liveLink).toBeVisible();
  await expect.element(failLink).toBeVisible();

  // Click slow unloaded link, then immediately click live sibling before slow RPC resolves.
  await slowLink.click();
  await liveLink.click();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.activeSurfaceId).toBe(`thread:${liveSubId}`);
  });

  // Resolve slow RPC afterwards: it must NOT steal focus or add a tab.
  releaseSlow();
  await vi.waitFor(() => {
    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      parentRef,
    );
    expect(panelState.activeSurfaceId).toBe(`thread:${liveSubId}`);
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual([`thread:${liveSubId}`]);
  });

  // Clicking a failing family link falls back to main navigation.
  await failLink.click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${failingCompletedId}`),
  );

  // UserMessageContextReferenceChip inside TimelineRowCtx opens a subagent in the right panel.
  useRightPanelStore.setState({ byThreadKey: {} });
  const rowCtx = { threadRef: parentRef } as unknown as TimelineRowSharedState;
  await using chipScreen = await render(
    <TimelineRowCtx value={rowCtx}>
      <UserMessageContextReferenceChip
        reference={{
          kind: "thread",
          contextId: "ctx-1",
          label: "Live Sibling",
        }}
        record={{
          version: 1,
          kind: "thread",
          contextId: ComposerContextId.make("ctx-1"),
          label: "Live Sibling",
          environmentId: ENVIRONMENT_ID,
          threadId: liveSubId,
          title: "Live Sibling",
        }}
        annotationImage={null}
        attachment={null}
        onExpandImage={() => {}}
        onExpandVideo={() => {}}
        onOpenFile={() => {}}
      />
    </TimelineRowCtx>,
    { router: `/${ENVIRONMENT_ID}/${parentId}` },
  );

  await chipScreen.getByRole("link", { name: "Thread, Live Sibling" }).click();
  const chipPanel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    parentRef,
  );
  expect(chipPanel.isOpen).toBe(true);
  expect(chipPanel.activeSurfaceId).toBe(`thread:${liveSubId}`);
  expect(chipScreen.router?.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${parentId}`);
});
