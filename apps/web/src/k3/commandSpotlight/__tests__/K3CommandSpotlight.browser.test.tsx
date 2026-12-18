import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import type { MessagesTimelineRow } from "../../../components/chat/MessagesTimeline.logic";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
} from "../../../components/chat/timelineRowContext";
import { selectThreadRightPanelState, useRightPanelStore } from "../../../rightPanelStore";
import type { TimelineEntry, WorkLogEntry } from "../../../session-logic";
import { render } from "../../../../test/render";
import {
  K3CommandSpotlightProvider,
  K3LiveCommandDecorator,
  K3TurnSpotlightHost,
  type K3DeferredWorkLoader,
} from "../index";

const ENV_ID = EnvironmentId.make("env-k3");
const THREAD_ID = ThreadId.make("thread-k3");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
const ROUTE_THREAD_KEY = scopedThreadKey(THREAD_REF);
const NOW = "2026-12-15T23:00:00.000Z";
const NOW_DT = DateTime.makeUnsafe(NOW);

function resetRightPanelStore(): Disposable {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  return {
    [Symbol.dispose]() {
      useRightPanelStore.setState(useRightPanelStore.getInitialState());
    },
  };
}

const TEST_SKILLS: ReadonlyArray<ServerProviderSkill> = [
  {
    name: "poteto-mode",
    path: "/repo/.agents/skills/poteto-mode/SKILL.md",
    enabled: true,
  },
];

function makeTimelineRowCtx(overrides?: Partial<TimelineRowSharedState>): TimelineRowSharedState {
  return {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "24-hour",
    routeThreadKey: ROUTE_THREAD_KEY,
    threadRef: THREAD_REF,
    markdownCwd: "/repo",
    resolvedTheme: "light",
    workspaceRoot: "/repo",
    skills: TEST_SKILLS,
    runs: [],
    activeThreadEnvironmentId: ENV_ID,
    onRevertToTurnCount: () => {},
    onUseArtifactTemplate: () => {},
    onSendAppMessage: undefined,
    onAppFullscreenChange: () => {},
    onRunShellCommand: undefined,
    findActive: false,
    onImageExpand: () => {},
    onOpenToolDiff: undefined,
    renderHtmlRender: undefined,
    turnItemSource: undefined,
    onOpenThread: () => {},
    workflowOpening: null,
    onForkFromRun: undefined,
    onToggleTurnFold: () => {},
    onToggleAttemptFold: () => {},
    onFileOpen: () => {},
    onFileDownload: () => {},
    openPullRequest: () => {},
    onToggleWorkGroup: () => {},
    onToggleWorkEntry: () => {},
    onCancelWorktreeSetup: null,
    retryableWorkspacePreparationRunIds: new Set(),
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState: {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
    ...overrides,
  };
}

function makeLiveRow(
  entry: Partial<WorkLogEntry>,
): Extract<MessagesTimelineRow, { kind: "work-live" }> {
  const workEntry: WorkLogEntry = {
    id: "live-entry-1",
    createdAt: NOW,
    label: "Running",
    tone: "tool",
    ...entry,
  };
  return {
    kind: "work-live",
    id: "live-activity-row",
    createdAt: NOW,
    groupId: "work-group:1",
    expanded: false,
    active: true,
    entry: workEntry,
    groupedEntries: [workEntry],
  };
}

function makeTurnFoldRow(
  runId: RunId,
  deferredWorkItemIds?: ReadonlyArray<string>,
): Extract<MessagesTimelineRow, { kind: "turn-fold" }> {
  return {
    kind: "turn-fold",
    id: `turn-fold:${runId}`,
    createdAt: NOW,
    runId,
    label: "Worked for 5s",
    expanded: false,
    ...(deferredWorkItemIds ? { deferredWorkItemIds } : {}),
  };
}

function makeProjectedCommandItem(
  itemId: string,
  runId: RunId,
  input: string,
  output: string,
  exitCode: number,
): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    sourceThreadId: THREAD_ID,
    sourceItemId: TurnItemId.make(itemId),
    visibility: "local",
    item: {
      id: TurnItemId.make(itemId),
      threadId: THREAD_ID,
      runId,
      nodeId: NodeId.make("node-1"),
      parentItemId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      title: null,
      ordinal: 1,
      status: exitCode === 0 ? "completed" : "failed",
      startedAt: NOW_DT,
      updatedAt: NOW_DT,
      completedAt: NOW_DT,
      type: "command_execution",
      input,
      output,
      exitCode,
    },
  };
}

