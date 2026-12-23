import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import type { MessagesTimelineRow } from "../../../components/chat/MessagesTimeline.logic";
import { SkillChipPopover } from "../../../components/chat/SkillInlineText";
import { SimpleWorkEntryRow } from "../../../components/chat/TimelineWorkEntryRow";
import {
  TimelineRowCtx,
  type TimelineRowSharedState,
} from "../../../components/chat/timelineRowContext";
import {
  migratePersistedRightPanelState,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../../rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../../rpc/atomRegistry";
import type { TimelineEntry } from "../../../session-logic";
import { environmentThreadDetails } from "../../../state/threads";
import { render } from "../../../../test/render";
import { K3CommandSpotlightProvider, K3TurnSpotlightHost } from "../../commandSpotlight";
import { K3CommandDetailPanel } from "../index";
import {
  commandItem,
  ENV_ID,
  fetchItem,
  RUN_ID,
  skillItem,
  THREAD_REF,
  webSearchItem,
  workEntryOf,
} from "./fixtures";

const NOW = "2026-12-15T23:00:00.000Z";
const SKILLS = [{ name: "known", path: "/repo/.agents/skills/known/SKILL.md", enabled: true }];

function resetRightPanelStore(): Disposable {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  return {
    [Symbol.dispose]() {
      useRightPanelStore.setState(useRightPanelStore.getInitialState());
    },
  };
}

function makeCtx(overrides?: Partial<TimelineRowSharedState>): TimelineRowSharedState {
  return {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "24-hour",
    routeThreadKey: scopedThreadKey(THREAD_REF),
    threadRef: THREAD_REF,
    markdownCwd: "/repo",
    resolvedTheme: "light",
    workspaceRoot: "/repo",
    skills: SKILLS,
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
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set() },
    ...overrides,
  };
}

/** The thread's visible items, which the panel reads back by id. */
function seedThread(rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  const rowsAtom = Atom.make(rows).pipe(Atom.keepAlive);
  const spy = vi
    .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
    .mockReturnValue(rowsAtom as never);
  return {
    set: (next: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
      appAtomRegistry.set(rowsAtom, next),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

function ActivePanel() {
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, THREAD_REF),
  );
  return surface?.kind === "k3-command-detail" ? (
    <K3CommandDetailPanel surface={surface} workspaceRoot="/repo" />
  ) : null;
}

const entriesOf = (rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>): TimelineEntry[] =>
  rows.map((row) => ({
    id: row.item.id,
    kind: "work",
    createdAt: NOW,
    entry: workEntryOf(row),
  }));

const foldRow = (deferredWorkItemIds?: ReadonlyArray<string>) =>
  ({
    kind: "turn-fold",
    id: `turn-fold:${RUN_ID}`,
    createdAt: NOW,
    runId: RUN_ID,
    label: "Worked for 5s",
    expanded: false,
    ...(deferredWorkItemIds ? { deferredWorkItemIds } : {}),
  }) satisfies Extract<MessagesTimelineRow, { kind: "turn-fold" }>;

function spotlightTree(
  ctx: TimelineRowSharedState,
  entries: ReadonlyArray<TimelineEntry>,
  options?: {
    row?: Extract<MessagesTimelineRow, { kind: "turn-fold" }>;
    loadDeferredWork?: () => Promise<{ ok: boolean }>;
  },
): ReactNode {
  return (
    <AppAtomRegistryProvider>
      <TimelineRowCtx value={ctx}>
        <K3CommandSpotlightProvider
          timelineEntries={entries}
          loadDeferredWork={options?.loadDeferredWork}
        >
          <K3TurnSpotlightHost row={options?.row ?? foldRow()}>
            <div>Worked for 5s</div>
          </K3TurnSpotlightHost>
        </K3CommandSpotlightProvider>
      </TimelineRowCtx>
      <ActivePanel />
    </AppAtomRegistryProvider>
  );
}

const k3Surfaces = () =>
  selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    THREAD_REF,
  ).surfaces.filter((surface) => surface.kind === "k3-command-detail");

