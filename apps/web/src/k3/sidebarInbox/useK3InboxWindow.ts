import { useEffect, useState } from "react";

import { observeResize } from "~/lib/observeResize";

const K3_INBOX_WINDOW_THRESHOLD = 80;
const K3_INBOX_ROW_PITCH_PX = 40;
const K3_INBOX_OVERSCAN = 10;

export interface K3InboxWindowRange {
  readonly windowed: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
}

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  let cursor = element?.parentElement ?? null;
  while (cursor !== null) {
    const overflowY = getComputedStyle(cursor).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

function computeWindow(
  anchor: HTMLElement | null,
  scroller: HTMLElement | null,
  itemCount: number,
): { readonly startIndex: number; readonly endIndex: number } {
  const maxViewport =
    typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 1200;
  const rawHeight = scroller?.clientHeight ?? maxViewport;
  const viewportHeight = Math.min(Math.max(rawHeight, 320), maxViewport);
  let relativeScrollTop = scroller?.scrollTop ?? 0;
  if (anchor !== null && scroller !== null) {
    const anchorTopInScroll =
      anchor.getBoundingClientRect().bottom -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    relativeScrollTop = Math.max(0, scroller.scrollTop - anchorTopInScroll);
  }
  const firstVisible = Math.min(
    Math.max(0, itemCount - 1),
    Math.floor(relativeScrollTop / K3_INBOX_ROW_PITCH_PX),
  );
  const visibleCount = Math.ceil(viewportHeight / K3_INBOX_ROW_PITCH_PX);
  const startIndex = Math.max(0, firstVisible - K3_INBOX_OVERSCAN);
  const endIndex = Math.min(itemCount, firstVisible + visibleCount + K3_INBOX_OVERSCAN);
  return { startIndex, endIndex };
}

/**
 * Lightweight fixed-40px visible window that activates only when an expanded inbox
 * holds more than 80 ungrouped items, keeping 1000-thread collapse/expand/select fast
 * without introducing a heavy custom virtualizer.
 */
export function useK3InboxWindow(input: {
  readonly enabled: boolean;
  readonly expanded: boolean;
  readonly ungroupedCount: number;
  readonly anchorElement: HTMLElement | null;
}): K3InboxWindowRange {
  const shouldWindow =
    input.enabled && input.expanded && input.ungroupedCount > K3_INBOX_WINDOW_THRESHOLD;
  const [range, setRange] = useState<{ readonly startIndex: number; readonly endIndex: number }>({
    startIndex: 0,
    endIndex: 40,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to scroll/resize of the sidebar viewport only when >80 inbox rows are open
  useEffect(() => {
    if (!shouldWindow) return;
    const scroller = findScrollContainer(input.anchorElement);
    let frameId: number | null = null;
    const update = () => {
      frameId = null;
      const next = computeWindow(input.anchorElement, scroller, input.ungroupedCount);
      setRange((current) =>
        current.startIndex === next.startIndex && current.endIndex === next.endIndex
          ? current
          : next,
      );
    };
    const schedule = () => {
      if (frameId === null) {
        frameId = requestAnimationFrame(update);
      }
    };
    update();
    if (scroller !== null) {
      scroller.addEventListener("scroll", schedule, { passive: true });
    }
    const stopResize = scroller !== null ? observeResize(scroller, schedule) : null;
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      if (scroller !== null) {
        scroller.removeEventListener("scroll", schedule);
      }
      stopResize?.();
    };
  }, [shouldWindow, input.anchorElement, input.ungroupedCount]);

  if (!shouldWindow) {
    return {
      windowed: false,
      startIndex: 0,
      endIndex: input.ungroupedCount,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    };
  }

  const clampedStart = Math.min(range.startIndex, input.ungroupedCount);
  const clampedEnd = Math.min(Math.max(range.endIndex, clampedStart), input.ungroupedCount);
  return {
    windowed: true,
    startIndex: clampedStart,
    endIndex: clampedEnd,
    topSpacerPx: clampedStart * K3_INBOX_ROW_PITCH_PX,
    bottomSpacerPx: Math.max(0, input.ungroupedCount - clampedEnd) * K3_INBOX_ROW_PITCH_PX,
  };
}
