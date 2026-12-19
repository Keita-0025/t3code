import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockOffIcon,
  CheckIcon,
  ClockIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  Undo2Icon,
} from "lucide-react";
import {
  memo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { T, useGT, useMessages } from "gt-react";

import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "~/lib/utils";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { textDirection } from "~/textDirection";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { makeWorkspaceFileDropHandlers } from "../../components/chat/workspaceFileDrop";
import {
  animateSidebarLayoutChanges,
  resolveSidebarRowAccessibility,
  setFileDragActive,
  type SidebarDropVerb,
} from "../../components/Sidebar.logic";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  type SnoozePreset,
} from "../../components/Sidebar.snooze";
import { requestCustomSnooze } from "../../components/customSnoozeDialogStore";
import {
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
  type SidebarSweepAction,
} from "../../components/sidebar/SidebarThreadRow";
import { useThreadIntentPrefetch } from "../../components/sidebar/useThreadIntentPrefetch";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { K3_SIDEBAR_INBOX_HEADER_ROW_ID } from "./K3SidebarInboxHeader";
import {
  formatK3InboxViewedLabel,
  resolveK3InboxStatusText,
  type K3InboxCategory,
  type K3InboxStatusKind,
} from "./model";

const DROP_VERB_LABELS: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      <T>Pin</T>
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      <T>Unpin</T>
    </>
  ),
  settle: (
    <>
      <CheckIcon aria-hidden className="size-3" />
      <T>Settle</T>
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      <T>Un-settle</T>
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      <T>Wake</T>
    </>
  ),
};

// Subscribes to minute ticks only inside rows displaying relative viewed timestamps.
function K3InboxViewedTimeText(props: { readonly viewedAtMs: number | null }) {
  const nowMinute = useNowMinute();
  return <>{formatK3InboxViewedLabel(props.viewedAtMs, Date.parse(`${nowMinute}:00.000Z`))}</>;
}