describe("K3 command detail panel", () => {
  it("opens a list command in one reused panel tab without expanding it inline", async () => {
    using _reset = resetRightPanelStore();
    const first = commandItem("cmd-a", "aws s3 ls s3://prod-logs", "logs-output-a", 2);
    const second = commandItem("cmd-b", "git status --short", "clean-output-b", 0);
    using _thread = seedThread([first, second]);
    const onToggleWorkEntry = vi.fn();

    await using screen = await render(
      spotlightTree(makeCtx({ onToggleWorkEntry }), entriesOf([first, second])),
    );
    await screen.getByRole("button", { name: "コマンド・スキル (2)" }).click();

    const list = screen.container.querySelector('[data-k3-turn-spotlight-panel="run-main"]')!;
    const rows = list.querySelectorAll<HTMLButtonElement>("button");
    expect(rows[0]!.getAttribute("aria-expanded")).toBeNull();
    onToggleWorkEntry.mockClear();

    rows[0]!.click();
    expect(k3Surfaces()).toHaveLength(1);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF).isOpen,
    ).toBe(true);
    await expect.element(screen.getByText("logs-output-a")).toBeInTheDocument();
    expect(screen.container.querySelector("[data-k3-command-detail]")?.textContent).toContain(
      "aws s3 ls s3://prod-logs",
    );
    expect(screen.container.querySelector("[data-k3-command-detail]")?.textContent).toContain(
      "exit 2",
    );
    expect(screen.container.querySelector("[data-k3-spotlight-detail]")).toBeNull();
    expect(onToggleWorkEntry).not.toHaveBeenCalled();

    rows[1]!.click();
    expect(k3Surfaces()).toHaveLength(1);
    await expect.element(screen.getByText("clean-output-b")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("logs-output-a");
    expect(screen.container.querySelector("[data-k3-spotlight-detail]")).toBeNull();
    expect(onToggleWorkEntry).not.toHaveBeenCalled();
  });

  it("opens a standard command work row in the panel and keeps it collapsed", async () => {
    using _reset = resetRightPanelStore();
    const row = commandItem("cmd-row", "pnpm test --run", "all-green-output", 0);
    using _thread = seedThread([row]);
    const onToggleWorkEntry = vi.fn();

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeCtx({ onToggleWorkEntry })}>
          <SimpleWorkEntryRow
            workEntry={workEntryOf(row)}
            workspaceRoot="/repo"
            groupAnchorKey="g"
          />
        </TimelineRowCtx>
        <ActivePanel />
      </AppAtomRegistryProvider>,
    );
    screen.container.querySelector<HTMLElement>('[data-work-entry-id="cmd-row"]')!.click();

    expect(k3Surfaces()).toHaveLength(1);
    await expect.element(screen.getByText("all-green-output")).toBeInTheDocument();
    expect(
      screen.container.querySelector('[data-work-entry-id="cmd-row"] [aria-expanded]'),
    ).toBeNull();
    expect(onToggleWorkEntry).not.toHaveBeenCalled();
  });

  it("shows a multi-link search and an unresolvable skill in the panel, but a direct URL stays a link", async () => {
    using _reset = resetRightPanelStore();
    const search = webSearchItem("ws-1");
    const skill = skillItem("skill-x", "unregistered-skill", "--dry-run");
    const fetchRow = fetchItem("fetch-1", "https://docs.example.com/direct");
    using _thread = seedThread([search, skill, fetchRow]);

    await using screen = await render(
      spotlightTree(makeCtx(), entriesOf([search, skill, fetchRow])),
    );
    await screen.getByRole("button", { name: "コマンド・スキル (3)" }).click();

    await screen.getByRole("button", { name: /URL.*t3code spotlight/ }).click();
    await expect
      .element(screen.getByRole("link", { name: "result-a" }))
      .toHaveAttribute("href", "https://example.com/a");
    expect(screen.container.querySelector("[data-k3-spotlight-detail]")).toBeNull();

    await screen.getByRole("button", { name: /SKILL.*unregistered-skill/ }).click();
    await expect.element(screen.getByText("--dry-run")).toBeInTheDocument();
    expect(k3Surfaces()).toHaveLength(1);
    expect(screen.container.querySelector("[data-k3-spotlight-detail]")).toBeNull();

    const direct = screen.getByRole("link", { name: /docs\.example\.com\/direct/ });
    await expect.element(direct).toHaveAttribute("href", "https://docs.example.com/direct");
  });

  it("opens a standard skill work row as the SKILL.md file", async () => {
    using _reset = resetRightPanelStore();
    const row = skillItem("skill-row", "known");
    using _thread = seedThread([row]);
    const onToggleWorkEntry = vi.fn();

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TimelineRowCtx value={makeCtx({ onToggleWorkEntry })}>
          <SimpleWorkEntryRow
            workEntry={workEntryOf(row)}
            workspaceRoot="/repo"
            groupAnchorKey="g"
          />
        </TimelineRowCtx>
      </AppAtomRegistryProvider>,
    );
    screen.container.querySelector<HTMLElement>('[data-work-entry-id="skill-row"]')!.click();

    const state = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      THREAD_REF,
    );
    expect(
      state.surfaces.some(
        (surface) =>
          surface.kind === "file" && surface.relativePath === "/repo/.agents/skills/known/SKILL.md",
      ),
    ).toBe(true);
    expect(onToggleWorkEntry).not.toHaveBeenCalled();
  });

  it("opens skill instructions directly on chip activation without a popover", async () => {
    const onViewInstructions = vi.fn();

    await using screen = await render(
      <SkillChipPopover
        label="known"
        description="Known skill description"
        onViewInstructions={onViewInstructions}
      />,
    );
    await screen.getByRole("button", { name: "Skill known" }).click();

    expect(onViewInstructions).toHaveBeenCalledTimes(1);
    expect(screen.container.textContent).not.toContain("View instructions");
  });

  it("still opens a resolvable skill as a file", async () => {
    using _reset = resetRightPanelStore();
    const skill = skillItem("skill-known", "known");
    using _thread = seedThread([skill]);

    await using screen = await render(spotlightTree(makeCtx(), entriesOf([skill])));
    await screen.getByRole("button", { name: "コマンド・スキル (1)" }).click();
    await screen.getByRole("button", { name: /SKILL.*known/ }).click();

    const state = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      THREAD_REF,
    );
    expect(
      state.surfaces.some(
        (surface) =>
          surface.kind === "file" && surface.relativePath === "/repo/.agents/skills/known/SKILL.md",
      ),
    ).toBe(true);
    expect(k3Surfaces()).toHaveLength(0);
  });

  it("keeps inline expansion where there is no panel for the thread", async () => {
    using _reset = resetRightPanelStore();
    const row = commandItem("cmd-guest", "ls -la", "guest-output", 0);
    using _thread = seedThread([row]);

    await using screen = await render(
      spotlightTree(makeCtx({ threadRef: null }), entriesOf([row])),
    );
    await screen.getByRole("button", { name: "コマンド・スキル (1)" }).click();
    const button = screen.getByRole("button", { name: /CMD.*ls -la/ });
    await button.click();
    await expect.element(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.container.querySelector('[data-k3-spotlight-detail="cmd-guest"]')).not.toBeNull();
    expect(Object.keys(useRightPanelStore.getState().byThreadKey)).toHaveLength(0);
  });

  it("opens an item that deferred history loaded later", async () => {
    using _reset = resetRightPanelStore();
    const row = commandItem("cmd-late", "git log -n 5", "late-output", 0);
    using thread = seedThread([]);
    const loader = vi.fn(async () => ({ ok: true }));
    const ctx = makeCtx();
    const folded = foldRow(["anchor-1"]);

    await using screen = await render(
      spotlightTree(ctx, [], { row: folded, loadDeferredWork: loader }),
    );
    await screen.getByRole("button", { name: "コマンド・スキル" }).click();
    expect(loader).toHaveBeenCalledOnce();

    thread.set([row]);
    await screen.rerender(
      spotlightTree(ctx, entriesOf([row]), { row: foldRow(), loadDeferredWork: loader }),
    );
    await screen.getByRole("button", { name: /CMD.*git log -n 5/ }).click();
    await expect.element(screen.getByText("late-output")).toBeInTheDocument();
    expect(k3Surfaces()).toHaveLength(1);
  });

  it("follows a running command to its result", async () => {
    using _reset = resetRightPanelStore();
    const running = {
      ...commandItem("cmd-live", "sleep 5 && false", "partial-output", 1),
      item: { ...commandItem("cmd-live", "sleep 5 && false", "partial-output", 1).item },
    } as OrchestrationV2ProjectedTurnItem;
    const runningRow = {
      ...running,
      item: { ...running.item, status: "running", exitCode: undefined, completedAt: null },
    } as OrchestrationV2ProjectedTurnItem;
    using thread = seedThread([runningRow]);

    await using screen = await render(spotlightTree(makeCtx(), entriesOf([runningRow])));
    await screen.getByRole("button", { name: "コマンド・スキル (1)" }).click();
    await screen.getByRole("button", { name: /CMD.*sleep 5/ }).click();
    await expect.element(screen.getByText("partial-output")).toBeInTheDocument();
    expect(screen.container.querySelector("[data-k3-command-detail]")?.textContent).not.toContain(
      "exit 1",
    );

    thread.set([commandItem("cmd-live", "sleep 5 && false", "final-output", 1)]);
    await expect.element(screen.getByText("final-output")).toBeInTheDocument();
    expect(screen.container.querySelector("[data-k3-command-detail]")?.textContent).toContain(
      "exit 1",
    );
  });

  it("explains a panel whose item the thread no longer holds, and survives a reload", async () => {
    using _reset = resetRightPanelStore();
    using _thread = seedThread([]);
    const surface = {
      id: "k3-command-detail",
      kind: "k3-command-detail",
      environmentId: ENV_ID,
      threadId: THREAD_REF.threadId,
      itemId: "gone",
    } as const;
    useRightPanelStore.getState().openK3CommandDetail(THREAD_REF, surface);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <ActivePanel />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByText("この項目は読み込まれていません。チャットで選び直してください。"))
      .toBeInTheDocument();

    const migrated = migratePersistedRightPanelState({
      byThreadKey: useRightPanelStore.getState().byThreadKey,
    });
    expect(migrated.byThreadKey[scopedThreadKey(THREAD_REF)]?.surfaces).toEqual([surface]);
  });

  it("navigates spotlight rows with j/k, syncs the right panel and highlight, and blurs on Escape", async () => {
    using _reset = resetRightPanelStore();
    const first = commandItem("cmd-nav-1", "aws sts get-caller-identity", "out-1", 0);
    const second = skillItem("skill-nav-2", "known");
    const third = commandItem("cmd-nav-3", "aws logs describe-log-groups", "out-3", 0);
    using _thread = seedThread([first, second, third]);

    await using screen = await render(spotlightTree(makeCtx(), entriesOf([first, second, third])));
    await screen.getByRole("button", { name: "コマンド・スキル (3)" }).click();

    const row1 = screen.container.querySelector<HTMLElement>(
      '[data-k3-spotlight-item="cmd-nav-1"] [data-k3-spotlight-row-trigger]',
    )!;
    const row2 = screen.container.querySelector<HTMLElement>(
      '[data-k3-spotlight-item="skill-nav-2"] [data-k3-spotlight-row-trigger]',
    )!;
    const row3 = screen.container.querySelector<HTMLElement>(
      '[data-k3-spotlight-item="cmd-nav-3"] [data-k3-spotlight-row-trigger]',
    )!;

    const press = (target: HTMLElement, key: string) => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };

    row1.click();
    expect(document.activeElement).toBe(row1);
    await expect.element(screen.getByText("out-1")).toBeInTheDocument();
    expect(row1.getAttribute("data-k3-spotlight-active")).toBe("true");
    expect(row2.getAttribute("data-k3-spotlight-active")).toBeNull();

    press(row1, "j");
    expect(document.activeElement).toBe(row2);
    const afterSecond = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      THREAD_REF,
    );
    expect(afterSecond).toMatchObject({
      kind: "file",
      relativePath: "/repo/.agents/skills/known/SKILL.md",
      tabMode: "preview",
    });
    await expect.element(row2).toHaveAttribute("data-k3-spotlight-active", "true");

    press(row2, "j");
    expect(document.activeElement).toBe(row3);
    await expect.element(screen.getByText("out-3")).toBeInTheDocument();
    await expect.element(row3).toHaveAttribute("data-k3-spotlight-active", "true");

    press(row3, "k");
    expect(document.activeElement).toBe(row2);
    press(row2, "k");
    expect(document.activeElement).toBe(row1);
    await expect.element(screen.getByText("out-1")).toBeInTheDocument();

    press(row1, "Escape");
    expect(document.activeElement).not.toBe(row1);
  });

  it("still navigates with j/k when focus leaves the row button, ignores inputs, and resets on Escape", async () => {
    using _reset = resetRightPanelStore();
    const first = commandItem("cmd-win-1", "aws sts get-caller-identity", "win-out-1", 0);
    const second = commandItem("cmd-win-2", "aws ecs list-clusters", "win-out-2", 0);
    using _thread = seedThread([first, second]);

    await using screen = await render(
      <>
        {spotlightTree(makeCtx(), entriesOf([first, second]))}
        <input aria-label="Composer stub" />
      </>,
    );
    await screen.getByRole("button", { name: "コマンド・スキル (2)" }).click();

    const row1 = screen.container.querySelector<HTMLElement>(
      '[data-k3-spotlight-item="cmd-win-1"] [data-k3-spotlight-row-trigger]',
    )!;
    const row2 = screen.container.querySelector<HTMLElement>(
      '[data-k3-spotlight-item="cmd-win-2"] [data-k3-spotlight-row-trigger]',
    )!;
    const input = screen.container.querySelector<HTMLInputElement>("input")!;

    const press = (target: EventTarget, key: string) => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };

    row1.click();
    await expect.element(screen.getByText("win-out-1")).toBeInTheDocument();

    row1.blur();
    expect(document.activeElement).toBe(document.body);

    press(document.body, "j");
    expect(document.activeElement).toBe(row2);
    await expect.element(screen.getByText("win-out-2")).toBeInTheDocument();

    input.focus();
    press(input, "k");
    await expect.element(screen.getByText("win-out-2")).toBeInTheDocument();

    input.blur();
    press(document.body, "Escape");
    press(document.body, "k");
    await expect.element(screen.getByText("win-out-2")).toBeInTheDocument();

    row1.click();
    await expect.element(screen.getByText("win-out-1")).toBeInTheDocument();
    row1.blur();
    press(document.body, "j");
    await expect.element(screen.getByText("win-out-2")).toBeInTheDocument();
  });
});
