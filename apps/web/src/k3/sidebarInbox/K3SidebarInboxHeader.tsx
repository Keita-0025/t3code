import { ChevronDownIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import type { K3InboxCounts } from "./model";

export interface K3SidebarInboxHeaderProps {
  readonly counts: K3InboxCounts;
  readonly expanded: boolean;
  readonly hasBodyRows?: boolean;
  readonly activeGroupIdsKey?: string;
  readonly headerRef?: (node: HTMLElement | null) => void;
  readonly onToggle: () => void;
  /** When true, renders as a div inside K3SidebarShelf instead of a standalone li. */
  readonly insideShelf?: boolean;
}

export const K3_SIDEBAR_INBOX_HEADER_ROW_ID = "k3:inbox-header";

export function K3SidebarInboxHeader(props: K3SidebarInboxHeaderProps) {
  const {
    counts,
    expanded,
    hasBodyRows = true,
    activeGroupIdsKey = "",
    onToggle,
    insideShelf = false,
  } = props;
  const showEmptyFooter = expanded && counts.total === 0;
  const closedVisual = !expanded || !hasBodyRows;
  const headerElRef = useRef<HTMLElement | null>(null);

  // Link Active thread-group headings as direct children of the inbox header in the DOM tree
  // so sidebarTree's ArrowRight enters the first group instead of skipping over groups, and
  // ArrowLeft from a collapsed Active group returns to the inbox header.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links DOM data-sidebar-parent for upstream sidebarTree keyboard navigation without patching SidebarThreadGroup
  useLayoutEffect(() => {
    const scope =
      headerElRef.current?.closest<HTMLElement>('[data-k3-sidebar-inbox-list="true"]') ??
      headerElRef.current?.parentElement;
    if (!scope) return;
    const activeGroupButtons = Array.from(
      scope.querySelectorAll<HTMLElement>('button[data-sidebar-row^="group:active:"]'),
    );
    if (expanded && activeGroupIdsKey.length > 0) {
      for (const button of activeGroupButtons) {
        button.dataset.sidebarParent = K3_SIDEBAR_INBOX_HEADER_ROW_ID;
      }
    }
    return () => {
      for (const button of activeGroupButtons) {
        if (button.dataset.sidebarParent === K3_SIDEBAR_INBOX_HEADER_ROW_ID) {
          delete button.dataset.sidebarParent;
        }
      }
    };
  }, [expanded, activeGroupIdsKey]);

  const button = (
    <button
      type="button"
      data-sidebar-row={K3_SIDEBAR_INBOX_HEADER_ROW_ID}
      data-testid="k3-sidebar-inbox-toggle"
      data-k3-inbox-part="header-button"
      data-k3-shelf-part="header-button"
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <ChevronDownIcon
          aria-hidden
          data-k3-shelf-part="header-chevron"
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-150",
            !expanded && "-rotate-90",
          )}
        />
        <span
          data-k3-inbox-part="header-title"
          data-k3-shelf-part="header-title"
          className="truncate font-semibold tracking-tight"
        >
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox heading */}
          受信箱
        </span>
        <span
          data-testid="k3-sidebar-inbox-total-count"
          data-k3-inbox-part="header-total"
          data-k3-shelf-part="header-count"
          className="font-semibold tabular-nums"
        >
          {counts.total}
        </span>
      </span>
      {counts.decision > 0 ? (
        <span
          data-testid="k3-sidebar-inbox-decision-count"
          data-k3-inbox-part="header-decision"
          data-k3-shelf-part="header-trailing"
          className="inline-flex min-w-0 shrink-0 items-center gap-0.5 whitespace-nowrap font-medium tabular-nums"
        >
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox count label */}
          <span>判断待ち</span>
          <span>{counts.decision}</span>
        </span>
      ) : null}
    </button>
  );

  if (insideShelf) {
    return (
      <div
        ref={(node) => {
          headerElRef.current = node;
          props.headerRef?.(node);
        }}
        data-thread-selection-safe
        data-testid="k3-sidebar-inbox-header"
        data-k3-inbox-box="header"
        data-k3-inbox-closed={closedVisual ? "true" : "false"}
        data-k3-inbox-empty={showEmptyFooter ? "true" : "false"}
        data-k3-shelf-part="header-wrap"
      >
        {button}
      </div>
    );
  }

  return (
    <li
      ref={(node) => {
        headerElRef.current = node;
        props.headerRef?.(node);
      }}
      data-thread-selection-safe
      data-testid="k3-sidebar-inbox-header"
      data-k3-inbox-box="header"
      data-k3-inbox-closed={closedVisual ? "true" : "false"}
      data-k3-inbox-empty={showEmptyFooter ? "true" : "false"}
      className="list-none"
    >
      {button}
    </li>
  );
}

export function K3SidebarInboxEmptyRow() {
  return (
    <li
      data-thread-selection-safe
      data-testid="k3-sidebar-inbox-empty"
      data-k3-inbox-box="empty"
      className="list-none"
    >
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox empty label */}
      <span>受信箱は空です</span>
    </li>
  );
}

export function K3SidebarInboxSpacer(props: {
  readonly position: "top" | "bottom";
  readonly heightPx: number;
  readonly isLast?: boolean;
}) {
  if (props.heightPx <= 0) return null;
  return (
    <li
      aria-hidden
      data-k3-inbox-spacer={props.position}
      data-k3-inbox-last={props.isLast ? "true" : "false"}
      style={{ height: `${props.heightPx}px` }}
      className="pointer-events-none list-none"
    />
  );
}