describe("K3LiveCommandDecorator", () => {
  it("renders live preview for AWS, query, shell, and skill work entries", async () => {
    const awsRow = makeLiveRow({
      itemType: "command_execution",
      rawCommand: 'bash -lc "aws logs tail /aws/ecs/prod --since 10m"',
      command: 'bash -lc "aws logs tail /aws/ecs/prod --since 10m"',
    });

    await using screen = await render(
      <K3LiveCommandDecorator row={awsRow}>
        <div>Upstream live row</div>
      </K3LiveCommandDecorator>,
    );

    const bar = screen.container.querySelector('[data-k3-live-spotlight="true"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("AWS");
    expect(bar?.textContent).toContain("aws logs tail /aws/ecs/prod --since 10m");

    const skillRow = makeLiveRow({
      id: "live-skill",
      itemType: "dynamic_tool",
      structuredPayload: {
        id: TurnItemId.make("s1"),
        threadId: THREAD_ID,
        runId: RunId.make("r1"),
        nodeId: NodeId.make("n1"),
        parentItemId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        title: null,
        ordinal: 2,
        status: "running",
        startedAt: NOW_DT,
        updatedAt: NOW_DT,
        completedAt: null,
        type: "dynamic_tool",
        toolName: "Skill",
        input: { skill: "poteto-mode", args: "--verify" },
      },
    });
    await screen.rerender(
      <K3LiveCommandDecorator row={skillRow}>
        <div>Upstream live row</div>
      </K3LiveCommandDecorator>,
    );
    const skillBar = screen.container.querySelector('[data-k3-live-spotlight="true"]');
    expect(skillBar?.textContent).toContain("SKILL");
    expect(skillBar?.textContent).toContain("poteto-mode --verify");
  });

  it("renders nothing extra for reasoning or normal file Read entries", async () => {
    const reasoningRow = makeLiveRow({
      id: "live-reason",
      itemType: "reasoning",
      tone: "thinking",
      detail: "Thinking about plan",
    });

    await using screen = await render(
      <K3LiveCommandDecorator row={reasoningRow}>
        <div>Upstream thinking row</div>
      </K3LiveCommandDecorator>,
    );
    expect(screen.container.querySelector('[data-k3-live-spotlight="true"]')).toBeNull();

    const normalReadRow = makeLiveRow({
      id: "live-read",
      itemType: "dynamic_tool",
      requestKind: "file-read",
      changedFiles: ["/repo/src/index.ts"],
    });
    await screen.rerender(
      <K3LiveCommandDecorator row={normalReadRow}>
        <div>Upstream read row</div>
      </K3LiveCommandDecorator>,
    );
    expect(screen.container.querySelector('[data-k3-live-spotlight="true"]')).toBeNull();
  });
});

describe("K3TurnSpotlightHost", () => {
  it("renders collapsed toggle with count, opens command details in the right panel, expands items without a live projection inline, opens skill files, and exposes external URL links", async () => {
    using _panelReset = resetRightPanelStore();
    const runId = RunId.make("run-main");
    const cmdProjected = makeProjectedCommandItem(
      "cmd-item-1",
      runId,
      "aws s3 ls s3://prod-logs",
      "2026-12-15 logs.gz",
      2,
    );

    const entries: TimelineEntry[] = [
      {
        id: "user-1",
        kind: "message",
        createdAt: NOW,
        message: {
          id: MessageId.make("user-1"),
          role: "user",
          text: "Check prod logs",
          createdAt: NOW,
          updatedAt: NOW,
          streaming: false,
          runId,
        },
      },
      {
        id: "w-cmd",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-cmd",
          createdAt: NOW,
          runId,
          label: "aws s3 ls",
          tone: "tool",
          itemType: "command_execution",
          command: "aws s3 ls s3://prod-logs",
          structuredPayload: cmdProjected.item,
          projectedItem: cmdProjected,
        },
      },
      {
        id: "w-query-fallback",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-query-fallback",
          createdAt: NOW,
          runId,
          label: "Query DB",
          tone: "tool",
          itemType: "dynamic_tool",
          detail: "2 rows returned",
          toolData: {
            toolName: "mcp__postgres__query",
            input: { sql: "SELECT id FROM jobs LIMIT 2" },
          },
        },
      },
      {
        id: "w-skill-read",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-skill-read",
          createdAt: NOW,
          runId,
          label: "Read SKILL.md",
          tone: "tool",
          itemType: "dynamic_tool",
          requestKind: "file-read",
          changedFiles: ["/repo/.agents/skills/keta-pr-evidence/SKILL.md"],
        },
      },
      {
        id: "w-skill-tool",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-skill-tool",
          createdAt: NOW,
          runId,
          label: "Skill",
          tone: "tool",
          itemType: "dynamic_tool",
          structuredPayload: {
            id: TurnItemId.make("skill-tool-1"),
            threadId: THREAD_ID,
            runId,
            nodeId: NodeId.make("node-1"),
            parentItemId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            title: null,
            ordinal: 4,
            status: "completed",
            startedAt: NOW_DT,
            updatedAt: NOW_DT,
            completedAt: NOW_DT,
            type: "dynamic_tool",
            toolName: "Skill",
            input: { skill: "poteto-mode" },
          },
        },
      },
      {
        id: "w-web-search",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-web-search",
          createdAt: NOW,
          runId,
          label: "Web search",
          tone: "tool",
          itemType: "web_search",
          structuredPayload: {
            id: TurnItemId.make("ws-1"),
            threadId: THREAD_ID,
            runId,
            nodeId: NodeId.make("node-1"),
            parentItemId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            title: null,
            ordinal: 5,
            status: "completed",
            startedAt: NOW_DT,
            updatedAt: NOW_DT,
            completedAt: NOW_DT,
            type: "web_search",
            patterns: ["t3code spotlight"],
            results: [
              {
                url: "https://example.com/t3code",
                title: "T3 Code Docs",
                snippet: "Spotlight documentation",
              },
              {
                url: "javascript:alert(1)",
                title: "Malicious",
              },
            ],
          },
        },
      },
      {
        id: "w-direct-url",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-direct-url",
          createdAt: NOW,
          runId,
          label: "WebFetch",
          tone: "tool",
          itemType: "dynamic_tool",
          toolData: {
            toolName: "WebFetch",
            input: { url: "https://docs.example.com/direct" },
          },
        },
      },
    ];

    const ctx = makeTimelineRowCtx();
    const row = makeTurnFoldRow(runId);

    await using screen = await render(
      <TimelineRowCtx value={ctx}>
        <K3CommandSpotlightProvider timelineEntries={entries}>
          <K3TurnSpotlightHost row={row}>
            <div>Worked for 5s</div>
          </K3TurnSpotlightHost>
        </K3CommandSpotlightProvider>
      </TimelineRowCtx>,
    );

    const toggle = screen.getByRole("button", { name: "コマンド・スキル (6)" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector('[data-k3-turn-spotlight-panel="run-main"]')).toBeNull();

    // Expand turn spotlight
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");

    // 1. AWS command item opens the right panel detail instead of expanding inline
    const awsBtn = screen.getByRole("button", { name: /AWS.*aws s3 ls s3:\/\/prod-logs/ });
    await awsBtn.click();
    expect(screen.container.querySelector('[data-k3-spotlight-detail="w-cmd"]')).toBeNull();
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        THREAD_REF,
      ).surfaces.find((surface) => surface.kind === "k3-command-detail"),
    ).toMatchObject({ itemId: "cmd-item-1" });

    // 2. Expand fallback query item (args JSON + detail output)
    const queryBtn = screen.getByRole("button", { name: /QUERY.*mcp__postgres__query/ });
    await queryBtn.click();
    const queryDetail = screen.container.querySelector(
      '[data-k3-spotlight-detail="w-query-fallback"]',
    );
    expect(queryDetail?.textContent).toContain("SELECT id FROM jobs LIMIT 2");
    expect(queryDetail?.textContent).toContain("2 rows returned");

    // 3. Skill Read item opens SKILL.md directly in right panel
    const skillReadBtn = screen.getByRole("button", { name: /SKILL.*keta-pr-evidence/ });
    await skillReadBtn.click();
    let panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      THREAD_REF,
    );
    expect(panelState.isOpen).toBe(true);
    expect(
      panelState.surfaces.some(
        (s) =>
          s.kind === "file" && s.relativePath === "/repo/.agents/skills/keta-pr-evidence/SKILL.md",
      ),
    ).toBe(true);

    // 4. Skill tool invocation resolves via ctx.skills and opens in right panel
    const skillToolBtn = screen.getByRole("button", { name: /SKILL.*poteto-mode/ });
    await skillToolBtn.click();
    panelState = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF);
    expect(
      panelState.surfaces.some(
        (s) => s.kind === "file" && s.relativePath === "/repo/.agents/skills/poteto-mode/SKILL.md",
      ),
    ).toBe(true);

    // 5. Direct single URL renders native <a> directly
    const directLink = screen.getByRole("link", { name: /https:\/\/docs\.example\.com\/direct/ });
    await expect.element(directLink).toHaveAttribute("href", "https://docs.example.com/direct");
    await expect.element(directLink).toHaveAttribute("target", "_blank");

    // 6. Web search item expands to show safe external <a> links and omits javascript: URLs
    const webSearchBtn = screen.getByRole("button", { name: /URL.*t3code spotlight/ });
    await webSearchBtn.click();
    const resultLink = screen.getByRole("link", { name: "T3 Code Docs" });
    await expect.element(resultLink).toHaveAttribute("href", "https://example.com/t3code");
    await expect.element(resultLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.container.textContent).not.toContain("Malicious");
  });

  it("handles deferred work: omits count before load, shows loading, calls loader, and updates count when timelineEntries arrive", async () => {
    const runId = RunId.make("run-deferred");
    const deferredRow = makeTurnFoldRow(runId, ["anchor-1"]);
    const ctx = makeTimelineRowCtx();

    let resolveLoad!: (value: { readonly ok: boolean }) => void;
    const loader = vi.fn<K3DeferredWorkLoader>(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const renderTree = (entries: ReadonlyArray<TimelineEntry>, row = deferredRow) => (
      <TimelineRowCtx value={ctx}>
        <K3CommandSpotlightProvider timelineEntries={entries} loadDeferredWork={loader}>
          <K3TurnSpotlightHost row={row}>
            <div>Worked for 12s</div>
          </K3TurnSpotlightHost>
        </K3CommandSpotlightProvider>
      </TimelineRowCtx>
    );

    await using screen = await render(renderTree([]));

    // Count is omitted while deferred work is unloaded
    const toggle = screen.getByRole("button", { name: "コマンド・スキル" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

    await toggle.click();
    expect(loader).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      workAnchorId: "anchor-1",
    });
    await expect.element(toggle).toHaveAttribute("aria-busy", "true");
    await expect.element(screen.getByText("読み込み中…")).toBeInTheDocument();

    // Finish loading and update timelineEntries with loaded command
    resolveLoad({ ok: true });
    const loadedEntries: TimelineEntry[] = [
      {
        id: "w-loaded",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-loaded",
          createdAt: NOW,
          runId,
          label: "git log",
          tone: "tool",
          itemType: "command_execution",
          command: "git log -n 5",
        },
      },
    ];
    await screen.rerender(renderTree(loadedEntries, makeTurnFoldRow(runId)));

    await expect
      .element(screen.getByRole("button", { name: "コマンド・スキル (1)" }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("git log -n 5")).toBeInTheDocument();
  });

  it("resets expanded state on threadKey change and handles partial deferred count, error close/retry, empty result, and unresolved skill fallback", async () => {
    const runId = RunId.make("run-edge");
    const ctx = makeTimelineRowCtx();
    let failNext = true;
    const loader = vi.fn<K3DeferredWorkLoader>(async () => {
      if (failNext) {
        failNext = false;
        return { ok: false };
      }
      return { ok: true };
    });

    const partialEntries: TimelineEntry[] = [
      {
        id: "w-partial-skill",
        kind: "work",
        createdAt: NOW,
        entry: {
          id: "w-partial-skill",
          createdAt: NOW,
          runId,
          label: "Skill",
          tone: "tool",
          itemType: "dynamic_tool",
          structuredPayload: {
            id: TurnItemId.make("skill-unknown"),
            threadId: THREAD_ID,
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
            type: "dynamic_tool",
            toolName: "Skill",
            input: { skill: "unregistered-skill", args: "--dry-run" },
          },
        },
      },
    ];

    const renderView = (
      threadKey: string,
      entries: ReadonlyArray<TimelineEntry>,
      deferredIds?: ReadonlyArray<string>,
    ) => (
      <TimelineRowCtx value={ctx}>
        <K3CommandSpotlightProvider
          threadKey={threadKey}
          timelineEntries={entries}
          loadDeferredWork={loader}
        >
          <K3TurnSpotlightHost row={makeTurnFoldRow(runId, deferredIds)}>
            <div>Worked for 8s</div>
          </K3TurnSpotlightHost>
        </K3CommandSpotlightProvider>
      </TimelineRowCtx>
    );

    // Partial load with deferredWorkItemIds omits count ("コマンド・スキル", not "(1)")
    await using screen = await render(renderView("thread-A", partialEntries, ["anchor-err"]));
    const toggle = screen.getByRole("button", { name: "コマンド・スキル" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

    // Expand -> fails on first attempt -> shows retry, AND toggle still closes cleanly
    await toggle.click();
    await expect.element(screen.getByText("読み込みに失敗しました。")).toBeInTheDocument();
    const retryBtn = screen.getByRole("button", { name: "再試行" });
    await expect.element(retryBtn).toBeInTheDocument();

    // Unresolved skill falls back to inline expansion on click
    const unknownSkillBtn = screen.getByRole("button", { name: /SKILL.*unregistered-skill/ });
    await unknownSkillBtn.click();
    await expect.element(screen.getByText("--dry-run")).toBeInTheDocument();

    // Closing via toggle button works even in error state
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelector('[data-k3-turn-spotlight-panel="run-edge"]')).toBeNull();

    // Re-open -> succeeds on retry -> when deferred clears with 0 items, shows empty notice
    await toggle.click();
    await screen.rerender(renderView("thread-A", [], undefined));
    await expect.element(screen.getByText("コマンド・スキルはありません")).toBeInTheDocument();

    // Switching threadKey resets expanded state back to collapsed
    await screen.rerender(renderView("thread-B", partialEntries, undefined));
    await expect
      .element(screen.getByRole("button", { name: "コマンド・スキル (1)" }))
      .toHaveAttribute("aria-expanded", "false");
  });
});
