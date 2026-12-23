import { useSyncLayout } from "@legendapp/list/react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  PanelRightOpenIcon,
  TerminalIcon,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { isEditableFocused } from "../../lib/editableFocus";
import { isTerminalFocused } from "../../lib/terminalFocus";
import {
  selectActiveRightPanelSurface,
  useRightPanelStore,
  type RightPanelSurface,
} from "../../rightPanelStore";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  K3BadgeChip,
  K3CommandItemDetail,
  K3SkillDetail,
  K3UrlDetail,
  type K3InspectorProps,
} from "../commandDetail/K3SpotlightDetailBody";
import {
  classifyK3Selection,
  k3UrlLinks,
  type K3SelectionAction,
  type K3SelectionContext,
} from "../commandDetail/selection";
import { adaptTurnFoldRow, type K3SpotlightItem, type MessagesTimelineRow } from "./adapter";
import { K3CommandSpotlightCtx } from "./K3CommandSpotlightProvider";
import { normalizeSingleLine } from "./liveLabel";
import {
  findActiveSpotlightIndex,
  isInsideSpotlightOverlay,
  isSpotlightActionActive,
  resolveSpotlightNavKey,
  stepSpotlightIndex,
} from "./navigation";

const EMPTY_ITEMS: ReadonlyArray<K3SpotlightItem> = [];

function openSpotlightSelection(
  action: K3SelectionAction,
  ctx: K3SelectionContext,
  options: { readonly fromKeyboard: boolean; readonly onToggle?: () => void },
): void {
  if (action.kind === "open-file" && ctx.threadRef) {
    useRightPanelStore
      .getState()
      .openFile(ctx.threadRef, action.path, undefined, options.fromKeyboard ? "preview" : "kept");
  } else if (action.kind === "detail-panel") {
    useRightPanelStore.getState().openK3CommandDetail(action.ref, action.surface);
  } else if (!options.fromKeyboard) {
    options.onToggle?.();
  }
}

function K3SpotlightRowItem({
  item,
  expanded,
  activeSurface,
  onActivateRow,
  onToggle,
}: {
  readonly item: K3SpotlightItem;
  readonly expanded: boolean;
  readonly activeSurface: RightPanelSurface | null;
  readonly onActivateRow: () => void;
  readonly onToggle: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const action = classifyK3Selection(item, ctx);
  const isActive = isSpotlightActionActive(action, activeSurface);
  const summaryLine = normalizeSingleLine(item.summary);

  if (action.kind === "external-link") {
    const directLink = k3UrlLinks(item).safeLinks[0]!;
    return (
      <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
        <a
          href={directLink.url}
          target="_blank"
          rel="noopener noreferrer"
          data-k3-spotlight-row-trigger=""
          className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-xs text-foreground/90 transition-colors hover:bg-muted/50 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <K3BadgeChip badge={item.badge} />
          <code className="min-w-0 flex-1 truncate font-mono text-2xs">
            {directLink.title ?? directLink.url}
          </code>
          <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </a>
      </li>
    );
  }

  const opensElsewhere = action.kind === "open-file" || action.kind === "detail-panel";
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    const doc = event.currentTarget.ownerDocument;
    if (doc.activeElement instanceof HTMLElement && doc.activeElement !== event.currentTarget) {
      doc.activeElement.blur();
    }
    event.currentTarget.focus({ preventScroll: true });
    onActivateRow();
    openSpotlightSelection(action, ctx, { fromKeyboard: false, onToggle });
  };
  const inspector: K3InspectorProps = {
    environmentId: ctx.activeThreadEnvironmentId,
    cwd: ctx.markdownCwd,
    workspaceRoot: ctx.workspaceRoot,
    source: ctx.turnItemSource,
    onImageExpand: ctx.onImageExpand,
    onOpenToolDiff: ctx.onOpenToolDiff,
  };

  return (
    <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
      <button
        type="button"
        data-k3-spotlight-row-trigger=""
        data-k3-spotlight-active={isActive ? "true" : undefined}
        aria-current={isActive ? "true" : undefined}
        aria-expanded={opensElsewhere ? undefined : expanded}
        onClick={handleClick}
        className={`flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 ${
          isActive
            ? "bg-accent/70 text-foreground ring-1 ring-inset ring-ring/50"
            : "text-foreground/90 hover:bg-muted/50"
        }`}
      >
        <K3BadgeChip badge={item.badge} />
        <code className="min-w-0 flex-1 truncate font-mono text-2xs">{summaryLine}</code>
        {item.exitCode !== undefined && item.exitCode !== 0 ? (
          <code className="shrink-0 rounded bg-destructive/15 px-1 py-px font-mono text-3xs text-destructive">
            {`exit ${item.exitCode}`}
          </code>
        ) : null}
        {action.kind === "open-file" ? (
          <FileTextIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        ) : action.kind === "detail-panel" ? (
          <PanelRightOpenIcon
            aria-hidden="true"
            className="size-3 shrink-0 text-muted-foreground"
          />
        ) : expanded ? (
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        )}
      </button>
      {!opensElsewhere && expanded ? (
        item.category === "skill" ? (
          <div
            data-k3-spotlight-detail={item.id}
            className="ms-4 mt-1 rounded border border-border/50 bg-background/80 p-2 font-mono text-2xs text-foreground/85"
          >
            <K3SkillDetail item={item} />
          </div>
        ) : (
          <div
            data-k3-spotlight-detail={item.id}
            className="ms-4 mt-1 space-y-1.5 rounded border border-border/50 bg-background/80 p-2 text-xs"
          >
            {item.category === "url" ? (
              <K3UrlDetail item={item} inspector={inspector} />
            ) : (
              <K3CommandItemDetail item={item} inspector={inspector} />
            )}
          </div>
        )
      ) : null}
    </li>
  );
}