function K3InboxRenameInput(props: {
  readonly title: string;
  readonly onTitleChange: (title: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}) {
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread title`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm bg-card px-1.5 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground"
    />
  );
}

function K3InboxSnoozeButton(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  readonly timestampFormat: TimestampFormat;
  readonly environmentId: EnvironmentThreadShell["environmentId"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const presets = props.open
    ? // oxlint-disable-next-line react/purity -- Presets resolve only while the menu is open.
      resolveSnoozePresets(new Date(), props.timestampFormat, props.environmentId, messages)
    : [];
  return (
    <Menu open={props.open} onOpenChange={props.onOpenChange}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={gt`Snooze thread`}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                className="inline-flex h-6 cursor-pointer items-center rounded-sm bg-transparent px-1 text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground"
              />
            }
          />
        }
        label={<T>Snooze thread</T>}
      >
        <ClockIcon className="size-3" />
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              const picked = pickSnoozePreset(
                presets,
                preset.id,
                props.timestampFormat,
                props.environmentId,
              );
              if (picked) props.onSnooze(picked);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze();
            if (choice) props.onSnooze(choice);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export interface K3SidebarInboxRowProps {
  readonly thread: EnvironmentThreadShell;
  readonly threadKey: string;
  readonly category: K3InboxCategory;
  readonly statusKind: K3InboxStatusKind;
  readonly isAttentionBand: boolean;
  readonly viewedAtMs: number | null;
  readonly canSnoozeRow: boolean;
  readonly isLastInInbox: boolean;
  readonly isBandEnd: boolean;
  readonly sortableId: string;
  readonly sortableDisabled: boolean;
  readonly contextDrag: boolean;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly dropVerb: SidebarDropVerb | null;
  readonly sweepAction: SidebarSweepAction | null;
  readonly isActive: boolean;
  readonly isRouteThread: boolean;
  readonly revealRef?:
    | ((row: HTMLElement, threadKey: string) => (() => void) | undefined)
    | undefined;
  readonly jumpLabel: string | null;
  readonly projectDisplayName: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  readonly onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancelRename: () => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onSettle: (threadRef: ScopedThreadRef) => void;
  readonly onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  readonly onSnooze: (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
  ) => void;
  readonly onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
}

function statusTone(statusKind: K3InboxStatusKind): "decision" | "report" | "muted" | undefined {
  if (statusKind === "approval" || statusKind === "decision") return "decision";
  if (statusKind === "unread_report") return "report";
  if (statusKind === "viewed" || statusKind === "waiting") return "muted";
  return undefined;
}

function statusClassName(statusKind: K3InboxStatusKind): string {
  switch (statusKind) {
    case "approval":
    case "decision":
      return "font-semibold";
    case "unread_report":
      return "font-medium";
    case "failed":
      return "font-medium text-error-foreground";
    case "limited":
    case "woke":
      return "font-medium text-warning-foreground";
    case "working":
      return "font-medium text-info-foreground";
    default:
      return "font-normal";
  }
}

type K3SortableRowProps = {
  readonly listeners: ReturnType<typeof useSortable>["listeners"];
  readonly setNodeRef: ReturnType<typeof useSortable>["setNodeRef"];
  readonly effectiveTransform: ReturnType<typeof useSortable>["transform"];
  readonly effectiveTransition: ReturnType<typeof useSortable>["transition"];
  readonly dragging: boolean;
};

type K3SidebarInboxRowContentProps = Omit<
  K3SidebarInboxRowProps,
  "sortableId" | "sortableDisabled" | "contextDrag"
> &
  K3SortableRowProps;

export const K3SidebarInboxRow = memo(function K3SidebarInboxRow(props: K3SidebarInboxRowProps) {
  const { sortableId, sortableDisabled, contextDrag, ...contentProps } = props;
  const canOperateThread = useEnvironmentScope(
    contentProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !canOperateThread
        ? SIDEBAR_SORTABLE_DRAG_DISABLED
        : SIDEBAR_SORTABLE_DRAG_ENABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });

  const dragging = isDragging && !contextDrag;
  const effectiveTransform =
    contextDrag || !transform || (transform.x === 0 && transform.y === 0) ? null : transform;
  const effectiveTransition = contextDrag && isDragging ? "transform 150ms ease-out" : transition;

  return (
    <K3SidebarInboxRowContent
      {...contentProps}
      listeners={listeners}
      setNodeRef={setNodeRef}
      effectiveTransform={effectiveTransform}
      effectiveTransition={effectiveTransition}
      dragging={dragging}
    />
  );
});

const K3SidebarInboxRowContent = memo(function K3SidebarInboxRowContent(
  props: K3SidebarInboxRowContentProps,
) {
  const {
    thread,
    threadKey,
    category,
    statusKind,
    isAttentionBand,
    viewedAtMs,
    listeners,
    setNodeRef,
    effectiveTransform,
    effectiveTransition,
    dragging,
  } = props;
  const gt = useGT();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const canTriageThread = !useEnvironmentScopeDenied(
    thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const hasUnsentDraft = useThreadHasUnsentDraft(props.isRouteThread ? null : threadRef);
  const intentPrefetch = useThreadIntentPrefetch(threadRef);
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  const [controlsMounted, setControlsMounted] = useState(false);
  const [isFileDragOver, setIsFileDragOver] = useState(false);

  const { revealRef } = props;
  const rowRef = (node: HTMLElement | null) =>
    node === null ? undefined : revealRef?.(node, threadKey);

  const fileDropHandlers = props.onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => props.onFileDropThreads?.(threadRef, files),
        addFolders: () => {},
      })
    : null;

  const staticStatusLabel =
    statusKind === "viewed" ? "閲覧済み" : resolveK3InboxStatusText({ statusKind, viewedAtMs }, 0);

  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: staticStatusLabel,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  const showSnoozeButton = canTriageThread && props.snoozeSupported && props.canSnoozeRow;
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const showControls = props.settlementSupported || showSnoozeButton;
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const isViewedMuted =
    statusKind === "viewed" ||
    statusKind === "waiting" ||
    statusKind === "connecting" ||
    statusKind === "reconnecting" ||
    statusKind === "offline";

  const handleClick = (event: ReactMouseEvent) => {
    props.onThreadClick(event, threadRef);
  };

  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    props.onContextMenu(
      threadRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };

  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
      props.isRenaming ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    props.onStartRename(threadRef, thread.title);
  };

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "F2" &&
      !props.isRenaming &&
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      props.onStartRename(threadRef, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    props.onThreadActivate(threadRef);
  };

  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    props.onSettle(threadRef);
  };

  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    props.onActionSweepStart(threadRef, "settle", event.nativeEvent);
  };

  const destinationVerb: SidebarDropVerb | null = dragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;

  return (
    <li
      ref={setNodeRef}
      data-thread-item={threadKey}
      data-sidebar-section="active"
      data-k3-inbox-row="true"
      data-k3-inbox-category={category}
      data-k3-inbox-status={statusKind}
      data-k3-inbox-last={props.isLastInInbox ? "true" : "false"}
      data-k3-inbox-dragging={dragging ? "true" : "false"}
      style={{
        transform: CSS.Translate.toString(effectiveTransform),
        transition: effectiveTransition,
        visibility: !dragging && effectiveTransform?.scaleY === 0 ? "hidden" : undefined,
      }}
      {...listeners}
      {...(fileDropHandlers ?? {})}
      className={cn(
        "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(10)]",
        dragging && "relative z-20 shadow-lg",
      )}
    >
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        data-sidebar-row={threadKey}
        data-sidebar-parent={K3_SIDEBAR_INBOX_HEADER_ROW_ID}
        data-testid="k3-sidebar-inbox-row"
        data-k3-inbox-part="row-surface"
        data-k3-inbox-band={isAttentionBand ? "true" : "false"}
        data-k3-inbox-band-end={props.isBandEnd ? "true" : "false"}
        data-k3-inbox-active={props.isActive ? "true" : "false"}
        data-k3-inbox-selected={isSelected || props.sweepAction !== null ? "true" : "false"}
        data-k3-inbox-file-drag={isFileDragOver ? "true" : "false"}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        className="group/k3-inbox-row"
        onClick={handleClick}
        onPointerEnter={(event) => {
          if (showControls && !controlsMounted) setControlsMounted(true);
          intentPrefetch.onPointerEnter(event);
        }}
        onFocus={() => {
          if (showControls && !controlsMounted) setControlsMounted(true);
        }}
        onPointerLeave={intentPrefetch.onPointerLeave}
        onPointerDown={intentPrefetch.onPointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        onContextMenu={handleContextMenu}
      >
        {hasUnsentDraft ? (
          <SquarePenIcon
            aria-label={gt`Unsent draft`}
            className="size-3 shrink-0 text-warning-foreground"
          />
        ) : null}

        {props.isRenaming ? (
          <K3InboxRenameInput
            title={props.renamingTitle}
            onTitleChange={props.onRenameTitleChange}
            onCommit={() => props.onCommitRename(threadRef, props.renamingTitle)}
            onCancel={props.onCancelRename}
          />
        ) : (
          <span
            dir={textDirection(thread.title)}
            data-k3-inbox-part="row-title"
            data-k3-inbox-muted={isViewedMuted && !props.isActive && !isSelected ? "true" : "false"}
            className={cn(
              "min-w-0 flex-1 truncate text-sm leading-5",
              isViewedMuted && !props.isActive && !isSelected ? "font-medium" : "font-semibold",
            )}
          >
            {thread.title}
          </span>
        )}

        {destinationVerb !== null ? (
          <span
            role="status"
            className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
          >
            {DROP_VERB_LABELS[destinationVerb]}
          </span>
        ) : (
          <span
            className={cn(
              "group/k3-inbox-status-slot relative ml-auto flex shrink-0 items-center justify-end",
              jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
            )}
          >
            <span
              data-testid="k3-sidebar-inbox-row-status"
              data-k3-inbox-part="row-status"
              data-k3-inbox-tone={statusTone(statusKind)}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs tabular-nums transition-opacity duration-150 ease-out",
                statusClassName(statusKind),
                showControls &&
                  "group-hover/k3-inbox-row:opacity-0 group-has-[:focus-visible]/k3-inbox-status-slot:opacity-0",
                snoozeMenuOpen && "opacity-0",
              )}
            >
              {statusKind === "unread_report" ? (
                <span
                  aria-hidden
                  data-testid="k3-sidebar-inbox-unread-dot"
                  data-k3-inbox-part="unread-dot"
                  className="shrink-0 rounded-full"
                />
              ) : null}
              {statusKind === "viewed" ? (
                <K3InboxViewedTimeText viewedAtMs={viewedAtMs} />
              ) : (
                staticStatusLabel
              )}
            </span>

            {showControls ? (
              <span
                className={cn(
                  "pointer-events-none absolute right-0 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover/k3-inbox-row:pointer-events-auto group-hover/k3-inbox-row:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
                  snoozeMenuOpen && "pointer-events-auto opacity-100",
                )}
              >
                {showSnoozeButton && (controlsMounted || snoozeMenuOpen) ? (
                  <K3InboxSnoozeButton
                    open={snoozeMenuOpen}
                    onOpenChange={setSnoozeMenuOpen}
                    onSnooze={(preset) => props.onSnooze(threadRef, preset)}
                    timestampFormat={props.timestampFormat}
                    environmentId={thread.environmentId}
                  />
                ) : null}
                {props.settlementSupported ? (
                  controlsMounted ? (
                    <SharedTooltipTrigger
                      side="right"
                      render={
                        <button
                          type="button"
                          aria-label={gt`Settle thread`}
                          onClick={handleSettleClick}
                          onPointerDown={handleActionPointerDown}
                          className="inline-flex h-6 cursor-pointer items-center rounded-sm bg-transparent px-1 text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground"
                        />
                      }
                      label={<T>Settle thread</T>}
                    >
                      <CheckIcon className="size-3" />
                    </SharedTooltipTrigger>
                  ) : (
                    <button
                      type="button"
                      aria-label={gt`Settle thread`}
                      onClick={handleSettleClick}
                      onPointerDown={handleActionPointerDown}
                      className="inline-flex h-6 cursor-pointer items-center rounded-sm bg-transparent px-1 text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground"
                    >
                      <CheckIcon className="size-3" />
                    </button>
                  )
                ) : null}
              </span>
            ) : null}

            {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
          </span>
        )}
      </div>
    </li>
  );
});
