import appCss from "../../../index.css?inline";
import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { resolveAdjacentThreadId } from "../../../components/Sidebar.logic";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "../../../components/sidebar/SidebarListMarkers";
import { SidebarContent, SidebarGroup } from "../../../components/ui/sidebar";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { attachSidebarTree } from "../../../lib/sidebarTree";
import { buildSidebarProjectSnapshots } from "../../../sidebarProjectGrouping";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import type { Project } from "../../../types";
import { K3_SIDEBAR_INBOX_EXPANDED_KEY, setK3SidebarInboxEnabled } from "../config";
import {
  K3SidebarInboxEmptyRow,
  K3SidebarInboxHeader,
  K3SidebarInboxRow,
  K3SidebarScopeHeader,
  K3SidebarShelf,
  K3SidebarShelfHeader,
  useK3SidebarInbox,
} from "../index";

const ENV_ID = EnvironmentId.make("local");
const PROJECT_ID = ProjectId.make("proj-inbox");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const NOW = "2026-12-18T12:00:00.000Z";

function makeShell(
  id: string,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  return presentThreadShell(ENV_ID, {
    id: threadId,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: PROVIDER_ID,
    modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: DateTime.makeUnsafe("2026-12-18T09:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-18T11:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    deletedAt: null,
    ...overrides,
  });
}

function keyOf(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function makeFixtureThreads() {
  const approval = makeShell("t-approval", "配布の承認", {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("req-approval"),
      kind: "command",
      createdAt: DateTime.makeUnsafe("2026-12-18T11:05:00.000Z"),
    },
  });
  const decision = makeShell("t-decision", "公開範囲の確認", {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("req-decision"),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe("2026-12-18T11:10:00.000Z"),
    },
  });
  const report = makeShell("t-report", "検索の速度調査", {
    latestRunId: RunId.make("run-report"),
    status: "completed",
    latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
    lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
  });
  const viewed = makeShell("t-viewed", "通知の見直し", {
    latestRunId: RunId.make("run-viewed"),
    status: "completed",
    latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:39:00.000Z"),
  });
  const working = makeShell("t-working", "自動テストを実行中", {
    latestRunId: RunId.make("run-working"),
    activeRunId: RunId.make("run-working"),
    status: "running",
  });
  return { approval, decision, report, viewed, working };
}

