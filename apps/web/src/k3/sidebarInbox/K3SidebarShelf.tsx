import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../../components/Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "../../components/sidebar/SidebarThreadRow";
import { cn } from "~/lib/utils";

export type K3ShelfKind = "inbox" | "working" | "settled";

const SHELF_SLIDE_DURATION_MS = 260;
const SHELF_SLIDE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const SHELF_ROW_PITCH_PX = 41;

function prefersReducedMotion(element: HTMLElement | null): boolean {
  return (
    element?.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches ??
    false
  );
}

function sanitizeClosingClone(source: HTMLElement, maxItems: number): HTMLElement {
  const wrapper = source.ownerDocument.createElement("div");
  wrapper.setAttribute("aria-hidden", "true");
  wrapper.setAttribute("data-k3-shelf-closing-clone", "true");
  wrapper.inert = true;
  wrapper.style.overflow = "hidden";
  wrapper.style.pointerEvents = "none";

  const listClone = source.ownerDocument.createElement("ul");
  listClone.setAttribute("role", "presentation");
  listClone.className = source.className;
  let copied = 0;
  for (const child of Array.from(source.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.dataset.k3InboxSpacer !== undefined) continue;
    const itemClone = child.cloneNode(true) as HTMLElement;
    for (const el of [itemClone, ...itemClone.querySelectorAll("*")]) {
      for (const attr of Array.from(el.attributes)) {
        if (
          (attr.name === "id" && el.namespaceURI !== "http://www.w3.org/2000/svg") ||
          attr.name === "data-testid" ||
          attr.name === "data-sidebar-row" ||
          attr.name === "data-sidebar-parent" ||
          attr.name === "data-thread-item" ||
          attr.name === "data-thread-selection-safe" ||
          attr.name === "data-k3-inbox-row" ||
          attr.name === "data-k3-shelf-row" ||
          attr.name === "data-k3-inbox-spacer" ||
          attr.name === "tabindex"
        ) {
          el.removeAttribute(attr.name);
        }
      }
    }
    listClone.append(itemClone);
    copied += 1;
    if (copied >= maxItems) break;
  }
  wrapper.append(listClone);
  return wrapper;
}

export interface K3SidebarShelfProps {
  readonly shelf: K3ShelfKind;
  readonly expanded: boolean;
  readonly hasBody: boolean;
  readonly dragging?: boolean;
  readonly className?: string;
  readonly header: ReactNode;
  /** Optional zero-height drop placeholder kept in monotone DOM order directly above body rows. */
  readonly placeholder?: ReactNode;
  readonly onSlideSettled?: (() => void) | undefined;
  readonly children?: ReactNode;
}

