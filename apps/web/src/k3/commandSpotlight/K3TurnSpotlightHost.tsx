import { useSyncLayout } from "@legendapp/list/react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  TerminalIcon,
} from "lucide-react";
import { use, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { V2ItemInspector } from "../../components/chat/V2ItemInspector";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  adaptTurnFoldRow,
  resolveSkillOpenPath,
  type K3SpotlightItem,
  type MessagesTimelineRow,
} from "./adapter";
import { sanitizeExternalUrl } from "./classifier";
import { K3CommandSpotlightCtx } from "./K3CommandSpotlightProvider";
import { k3SpotlightBadgeClassName } from "./K3LiveCommandDecorator";
import { normalizeSingleLine } from "./liveLabel";

const EMPTY_ITEMS: ReadonlyArray<K3SpotlightItem> = [];

function formatFallbackArgs(item: K3SpotlightItem): string | null {
  if (item.input === undefined || item.input === null) return null;
  if (typeof item.input === "string") {
    const trimmed = item.input.trim();
    if (!trimmed || trimmed === item.rawCommand?.trim() || trimmed === item.commandText?.trim()) {
      return null;
    }
    return trimmed;
  }
  try {
    return JSON.stringify(item.input, null, 2);
  } catch {
    return String(item.input);
  }
}

function K3SpotlightItemFallbackDetail({ item }: { readonly item: K3SpotlightItem }) {
  const commandText = item.rawCommand ?? item.commandText;
  const argsText = formatFallbackArgs(item);
  const outputText = item.outputText ?? item.detailText;

  return (
    <div className="space-y-1.5 font-mono text-2xs leading-relaxed">
      {commandText ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 px-2 py-1 text-foreground select-text">
          {commandText}
        </pre>
      ) : null}
      {argsText ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/30 px-2 py-1 text-foreground/85 select-text">
          {argsText}
        </pre>
      ) : null}
      {outputText ? (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/20 px-2 py-1 text-muted-foreground select-text">
          {outputText}
        </pre>
      ) : null}
    </div>
  );
}