function InboxHarness(props: {
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingThreads?: readonly EnvironmentThreadShell[];
  readonly initialRouteKey?: string | null;
  readonly theme?: "dark" | "light";
  readonly widthPx?: number;
}) {
  const [routeKey, setRouteKey] = useState<string | null>(props.initialRouteKey ?? null);
  const [workingExpanded, setWorkingExpanded] = useState(true);
  const [settledExpanded, setSettledExpanded] = useState(false);
  const workingThreads = props.workingThreads ?? [];
  const k3Inbox = useK3SidebarInbox({
    active: true,
    activeThreads: props.activeThreads,
    allThreads: [...props.activeThreads, ...workingThreads],
    routeRowThreadKey: routeKey,
    snoozeNow: NOW,
  });

  const orderedKeys = [
    ...k3Inbox.visibleActiveThreads.map(keyOf),
    ...(workingExpanded ? workingThreads.map(keyOf) : []),
  ];

  const handleClick = (event: ReactMouseEvent, ref: ScopedThreadRef) => {
    const key = scopedThreadKey(ref);
    if (event.shiftKey) {
      useThreadSelectionStore.getState().rangeSelectTo(key, orderedKeys, routeKey);
      return;
    }
    useThreadSelectionStore.getState().clearSelection();
    setRouteKey(key);
  };

  const handleNext = () => {
    const next = resolveAdjacentThreadId({
      threadIds: orderedKeys,
      currentThreadId: routeKey,
      direction: "next",
    });
    if (next) setRouteKey(next);
  };

  const model = k3Inbox.model;
  let lastKey: string | null = null;
  let bandEndKey: string | null = null;
  if (model !== null) {
    let lastBand: string | null = null;
    let hasAfter = false;
    for (const item of model.items) {
      lastKey = item.threadKey;
      if (item.isAttentionBand) {
        lastBand = item.threadKey;
        hasAfter = false;
      } else if (lastBand !== null) {
        hasAfter = true;
      }
    }
    if (lastBand !== null && hasAfter) bandEndKey = lastBand;
  }

  return (
    <I18nProvider>
      <div
        className={
          props.theme === "light"
            ? "flex flex-col bg-sidebar p-2 text-sidebar-foreground"
            : "dark flex flex-col bg-sidebar p-2 text-sidebar-foreground"
        }
        style={{ width: `${props.widthPx ?? 256}px` }}
      >
        <div data-testid="harness-route">{routeKey ?? "none"}</div>
        <button type="button" data-testid="harness-next" onClick={handleNext}>
          next
        </button>
        <button type="button" data-testid="harness-clear-route" onClick={() => setRouteKey(null)}>
          clear
        </button>
        <DndContext>
          <SortableContext items={orderedKeys}>
            <ul
              ref={attachSidebarTree}
              role="presentation"
              data-k3-sidebar-inbox-list={k3Inbox.enabled ? "true" : undefined}
              className="relative flex flex-col gap-px"
            >
              {k3Inbox.enabled && model !== null ? (
                <>
                  <K3SidebarInboxHeader
                    counts={model.counts}
                    expanded={k3Inbox.expanded}
                    onToggle={k3Inbox.toggleExpanded}
                  />
                  {k3Inbox.expanded && model.counts.total === 0 ? <K3SidebarInboxEmptyRow /> : null}
                  {k3Inbox.expanded
                    ? model.items.map((item) => (
                        <K3SidebarInboxRow
                          key={item.threadKey}
                          thread={item.thread}
                          threadKey={item.threadKey}
                          category={item.category}
                          statusKind={item.statusKind}
                          isAttentionBand={item.isAttentionBand}
                          viewedAtMs={item.viewedAtMs}
                          canSnoozeRow={item.canSnoozeRow}
                          isLastInInbox={item.threadKey === lastKey}
                          isBandEnd={item.threadKey === bandEndKey}
                          sortableId={item.threadKey}
                          sortableDisabled
                          contextDrag={false}
                          settlementSupported
                          snoozeSupported
                          dropVerb={null}
                          sweepAction={null}
                          isActive={routeKey === item.threadKey}
                          isRouteThread={routeKey === item.threadKey}
                          jumpLabel={null}
                          projectDisplayName="inbox-demo"
                          timestampFormat="24-hour"
                          isRenaming={false}
                          renamingTitle=""
                          onThreadClick={handleClick}
                          onThreadActivate={(ref) => setRouteKey(scopedThreadKey(ref))}
                          onStartRename={() => {}}
                          onRenameTitleChange={() => {}}
                          onCommitRename={() => {}}
                          onCancelRename={() => {}}
                          onContextMenu={() => {}}
                          onSettle={() => {}}
                          onActionSweepStart={() => {}}
                          onSnooze={() => {}}
                        />
                      ))
                    : null}
                </>
              ) : (
                props.activeThreads.map((thread) => (
                  <li key={keyOf(thread)} data-testid="fallback-active-row" className="list-none">
                    {thread.title}
                  </li>
                ))
              )}

              {workingThreads.length > 0 ? (
                <SidebarSectionHeader
                  marker="working-header"
                  label="Working"
                  count={workingThreads.length}
                  toggle={{
                    expanded: workingExpanded,
                    onToggle: () => setWorkingExpanded((v) => !v),
                  }}
                />
              ) : null}
              <SidebarSectionHeader
                marker="settled-header"
                label="Settled"
                count={1}
                toggle={{
                  expanded: settledExpanded,
                  onToggle: () => setSettledExpanded((v) => !v),
                }}
              />
            </ul>
          </SortableContext>
        </DndContext>
      </div>
    </I18nProvider>
  );
}

function setupEnvironment() {
  const stack = new DisposableStack();
  const prevExpanded = window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY);
  window.localStorage.removeItem(K3_SIDEBAR_INBOX_EXPANDED_KEY);
  setK3SidebarInboxEnabled(true);
  useThreadSelectionStore.getState().clearSelection();

  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);

  stack.defer(() => {
    style.remove();
    useThreadSelectionStore.getState().clearSelection();
    setK3SidebarInboxEnabled(true);
    if (prevExpanded === null) window.localStorage.removeItem(K3_SIDEBAR_INBOX_EXPANDED_KEY);
    else window.localStorage.setItem(K3_SIDEBAR_INBOX_EXPANDED_KEY, prevExpanded);
  });
  return stack;
}

