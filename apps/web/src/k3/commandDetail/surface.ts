import type { ThreadRightPanelState } from "../../rightPanelStore";

export const K3_COMMAND_DETAIL_SURFACE_ID = "k3-command-detail";

/** Names the item to show; the panel reads its content live from the thread. */
export interface K3CommandDetailSurface {
  id: typeof K3_COMMAND_DETAIL_SURFACE_ID;
  kind: "k3-command-detail";
  /** The thread whose items this shows, which is not the panel's thread for a side chat. */
  environmentId: string;
  threadId: string;
  itemId: string;
}

export function upsertK3CommandDetailSurface(
  state: ThreadRightPanelState,
  surface: K3CommandDetailSurface,
): ThreadRightPanelState {
  const replaced = state.surfaces.some((entry) => entry.id === surface.id);
  return {
    ...state,
    isOpen: true,
    surfaces: replaced
      ? state.surfaces.map((entry) => (entry.id === surface.id ? surface : entry))
      : [...state.surfaces, surface],
    activeSurfaceId: surface.id,
  };
}