function K3SpotlightRowItem({
  item,
  expanded,
  onToggle,
}: {
  readonly item: K3SpotlightItem;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const badgeClass = cn(
    "shrink-0 rounded border px-1 py-px font-mono text-3xs leading-tight font-semibold tracking-wide",
    k3SpotlightBadgeClassName(item.badge),
  );
  const summaryLine = normalizeSingleLine(item.summary);

  if (item.category === "skill") {
    const skillPath = resolveSkillOpenPath(item, ctx.skills);
    const canOpenFile = ctx.threadRef !== null && skillPath !== null;
    const handleSkillClick = () => {
      if (ctx.threadRef && skillPath) {
        useRightPanelStore.getState().openFile(ctx.threadRef, skillPath);
        return;
      }
      onToggle();
    };

    return (
      <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
        <button
          type="button"
          aria-expanded={canOpenFile ? undefined : expanded}
          onClick={handleSkillClick}
          className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span className={badgeClass}>{item.badge}</span>
          <code className="min-w-0 flex-1 truncate font-mono text-2xs">{summaryLine}</code>
          {canOpenFile ? (
            <FileTextIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          ) : expanded ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground"
            />
          )}
        </button>
        {!canOpenFile && expanded ? (
          <div
            data-k3-spotlight-detail={item.id}
            className="ms-4 mt-1 rounded border border-border/50 bg-background/80 p-2 font-mono text-2xs text-foreground/85"
          >
            <div>{item.skillName ?? summaryLine}</div>
            {item.skillArgs ? (
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-muted-foreground select-text">
                {item.skillArgs}
              </pre>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  }

  if (item.category === "url") {
    const safeLinks = item.links.flatMap((link) => {
      const safeHref = sanitizeExternalUrl(link.url);
      return safeHref ? [{ ...link, url: safeHref }] : [];
    });
    const isSingleDirectUrl =
      safeLinks.length === 1 &&
      item.itemType !== "web_search" &&
      (!item.queryText || item.queryText === safeLinks[0]!.url);

    if (isSingleDirectUrl) {
      const directLink = safeLinks[0]!;
      return (
        <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
          <a
            href={directLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-xs text-foreground/90 transition-colors hover:bg-muted/50 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <span className={badgeClass}>{item.badge}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-2xs">
              {directLink.title ?? directLink.url}
            </code>
            <ExternalLinkIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground"
            />
          </a>
        </li>
      );
    }

    return (
      <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span className={badgeClass}>{item.badge}</span>
          <code className="min-w-0 flex-1 truncate font-mono text-2xs">{summaryLine}</code>
          {expanded ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground"
            />
          )}
        </button>
        {expanded ? (
          <div
            data-k3-spotlight-detail={item.id}
            className="ms-4 mt-1 space-y-1.5 rounded border border-border/50 bg-background/80 p-2 text-xs"
          >
            {safeLinks.length > 0 ? (
              <ul className="space-y-1">
                {safeLinks.map((link) => (
                  <li key={link.url} className="min-w-0">
                    <a
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex max-w-full items-center gap-1 font-medium text-foreground hover:underline"
                    >
                      <span className="truncate">{link.title ?? link.url}</span>
                      <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
                    </a>
                    {link.snippet ? (
                      <p className="mt-0.5 text-2xs text-muted-foreground">{link.snippet}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {item.projectedItem && safeLinks.length === 0 ? (
              <V2ItemInspector
                projectedItem={item.projectedItem}
                environmentId={ctx.activeThreadEnvironmentId}
                cwd={ctx.markdownCwd}
                workspaceRoot={ctx.workspaceRoot}
                source={ctx.turnItemSource}
                onImageExpand={ctx.onImageExpand}
                onOpenToolDiff={ctx.onOpenToolDiff}
              />
            ) : null}
            {!item.projectedItem && safeLinks.length === 0 ? (
              <K3SpotlightItemFallbackDetail item={item} />
            ) : null}
          </div>
        ) : null}
      </li>
    );
  }

  return (
    <li data-k3-spotlight-item={item.id} data-k3-spotlight-category={item.category}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className={badgeClass}>{item.badge}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-2xs">{summaryLine}</code>
        {item.exitCode !== undefined && item.exitCode !== 0 ? (
          <code className="shrink-0 rounded bg-destructive/15 px-1 py-px font-mono text-3xs text-destructive">
            {`exit ${item.exitCode}`}
          </code>
        ) : null}
        {expanded ? (
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        )}
      </button>
      {expanded ? (
        <div
          data-k3-spotlight-detail={item.id}
          className="ms-4 mt-1 space-y-1.5 rounded border border-border/50 bg-background/80 p-2 text-xs"
        >
          {item.exitCode !== undefined && (!item.projectedItem || item.exitCode === 0) ? (
            <div className="flex items-center gap-1.5">
              <code
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-3xs font-medium",
                  item.exitCode === 0
                    ? "bg-success/15 text-success"
                    : "bg-destructive/15 text-destructive",
                )}
              >
                {`exit ${item.exitCode}`}
              </code>
            </div>
          ) : null}
          {item.projectedItem ? (
            <V2ItemInspector
              projectedItem={item.projectedItem}
              environmentId={ctx.activeThreadEnvironmentId}
              cwd={ctx.markdownCwd}
              workspaceRoot={ctx.workspaceRoot}
              source={ctx.turnItemSource}
              onImageExpand={ctx.onImageExpand}
              onOpenToolDiff={ctx.onOpenToolDiff}
            />
          ) : (
            <K3SpotlightItemFallbackDetail item={item} />
          )}
        </div>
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
              <ul className="space-y-0.5">
                {items.map((item) => (
                  <K3SpotlightRowItem
                    key={item.id}
                    item={item}
                    expanded={spotlight.expandedItemIds.has(item.id)}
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