describe("K3 sidebar inbox browser behavior", () => {
  it("starts collapsed by default when unsaved, then renders agreed dark/light inbox layout, counts, continuous band, deferred demotion, collapse skipping, and shift range selection", async () => {
    using _env = setupEnvironment();
    const fx = makeFixtureThreads();

    await using screen = await render(
      <InboxHarness
        activeThreads={[fx.viewed, fx.report, fx.decision, fx.approval]}
        workingThreads={[fx.working]}
      />,
    );

    const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBeNull();
    await expect.element(screen.getByTestId("k3-sidebar-inbox-total-count")).toHaveTextContent("4");
    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-decision-count"))
      .toHaveTextContent("判断待ち2");
    expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]')).toHaveLength(
      0,
    );

    // Manual expand opens inbox and persists saved state
    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("true");

    const rows = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]'),
    );
    expect(rows.map((el) => el.dataset.sidebarRow)).toEqual([
      keyOf(fx.approval),
      keyOf(fx.decision),
      keyOf(fx.report),
      keyOf(fx.viewed),
    ]);

    // Check unified dimensions (~36px header, ~41px row) and clean non-tinted row surface
    const headerRect = toggle.element().getBoundingClientRect();
    const row0Rect = rows[0]!.getBoundingClientRect();
    expect(headerRect.height).toBeGreaterThanOrEqual(35);
    expect(headerRect.height).toBeLessThanOrEqual(38);
    expect(Math.round(row0Rect.height)).toBe(41);
    expect(rows[0]!.dataset.k3InboxBand).toBe("true");
    expect(rows[1]!.dataset.k3InboxBand).toBe("true");
    expect(rows[1]!.dataset.k3InboxBandEnd).toBe("true");
    expect(rows[2]!.dataset.k3InboxBand).toBe("false");
    expect(rows[2]!.querySelector('[data-testid="k3-sidebar-inbox-unread-dot"]')).not.toBeNull();
    expect(getComputedStyle(rows[0]!).backgroundColor).toBe("rgba(0, 0, 0, 0)");

    // Focusing a row via keyboard keeps its right-side Japanese status visible (only hover or focusing action buttons swaps in controls)
    rows[0]!.focus();
    const focusedStatus = rows[0]!.querySelector<HTMLElement>(
      '[data-testid="k3-sidebar-inbox-row-status"]',
    )!;
    expect(getComputedStyle(focusedStatus).opacity).toBe("1");

    // Opening approval does not clear approval status or decision count, and applies 6px rounded active tint
    await userEvent.click(page.elementLocator(rows[0]!));
    await expect.element(screen.getByTestId("harness-route")).toHaveTextContent(keyOf(fx.approval));
    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-decision-count"))
      .toHaveTextContent("判断待ち2");
    expect(getComputedStyle(rows[0]!).borderRadius).toBe("6px");
    expect(getComputedStyle(rows[0]!).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

    // Shift+Click selects unified range order (approval -> decision -> report)
    await userEvent.click(page.elementLocator(rows[2]!), { modifiers: ["Shift"] });
    expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
      keyOf(fx.approval),
      keyOf(fx.decision),
      keyOf(fx.report),
    ]);

    // Opening unread report immediately removes its unread dot while keeping its slot
    await userEvent.click(page.elementLocator(rows[2]!));
    await expect.element(screen.getByTestId("harness-route")).toHaveTextContent(keyOf(fx.report));
    const rowsWhileOpen = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]'),
    );
    expect(rowsWhileOpen[2]!.dataset.sidebarRow).toBe(keyOf(fx.report));
    expect(
      rowsWhileOpen[2]!.querySelector('[data-testid="k3-sidebar-inbox-unread-dot"]'),
    ).toBeNull();

    // Collapse preserves counts and hides inbox items; keyboard focus and traversal skip closed rows
    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("false");
    await expect.element(screen.getByTestId("k3-sidebar-inbox-total-count")).toHaveTextContent("4");
    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-decision-count"))
      .toHaveTextContent("判断待ち2");
    expect(screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]')).toHaveLength(
      0,
    );

    // ArrowDown from collapsed inbox header moves focus straight to Working shelf header
    (toggle.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-sidebar-row")).toBe("shelf:working");

    // From a route outside the closed inbox (null), next jumps straight to Working, skipping closed inbox rows
    await userEvent.click(screen.getByTestId("harness-clear-route"));
    await userEvent.click(screen.getByTestId("harness-next"));
    await expect.element(screen.getByTestId("harness-route")).toHaveTextContent(keyOf(fx.working));
  });

  it("restores saved inbox open/closed state across mounts without resetting on launch", async () => {
    using _env = setupEnvironment();
    const fx = makeFixtureThreads();

    window.localStorage.setItem(K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    {
      await using screen = await render(<InboxHarness activeThreads={[fx.approval, fx.report]} />);
      const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]'),
      ).toHaveLength(2);
      await userEvent.click(toggle);
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(window.localStorage.getItem(K3_SIDEBAR_INBOX_EXPANDED_KEY)).toBe("false");
    }

    {
      await using screen = await render(<InboxHarness activeThreads={[fx.approval, fx.report]} />);
      const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.container.querySelectorAll('[data-testid="k3-sidebar-inbox-row"]'),
      ).toHaveLength(0);
    }
  });

  it("prevents double borders under external K3 theme CSS, supports standalone disable, and handles narrow width with long titles and large counts", async () => {
    using _env = setupEnvironment();
    const externalThemeStyle = document.createElement("style");
    externalThemeStyle.textContent = `
      li[data-thread-item][data-sidebar-section="active"] > div {
        border: 2px solid rgb(255, 0, 0);
        box-shadow: 0 0 0 3px rgb(0, 255, 0);
      }
      li[data-sidebar-section],
      li[data-testid="sidebar-working-header"],
      li[data-testid="sidebar-settled-header"] {
        background: rgb(255, 0, 255);
        box-shadow: 0 4px 12px rgb(0, 0, 0);
        margin: 12px;
      }
    `;
    document.head.append(externalThemeStyle);
    using _cleanupStyle = { [Symbol.dispose]: () => externalThemeStyle.remove() };

    const longThreads = Array.from({ length: 125 }, (_, index) =>
      makeShell(
        `t-${index}`,
        `とても長い会話タイトルの確認用ケース番号_${index}_狭幅240pxでステータスや件数が切れないこと`,
        index < 12
          ? {
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make(`req-${index}`),
                kind: index < 5 ? "command" : "user_input",
                createdAt: DateTime.makeUnsafe(
                  new Date(Date.parse("2026-12-18T10:00:00.000Z") + index * 1000).toISOString(),
                ),
              },
            }
          : index < 30
            ? {
                latestRunId: RunId.make(`run-${index}`),
                status: "completed",
                latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
                lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
              }
            : {},
      ),
    );

    await using screen = await render(
      <InboxHarness activeThreads={longThreads} theme="light" widthPx={240} />,
    );

    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-total-count"))
      .toHaveTextContent("125");
    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-decision-count"))
      .toHaveTextContent("判断待ち12");

    const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
    const headerBtn = toggle.element();
    expect(headerBtn.scrollWidth).toBeLessThanOrEqual(headerBtn.clientWidth + 1);

    await userEvent.click(toggle);
    const firstRow = screen.container.querySelector<HTMLElement>(
      '[data-testid="k3-sidebar-inbox-row"]',
    )!;
    expect(getComputedStyle(firstRow).borderTopWidth).toBe("0px");
    expect(getComputedStyle(firstRow).boxShadow).toBe("none");
    expect(firstRow.scrollWidth).toBeLessThanOrEqual(firstRow.clientWidth + 1);

    // Standalone disable returns control cleanly to upstream active rendering
    await act(() => setK3SidebarInboxEnabled(false));
    expect(screen.container.querySelector('[data-testid="k3-sidebar-inbox-header"]')).toBeNull();
    expect(screen.container.querySelectorAll('[data-testid="fallback-active-row"]').length).toBe(
      125,
    );
  });

  it("renders empty inbox cleanly when Active has zero threads", async () => {
    using _env = setupEnvironment();
    await using screen = await render(<InboxHarness activeThreads={[]} />);
    const toggle = screen.getByTestId("k3-sidebar-inbox-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByTestId("k3-sidebar-inbox-total-count")).toHaveTextContent("0");
    expect(screen.container.querySelector('[data-testid="k3-sidebar-inbox-empty"]')).toBeNull();

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(screen.getByTestId("k3-sidebar-inbox-empty"))
      .toHaveTextContent("受信箱は空です");
  });

  it("aligns the empty label with the inbox title inside the shelf", async () => {
    using _env = setupEnvironment();
    await using screen = await render(
      <I18nProvider>
        <div className="dark w-64 bg-sidebar p-2 text-sidebar-foreground">
          <ul data-k3-sidebar-inbox-list="true">
            <K3SidebarShelf
              shelf="inbox"
              expanded
              hasBody
              header={
                <K3SidebarInboxHeader
                  counts={{
                    total: 0,
                    approval: 0,
                    decisionOnly: 0,
                    decision: 0,
                    unreadReport: 0,
                    viewed: 0,
                  }}
                  expanded
                  insideShelf
                  onToggle={() => {}}
                />
              }
            >
              <K3SidebarInboxEmptyRow />
            </K3SidebarShelf>
          </ul>
        </div>
      </I18nProvider>,
    );

    const title = screen.getByText("受信箱", { exact: true }).element();
    const emptyLabel = screen.getByText("受信箱は空です").element();
    expect(emptyLabel.getBoundingClientRect().left).toBeCloseTo(
      title.getBoundingClientRect().left,
      0,
    );
  });

  it("updates viewed order on revisit, clears stale mark-unread suppression after visit sync, and holds direct-link/late-arrival unread reports", async () => {
    using _env = setupEnvironment();
    window.localStorage.setItem(K3_SIDEBAR_INBOX_EXPANDED_KEY, "true");
    const olderViewed = makeShell("t-old-viewed", "古い閲覧済み", {
      latestRunId: RunId.make("run-old"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T09:30:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const newerViewed = makeShell("t-new-viewed", "新しい閲覧済み", {
      latestRunId: RunId.make("run-new"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T09:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:30:00.000Z"),
    });
    const report = makeShell("t-reread", "再未読テスト", {
      latestRunId: RunId.make("run-reread"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T10:00:00.000Z"),
    });
    const reportKey = keyOf(report);
    const olderKey = keyOf(olderViewed);
    const newerKey = keyOf(newerViewed);

    // Direct-link / late-arrival: mount with route already on report before report shell arrives
    await using screen = await render(
      <InboxHarness activeThreads={[olderViewed, newerViewed]} initialRouteKey={reportKey} />,
    );
    // Before report arrives, viewed order is newerViewed -> olderViewed
    const initialRows = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]'),
    );
    expect(initialRows.map((el) => el.dataset.sidebarRow)).toEqual([newerKey, olderKey]);

    // Late-arriving unread report matching current route establishes readHold immediately
    await screen.rerender(
      <InboxHarness
        activeThreads={[olderViewed, newerViewed, report]}
        initialRouteKey={reportKey}
      />,
    );
    const afterLateArrival = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]'),
    );
    // Held in the report slot (index 0) while active on route, without unread dot
    expect(afterLateArrival[0]!.dataset.sidebarRow).toBe(reportKey);
    expect(
      afterLateArrival[0]!.querySelector('[data-testid="k3-sidebar-inbox-unread-dot"]'),
    ).toBeNull();

    // Finding ①: clicking olderViewed moves away from report (releasing hold) AND promotes olderViewed after revisit dwell
    const olderRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${olderKey}"]`,
    )!;
    await userEvent.click(page.elementLocator(olderRow));
    await expect.element(screen.getByTestId("harness-route")).toHaveTextContent(olderKey);
    await expect
      .poll(
        () =>
          screen.container
            .querySelector<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]')
            ?.getAttribute("data-sidebar-row"),
        { timeout: 3500 },
      )
      .toBe(olderKey);

    // Finding ③: visit sync advances report.lastVisitedAt, then a second mark-unread (completedAt - 1ms)
    // from chat header or another device must restore unread_report rather than being suppressed
    const syncedReport = makeShell("t-reread", "再未読テスト", {
      latestRunId: RunId.make("run-reread"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:45:00.000Z"),
    });
    await screen.rerender(
      <InboxHarness
        activeThreads={[olderViewed, newerViewed, syncedReport]}
        initialRouteKey={reportKey}
      />,
    );
    const markedUnreadAgain = makeShell("t-reread", "再未読テスト", {
      latestRunId: RunId.make("run-reread"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-18T11:40:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-12-18T11:39:59.999Z"),
    });
    await screen.rerender(
      <InboxHarness
        activeThreads={[olderViewed, newerViewed, markedUnreadAgain]}
        initialRouteKey={reportKey}
      />,
    );
    const afterReUnread = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="k3-sidebar-inbox-row"]'),
    );
    expect(afterReUnread[0]!.dataset.sidebarRow).toBe(reportKey);
    expect(
      afterReUnread[0]!.querySelector('[data-testid="k3-sidebar-inbox-unread-dot"]'),
    ).not.toBeNull();
  });

  it("renders K3SidebarScopeHeader with icon and project name without prefix for single/multi scope, hides when empty or icon-collapsed", async () => {
    using _env = setupEnvironment();
    const makeProject = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId: ENV_ID,
      title,
      workspaceRoot: `/workspace/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        makeProject("proj-addness", "AddnessTech"),
        makeProject("proj-t3code", "T3 Code"),
        makeProject("proj-agents", "agents"),
      ],
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: ENV_ID,
      resolveEnvironmentLabel: () => null,
    });
    const addness = groups.find((g) => g.displayName === "AddnessTech")!;
    const t3code = groups.find((g) => g.displayName === "T3 Code")!;
    const agents = groups.find((g) => g.displayName === "agents")!;

    await using screen = await render(
      <div className="group dark w-64 bg-sidebar text-sidebar-foreground" data-collapsible="">
        <K3SidebarScopeHeader scopedProjectGroups={[]} />
      </div>,
    );
    expect(screen.container.querySelector('[data-testid="k3-sidebar-scope-header"]')).toBeNull();

    await screen.rerender(
      <div className="group dark w-64 bg-sidebar text-sidebar-foreground" data-collapsible="">
        <K3SidebarScopeHeader scopedProjectGroups={[addness]} />
      </div>,
    );
    const singleHeader = screen.getByTestId("k3-sidebar-scope-header").element();
    expect(
      singleHeader.querySelector('[data-testid="k3-sidebar-scope-header-label"]')?.textContent,
    ).toBe("AddnessTech");
    expect(singleHeader.textContent).not.toContain("Projects:");
    expect(singleHeader.textContent).not.toContain("プロジェクト:");
    const singleIcons = singleHeader.querySelectorAll<HTMLElement>(
      '[data-slot="project-monogram"]',
    );
    expect(singleIcons).toHaveLength(1);
    expect(Math.round(singleIcons[0]!.getBoundingClientRect().width)).toBe(24);
    expect(Math.round(singleIcons[0]!.getBoundingClientRect().height)).toBe(24);

    await screen.rerender(
      <div className="group dark w-64 bg-sidebar text-sidebar-foreground" data-collapsible="">
        <K3SidebarScopeHeader scopedProjectGroups={[addness, t3code, agents]} />
      </div>,
    );
    const multiHeader = screen.getByTestId("k3-sidebar-scope-header").element();
    expect(
      multiHeader.querySelector('[data-testid="k3-sidebar-scope-header-label"]')?.textContent,
    ).toBe("AddnessTech, T3 Code, agents");
    expect(multiHeader.textContent).not.toContain("Projects:");
    expect(multiHeader.textContent).not.toContain("プロジェクト:");
    expect(multiHeader.querySelectorAll('[data-slot="project-monogram"]')).toHaveLength(2);

    await screen.rerender(
      <div className="group dark w-64 bg-sidebar text-sidebar-foreground" data-collapsible="icon">
        <K3SidebarScopeHeader scopedProjectGroups={[addness]} />
      </div>,
    );
    const collapsedHeader = screen.container.querySelector<HTMLElement>(
      '[data-testid="k3-sidebar-scope-header"]',
    )!;
    expect(getComputedStyle(collapsedHeader).display).toBe("none");
  });

  it("keeps the inbox shelf top border inside scroll-area-viewport and matches collapsed shelf heights under legacy Ocean CSS", async () => {
    using _env = setupEnvironment();
    const oceanSheet = new CSSStyleSheet();
    oceanSheet.replaceSync(`
      [data-slot="sidebar-content"] ul[role="presentation"] {
        padding: 0;
      }
      [data-slot="sidebar-content"] ul[role="presentation"]:has(> li[data-testid="sidebar-active-placeholder"]) {
        padding-block-start: 9px !important;
      }
    `);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, oceanSheet];
    using _cleanupOcean = {
      [Symbol.dispose]: () => {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (sheet) => sheet !== oceanSheet,
        );
      },
    };

    await using screen = await render(
      <div className="dark flex h-96 w-64 flex-col bg-sidebar text-sidebar-foreground">
        <SidebarContent
          className="min-h-full"
          fixedHeader={
            <SidebarGroup className="z-[1]">
              <div className="h-8">Search</div>
            </SidebarGroup>
          }
        >
          <SidebarGroup className="flex-1" role="presentation">
            <DndContext>
              <SortableContext items={[]}>
                <ul
                  data-k3-sidebar-inbox-list="true"
                  role="presentation"
                  className="relative flex flex-1 flex-col gap-px"
                >
                  <SidebarDragBoundary
                    marker="pinned-header"
                    label="Pinned"
                    visible={false}
                    isDropTarget={false}
                  />
                  <SidebarDragBoundary
                    marker="pinned-divider"
                    label="Active"
                    visible={false}
                    isDropTarget={false}
                  />
                  <K3SidebarShelf
                    shelf="inbox"
                    expanded={false}
                    hasBody={false}
                    placeholder={
                      <SidebarSectionPlaceholder
                        marker="active-placeholder"
                        label="Active"
                        showHint={false}
                        isDropTarget={false}
                      />
                    }
                    header={
                      <K3SidebarInboxHeader
                        insideShelf
                        counts={{
                          total: 2,
                          decision: 1,
                          approval: 1,
                          decisionOnly: 0,
                          unreadReport: 1,
                          viewed: 0,
                        }}
                        expanded={false}
                        hasBodyRows={false}
                        onToggle={() => {}}
                      />
                    }
                  />
                  <li
                    aria-hidden
                    data-k3-shelf-spacer="true"
                    className="min-h-2.5 flex-1 shrink-0 list-none"
                  />
                  <K3SidebarShelf
                    shelf="working"
                    expanded={false}
                    hasBody={false}
                    header={
                      <K3SidebarShelfHeader
                        marker="working-header"
                        shelf="working"
                        label="Working"
                        count={1}
                        expanded={false}
                        onToggle={() => {}}
                      />
                    }
                  />
                  <K3SidebarShelf
                    shelf="settled"
                    expanded={false}
                    hasBody={false}
                    placeholder={
                      <SidebarSectionPlaceholder
                        marker="settled-placeholder"
                        label="Settled"
                        showHint={false}
                        isDropTarget={false}
                      />
                    }
                    header={
                      <K3SidebarShelfHeader
                        marker="settled-header"
                        shelf="settled"
                        label="Settled"
                        count={3}
                        expanded={false}
                        onToggle={() => {}}
                      />
                    }
                  />
                </ul>
              </SortableContext>
            </DndContext>
          </SidebarGroup>
        </SidebarContent>
      </div>,
    );

    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    const inboxShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="inbox"]')!;
    const workingShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="working"]')!;
    const settledShelf = screen.container.querySelector<HTMLElement>('[data-k3-shelf="settled"]')!;
    const placeholderList = inboxShelf.querySelector<HTMLElement>(
      'ul[role="presentation"]:not([data-k3-shelf-body="true"])',
    )!;

    const viewportRect = viewport.getBoundingClientRect();
    const inboxRect = inboxShelf.getBoundingClientRect();
    const workingRect = workingShelf.getBoundingClientRect();
    const settledRect = settledShelf.getBoundingClientRect();

    expect(inboxRect.top).toBeGreaterThanOrEqual(viewportRect.top + 0.5);
    expect(getComputedStyle(placeholderList).paddingTop).toBe("0px");
    expect(Math.abs(inboxRect.height - workingRect.height)).toBeLessThan(0.5);
    expect(Math.abs(inboxRect.height - settledRect.height)).toBeLessThan(0.5);
  });
});