export interface K3TurnSpotlightHostProps {
  readonly row: Extract<MessagesTimelineRow, { kind: "turn-fold" }>;
  readonly children: ReactNode;
}

export function K3TurnSpotlightHost({ row, children }: K3TurnSpotlightHostProps) {
  const ctx = use(TimelineRowCtx);
  const spotlight = use(K3CommandSpotlightCtx);
  const syncLayout = useSyncLayout();
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    reportFailure: false,
  });

  const foldInfo = adaptTurnFoldRow(row);
  const items = spotlight.itemsByRunKey.get(foldInfo.runKey) ?? EMPTY_ITEMS;
  const turnKey = foldInfo.runKey;
  const expanded = spotlight.expandedTurnKeys.has(turnKey);
  const wasDeferredLoaded = spotlight.loadedDeferredTurnKeys.has(turnKey);
  const anchorsKey = foldInfo.deferredWorkItemIds.join("\n");
  const activeSurface = useRightPanelStore((state) =>
    expanded ? selectActiveRightPanelSurface(state.byThreadKey, ctx.threadRef) : null,
  );
  const actions = expanded ? items.map((item) => classifyK3Selection(item, ctx)) : [];
  const activeIndex = expanded ? findActiveSpotlightIndex(actions, activeSurface) : -1;
  const listRef = useRef<HTMLUListElement>(null);
  const navDismissedRef = useRef(false);
  const [navDismissed, setNavDismissed] = useState(false);

  const setNavDismissedSync = (value: boolean) => {
    navDismissedRef.current = value;
    setNavDismissed(value);
  };

  const stepFromIndex = (currentIndex: number, direction: "next" | "prev") => {
    const nextIndex = stepSpotlightIndex(currentIndex, direction, items.length);
    if (nextIndex === null) return;
    setNavDismissedSync(false);
    spotlight.setActiveNavTurnKey(turnKey);
    const triggers = listRef.current
      ? Array.from(listRef.current.querySelectorAll<HTMLElement>("[data-k3-spotlight-row-trigger]"))
      : [];
    const nextTrigger = triggers[nextIndex];
    nextTrigger?.focus({ preventScroll: true });
    nextTrigger?.scrollIntoView({ block: "nearest" });
    const nextAction = actions[nextIndex];
    if (nextAction) {
      openSpotlightSelection(nextAction, ctx, { fromKeyboard: true });
    }
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    const intent = resolveSpotlightNavKey({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      isComposing: event.nativeEvent.isComposing,
    });
    if (intent === null) return;
    const trigger =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>("[data-k3-spotlight-row-trigger]")
        : null;
    if (!trigger || !event.currentTarget.contains(trigger)) return;

    event.preventDefault();
    event.stopPropagation();

    if (intent === "blur") {
      setNavDismissedSync(true);
      spotlight.setActiveNavTurnKey(null);
      trigger.blur();
      return;
    }

    const triggers = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[data-k3-spotlight-row-trigger]"),
    );
    stepFromIndex(triggers.indexOf(trigger), intent);
  };

  const canHandleWindowNav =
    expanded &&
    items.length > 0 &&
    activeIndex >= 0 &&
    !navDismissed &&
    (spotlight.activeNavTurnKey === null || spotlight.activeNavTurnKey === turnKey);

  const onWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || navDismissedRef.current) return;
    const list = listRef.current;
    const doc = list?.ownerDocument ?? document;
    if (
      isEditableFocused(event.target) ||
      isEditableFocused(doc.activeElement) ||
      isTerminalFocused(doc) ||
      isInsideSpotlightOverlay(event.target) ||
      isInsideSpotlightOverlay(doc.activeElement)
    ) {
      return;
    }
    const intent = resolveSpotlightNavKey({
      key: event.key,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      isComposing: event.isComposing,
    });
    if (intent === null) return;

    event.preventDefault();
    event.stopPropagation();

    if (intent === "blur") {
      setNavDismissedSync(true);
      spotlight.setActiveNavTurnKey(null);
      if (doc.activeElement instanceof HTMLElement && list?.contains(doc.activeElement)) {
        doc.activeElement.blur();
      }
      return;
    }

    const triggers = list
      ? Array.from(list.querySelectorAll<HTMLElement>("[data-k3-spotlight-row-trigger]"))
      : [];
    const focusedTrigger =
      doc.activeElement instanceof HTMLElement
        ? doc.activeElement.closest<HTMLElement>("[data-k3-spotlight-row-trigger]")
        : null;
    const focusedIndex =
      focusedTrigger && list?.contains(focusedTrigger) ? triggers.indexOf(focusedTrigger) : -1;
    stepFromIndex(focusedIndex >= 0 ? focusedIndex : activeIndex, intent);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a window keydown listener while a row is active, so j/k still work after focus leaves the list.
  useEffect(() => {
    if (!canHandleWindowNav) return;
    const view = listRef.current?.ownerDocument.defaultView ?? window;
    view.addEventListener("keydown", onWindowKeyDown);
    return () => {
      view.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [canHandleWindowNav]);

  const [failed, setFailed] = useState(false);

  const scopedRef = parseScopedThreadKey(ctx.routeThreadKey);
  const environmentId = scopedRef?.environmentId ?? ctx.threadRef?.environmentId;
  const threadId = scopedRef?.threadId ?? ctx.threadRef?.threadId;

  const startDeferredFetch = (isCancelled?: () => boolean) => {
    if (!anchorsKey || environmentId === undefined || threadId === undefined) return;
    const requestThreadKey = spotlight.threadKey;
    const loadAnchor = (workAnchorId: string) => {
      if (spotlight.loadDeferredWork) {
        return spotlight.loadDeferredWork({
          environmentId,
          threadId,
          workAnchorId,
        });
      }
      return loadEarlierHistory({
        environmentId,
        input: { threadId, workAnchorId },
      }).then((result) => ({
        ok: result._tag !== "Failure" && result.value._tag !== "error",
      }));
    };

    void Promise.all(anchorsKey.split("\n").map(loadAnchor))
      .then((results) => {
        if (isCancelled?.()) return;
        const hasFailure = results.some((result) => !result.ok);
        setFailed(hasFailure);
        if (!hasFailure) {
          spotlight.markDeferredLoaded(turnKey, requestThreadKey);
        }
        syncLayout();
      })
      .catch(() => {
        if (isCancelled?.()) return;
        setFailed(true);
        syncLayout();
      });
  };

  const loadOnExpand = useEffectEvent(startDeferredFetch);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restored/remounted expanded deferred turns and paginated deferred anchors must fetch their server history.
  useEffect(() => {
    if (!expanded || !anchorsKey || environmentId === undefined || threadId === undefined) return;
    let cancelled = false;
    loadOnExpand(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [expanded, anchorsKey, environmentId, threadId]);

  const loading =
    expanded &&
    anchorsKey !== "" &&
    environmentId !== undefined &&
    threadId !== undefined &&
    !failed;
  const loadError =
    expanded &&
    anchorsKey !== "" &&
    (failed || environmentId === undefined || threadId === undefined);

  const handleRetry = () => {
    setFailed(false);
    startDeferredFetch();
  };

  const handleToggle = () => {
    const nextExpanded = !expanded;
    ctx.onToggleWorkEntry(row.id);
    setFailed(false);
    setNavDismissedSync(false);
    if (!nextExpanded && spotlight.activeNavTurnKey === turnKey) {
      spotlight.setActiveNavTurnKey(null);
    }
    spotlight.setTurnExpanded(turnKey, nextExpanded);
    syncLayout();
  };

  if (items.length === 0 && !foldInfo.hasDeferredWork && !(expanded && wasDeferredLoaded)) {
    return <>{children}</>;
  }

  const toggleLabel =
    !foldInfo.hasDeferredWork && items.length > 0
      ? `コマンド・スキル (${items.length})`
      : "コマンド・スキル";

  return (
    <div className="min-w-0">
      {children}
      <div className="mt-1 px-0.5" data-k3-turn-spotlight={turnKey}>
        <button
          type="button"
          aria-expanded={expanded}
          aria-busy={loading}
          data-scroll-anchor-ignore
          data-k3-turn-spotlight-toggle={turnKey}
          onClick={handleToggle}
          className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums transition-colors hover:bg-muted/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <TerminalIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{toggleLabel}</span>
          {expanded ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
          ) : (
            <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
          )}
        </button>

        {expanded ? (
          <div
            data-k3-turn-spotlight-panel={turnKey}
            className="mt-1 rounded-md border border-border/60 bg-muted/20 p-1.5"
          >
            {loading ? (
              <div role="status" className="px-1.5 py-1 text-xs text-muted-foreground">
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese spotlight label */}
                読み込み中…
              </div>
            ) : null}

            {loadError ? (
              <div
                role="status"
                className="flex items-center gap-2 px-1.5 py-1 text-xs text-destructive"
              >
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese spotlight label */}
                <span>読み込みに失敗しました。</span>
                {environmentId !== undefined && threadId !== undefined ? (
                  <button
                    type="button"
                    onClick={handleRetry}
                    className="cursor-pointer rounded border border-destructive/40 px-1.5 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese spotlight label */}
                    再試行
                  </button>
                ) : null}
              </div>
            ) : null}

            {!loading && !loadError && !foldInfo.hasDeferredWork && items.length === 0 ? (
              <div className="px-1.5 py-1 text-xs text-muted-foreground">
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese spotlight label */}
                コマンド・スキルはありません
              </div>
            ) : null}

            {items.length > 0 ? (
              <ul ref={listRef} className="space-y-0.5" onKeyDown={handleListKeyDown}>
                {items.map((item) => (
                  <K3SpotlightRowItem
                    key={item.id}
                    item={item}
                    expanded={spotlight.expandedItemIds.has(item.id)}
                    activeSurface={activeSurface}
                    onActivateRow={() => {
                      setNavDismissedSync(false);
                      spotlight.setActiveNavTurnKey(turnKey);
                    }}
                    onToggle={() => {
                      ctx.onToggleWorkEntry(row.id);
                      spotlight.toggleItem(item.id);
                      syncLayout();
                    }}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
