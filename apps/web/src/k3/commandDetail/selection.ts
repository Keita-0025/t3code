import type { ScopedThreadRef } from "@t3tools/contracts";
import type { TimelineRowSharedState } from "../../components/chat/timelineRowContext";
import { resolveSkillOpenPath, type K3SpotlightItem } from "../commandSpotlight/adapter";
import { sanitizeExternalUrl } from "../commandSpotlight/classifier";
import { K3_COMMAND_DETAIL_SURFACE_ID, type K3CommandDetailSurface } from "./surface";

export type K3SelectionContext = Pick<
  TimelineRowSharedState,
  "threadRef" | "turnItemSource" | "skills"
>;

export type K3SelectionAction =
  | { readonly kind: "open-file"; readonly path: string }
  | { readonly kind: "external-link" }
  | {
      readonly kind: "detail-panel";
      readonly ref: ScopedThreadRef;
      readonly surface: K3CommandDetailSurface;
    }
  | { readonly kind: "inline" };

export function k3UrlLinks(item: K3SpotlightItem) {
  const safeLinks = item.links.flatMap((link) => {
    const url = sanitizeExternalUrl(link.url);
    return url ? [{ ...link, url }] : [];
  });
  const isSingleDirectUrl =
    safeLinks.length === 1 &&
    item.itemType !== "web_search" &&
    (!item.queryText || item.queryText === safeLinks[0]!.url);
  return { safeLinks, isSingleDirectUrl };
}

/** What selecting an item does; panels need a live thread, which guest and linked panes lack. */
export function classifyK3Selection(
  item: K3SpotlightItem,
  ctx: K3SelectionContext,
): K3SelectionAction {
  const { threadRef } = ctx;
  if (item.category === "skill" && threadRef !== null) {
    const path = resolveSkillOpenPath(item, ctx.skills);
    if (path !== null) return { kind: "open-file", path };
  }
  if (item.category === "url" && k3UrlLinks(item).isSingleDirectUrl) {
    return { kind: "external-link" };
  }
  if (threadRef === null || ctx.turnItemSource !== undefined || !item.projectedItem) {
    return { kind: "inline" };
  }
  return {
    kind: "detail-panel",
    ref: threadRef,
    surface: {
      id: K3_COMMAND_DETAIL_SURFACE_ID,
      kind: "k3-command-detail",
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      itemId: item.projectedItem.item.id,
    },
  };
}
