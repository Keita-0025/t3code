import { ChevronDownIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { K3InboxCounts } from "./model";

export interface K3SidebarInboxHeaderProps {
  readonly counts: K3InboxCounts;
  readonly expanded: boolean;
  readonly hasBodyRows?: boolean;
  readonly onToggle: () => void;
}

export const K3_SIDEBAR_INBOX_HEADER_ROW_ID = "k3:inbox-header";

export function K3SidebarInboxHeader(props: K3SidebarInboxHeaderProps) {
  const { counts, expanded, hasBodyRows = true, onToggle } = props;
  const showEmptyFooter = expanded && counts.total === 0;
  const closedVisual = !expanded || !hasBodyRows;

  return (
    <li
      data-thread-selection-safe
      data-testid="k3-sidebar-inbox-header"
      data-k3-inbox-box="header"
      data-k3-inbox-closed={closedVisual ? "true" : "false"}
      data-k3-inbox-empty={showEmptyFooter ? "true" : "false"}
      className="list-none"
    >
      <button
        type="button"
        data-sidebar-row={K3_SIDEBAR_INBOX_HEADER_ROW_ID}
        data-testid="k3-sidebar-inbox-toggle"
        data-k3-inbox-part="header-button"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="flex min-w-0 shrink-0 items-center gap-1.5">
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150",
              !expanded && "-rotate-90",
            )}
          />
          <span
            data-k3-inbox-part="header-title"
            className="truncate text-sm font-semibold tracking-tight"
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox heading */}
            受信箱
          </span>
          <span
            data-testid="k3-sidebar-inbox-total-count"
            data-k3-inbox-part="header-total"
            className="text-xs font-semibold tabular-nums"
          >
            {counts.total}
          </span>
        </span>
        {counts.decision > 0 || counts.unreadReport > 0 ? (
          <span className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-2xs font-medium tabular-nums">
            {counts.decision > 0 ? (
              <span
                data-testid="k3-sidebar-inbox-decision-count"
                data-k3-inbox-part="header-decision"
                className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap"
              >
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox count label */}
                <span>判断待ち</span>
                <span>{counts.decision}</span>
              </span>
            ) : null}
            {counts.unreadReport > 0 ? (
              <span
                data-testid="k3-sidebar-inbox-report-count"
                data-k3-inbox-part="header-report"
                className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap"
              >
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese sidebar inbox count label */}
                <span>報告</span>
                <span>{counts.unreadReport}</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </button>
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