export function K3SidebarShelf(props: K3SidebarShelfProps) {
  const {
    shelf,
    expanded,
    hasBody,
    dragging = false,
    className,
    header,
    placeholder,
    onSlideSettled,
    children,
  } = props;
  const containerRef = useRef<HTMLLIElement | null>(null);
  const bodyRef = useRef<HTMLUListElement | null>(null);
  const prevExpandedRef = useRef(expanded);
  const activeAnimationRef = useRef<Animation | null>(null);
  const closingCloneRef = useRef<HTMLElement | null>(null);
  const notifySlideSettled = useStableCallback(() => {
    onSlideSettled?.();
  });
  const pendingCloseSnapshotRef = useRef<{
    readonly clone: HTMLElement;
    readonly height: number;
  } | null>(null);

  const captureClosingSnapshot = () => {
    const body = bodyRef.current;
    if (!expanded || body === null || prefersReducedMotion(body)) return;
    const maxVisualHeight = Math.max(body.ownerDocument.defaultView?.innerHeight ?? 720, 480);
    const measuredHeight = Math.min(body.getBoundingClientRect().height, maxVisualHeight);
    if (measuredHeight > 0 && body.children.length > 0) {
      const maxItems = Math.max(16, Math.ceil(maxVisualHeight / SHELF_ROW_PITCH_PX) + 2);
      pendingCloseSnapshotRef.current = {
        clone: sanitizeClosingClone(body, maxItems),
        height: measuredHeight,
      };
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives 260ms slide expand/collapse WAAPI while keeping real DOM rows synchronously updated and re-syncing list motion/shiftGuard once settled
  useLayoutEffect(() => {
    const prevExpanded = prevExpandedRef.current;
    prevExpandedRef.current = expanded;
    if (prevExpanded === expanded) return;

    const container = containerRef.current;
    const reduced = prefersReducedMotion(container);
    activeAnimationRef.current?.cancel();
    activeAnimationRef.current = null;
    closingCloneRef.current?.remove();
    closingCloneRef.current = null;

    if (expanded) {
      pendingCloseSnapshotRef.current = null;
      const body = bodyRef.current;
      if (!body || reduced || !hasBody) {
        notifySlideSettled();
        return;
      }
      const maxVisualHeight = Math.max(body.ownerDocument.defaultView?.innerHeight ?? 720, 480);
      const targetHeight = Math.min(body.scrollHeight, maxVisualHeight);
      if (targetHeight <= 0) {
        notifySlideSettled();
        return;
      }

      body.style.overflow = "hidden";
      const animation = body.animate(
        [
          { maxHeight: "0px", opacity: 0.45, transform: "translateY(-6px)" },
          { maxHeight: `${targetHeight}px`, opacity: 1, transform: "translateY(0px)" },
        ],
        { duration: SHELF_SLIDE_DURATION_MS, easing: SHELF_SLIDE_EASING },
      );
      activeAnimationRef.current = animation;
      const cleanup = () => {
        if (activeAnimationRef.current === animation) {
          activeAnimationRef.current = null;
        }
        body.style.overflow = "";
        notifySlideSettled();
      };
      animation.addEventListener("finish", cleanup, { once: true });
      animation.addEventListener("cancel", cleanup, { once: true });
      return;
    }

    const snapshot = pendingCloseSnapshotRef.current;
    pendingCloseSnapshotRef.current = null;
    // If a collapsed shelf still renders a route-pinned peek row (hasBody === true), avoid duplicating it with a clone.
    if (!container || !snapshot || reduced || hasBody || snapshot.height <= 0) {
      notifySlideSettled();
      return;
    }

    const { clone, height } = snapshot;
    container.append(clone);
    closingCloneRef.current = clone;
    const startHeight = Math.min(height, clone.scrollHeight || height);
    const animation = clone.animate(
      [
        { maxHeight: `${startHeight}px`, opacity: 1, transform: "translateY(0px)" },
        { maxHeight: "0px", opacity: 0, transform: "translateY(-6px)" },
      ],
      { duration: SHELF_SLIDE_DURATION_MS, easing: SHELF_SLIDE_EASING },
    );
    activeAnimationRef.current = animation;
    const cleanup = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null;
      }
      if (closingCloneRef.current === clone) {
        closingCloneRef.current = null;
      }
      clone.remove();
      notifySlideSettled();
    };
    animation.addEventListener("finish", cleanup, { once: true });
    animation.addEventListener("cancel", cleanup, { once: true });
  }, [expanded, hasBody, notifySlideSettled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active slide animation and removes any closing clone on unmount
  useLayoutEffect(() => {
    return () => {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
      closingCloneRef.current?.remove();
      closingCloneRef.current = null;
      pendingCloseSnapshotRef.current = null;
    };
  }, []);

  return (
    <li
      ref={containerRef}
      data-k3-shelf={shelf}
      data-k3-shelf-open={hasBody ? "true" : "false"}
      data-k3-shelf-dragging={dragging ? "true" : "false"}
      className={cn("list-none", className)}
    >
      <div onClickCapture={captureClosingSnapshot}>{header}</div>
      {placeholder ? (
        <ul role="presentation" className="m-0 list-none p-0">
          {placeholder}
        </ul>
      ) : null}
      {hasBody ? (
        <ul
          ref={bodyRef}
          role="presentation"
          data-k3-shelf-body="true"
          className="relative flex flex-col"
        >
          {children}
        </ul>
      ) : null}
    </li>
  );
}

export interface K3SidebarShelfHeaderProps {
  readonly marker: Extract<SidebarListMarker, "working-header" | "settled-header">;
  readonly shelf: "working" | "settled";
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly dragging?: boolean;
  readonly isDropTarget?: boolean;
  readonly onToggle: () => void;
}

export function K3SidebarShelfHeader(props: K3SidebarShelfHeaderProps) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });

  return (
    <div
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={`sidebar-${props.marker}`}
      data-k3-shelf-part="header-wrap"
      data-k3-shelf-drop-target={props.isDropTarget ? "true" : "false"}
      data-k3-shelf-dragging-hint={props.dragging ? "true" : "false"}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      <button
        type="button"
        data-sidebar-row={`shelf:${props.shelf}`}
        data-testid={`sidebar-${props.shelf}-shelf-toggle`}
        data-k3-shelf-part="header-button"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronDownIcon
            aria-hidden
            data-k3-shelf-part="header-chevron"
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150",
              !props.expanded && "-rotate-90",
            )}
          />
          <span data-k3-shelf-part="header-title" className="truncate font-semibold tracking-tight">
            {props.label}
          </span>
          <span
            data-testid={`k3-sidebar-${props.shelf}-count`}
            data-k3-shelf-part="header-count"
            className="font-semibold tabular-nums"
          >
            {props.count}
          </span>
        </span>
      </button>
    </div>
  );
}
