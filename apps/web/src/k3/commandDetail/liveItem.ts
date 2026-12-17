import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { environmentThreadDetails } from "../../state/threads";
import {
  adaptWorkLogEntryToSpotlightItem,
  type K3SpotlightItem,
} from "../commandSpotlight/adapter";
import type { K3CommandDetailSurface } from "./surface";

const SEPARATOR = "\u0000";

// The row is returned as stored, so the panel re-renders only when its own item changes.
const liveTurnItemAtom = Atom.family((key: string) => {
  const [environmentId, threadId, itemId] = key.split(SEPARATOR) as [
    EnvironmentId,
    ThreadId,
    string,
  ];
  return Atom.make((get): OrchestrationV2ProjectedTurnItem | null => {
    const rows = get(
      environmentThreadDetails.timelineVisibleTurnItemsAtom(
        scopeThreadRef(environmentId, threadId),
      ),
    );
    return rows.find((row) => row.item.id === itemId) ?? null;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`k3-command-detail-item:${key}`));
});

export function adaptProjectedItemToSpotlightItem(
  row: OrchestrationV2ProjectedTurnItem,
): K3SpotlightItem | null {
  const work = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [row],
    optimisticMessages: [],
  }).find((entry) => entry.kind === "work");
  return work?.kind === "work" ? adaptWorkLogEntryToSpotlightItem(work.entry) : null;
}

export function useLiveK3SpotlightItem(surface: K3CommandDetailSurface) {
  const row = useAtomValue(
    liveTurnItemAtom([surface.environmentId, surface.threadId, surface.itemId].join(SEPARATOR)),
  );
  return row === null ? null : adaptProjectedItemToSpotlightItem(row);
}
