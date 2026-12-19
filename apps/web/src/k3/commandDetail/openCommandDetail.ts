import type { WorkLogEntry } from "../../session-logic";
import { useRightPanelStore } from "../../rightPanelStore";
import { adaptWorkLogEntryToSpotlightItem } from "../commandSpotlight/adapter";
import { classifyK3Selection, type K3SelectionContext } from "./selection";

/** The standard work row's way into the panel; null leaves the row to expand as upstream does. */
export function k3CommandDetailOpener(
  entry: WorkLogEntry,
  ctx: K3SelectionContext,
): (() => void) | null {
  const item = adaptWorkLogEntryToSpotlightItem(entry);
  if (item === null) return null;
  const action = classifyK3Selection(item, ctx);
  if (action.kind === "open-file" && ctx.threadRef) {
    const threadRef = ctx.threadRef;
    return () => useRightPanelStore.getState().openFile(threadRef, action.path);
  }
  if (action.kind !== "detail-panel") return null;
  return () => useRightPanelStore.getState().openK3CommandDetail(action.ref, action.surface);
}
