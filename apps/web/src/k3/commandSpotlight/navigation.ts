import type { RightPanelSurface } from "../../rightPanelStore";
import type { K3SelectionAction } from "../commandDetail/selection";

export type SpotlightNavIntent = "next" | "prev" | "blur";

export interface SpotlightNavKeyEventLike {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean | undefined;
}

export function resolveSpotlightNavKey(
  event: SpotlightNavKeyEventLike,
): SpotlightNavIntent | null {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) {
    return null;
  }
  if (event.key === "j" || event.key === "J" || event.key === "ArrowDown") {
    return "next";
  }
  if (event.key === "k" || event.key === "K" || event.key === "ArrowUp") {
    return "prev";
  }
  if (event.key === "Escape") {
    return "blur";
  }
  return null;
}

export function stepSpotlightIndex(
  currentIndex: number,
  direction: "next" | "prev",
  length: number,
): number | null {
  if (length <= 0 || currentIndex < 0 || currentIndex >= length) {
    return null;
  }
  if (direction === "next") {
    return currentIndex + 1 < length ? currentIndex + 1 : null;
  }
  return currentIndex - 1 >= 0 ? currentIndex - 1 : null;
}

const OVERLAY_WIDGET_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="combobox"]';

export function isInsideSpotlightOverlay(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(OVERLAY_WIDGET_SELECTOR) !== null;
}

export function isSpotlightActionActive(
  action: K3SelectionAction,
  activeSurface: RightPanelSurface | null,
): boolean {
  if (activeSurface === null) return false;
  if (action.kind === "detail-panel") {
    return (
      activeSurface.kind === "k3-command-detail" &&
      activeSurface.itemId === action.surface.itemId
    );
  }
  if (action.kind === "open-file") {
    return activeSurface.kind === "file" && activeSurface.relativePath === action.path;
  }
  return false;
}

export function findActiveSpotlightIndex(
  actions: ReadonlyArray<K3SelectionAction>,
  activeSurface: RightPanelSurface | null,
): number {
  if (activeSurface === null) return -1;
  return actions.findIndex((action) => isSpotlightActionActive(action, activeSurface));
}
