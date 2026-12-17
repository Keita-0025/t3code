import { describe, expect, it } from "vite-plus/test";
import type { ThreadRightPanelState } from "../../../rightPanelStore";
import { upsertK3CommandDetailSurface, type K3CommandDetailSurface } from "../surface";

const surface = (itemId: string): K3CommandDetailSurface => ({
  id: "k3-command-detail",
  kind: "k3-command-detail",
  environmentId: "env",
  threadId: "thread",
  itemId,
});

const CLOSED: ThreadRightPanelState = {
  isOpen: false,
  activeSurfaceId: "diff",
  surfaces: [{ id: "diff", kind: "diff" }],
};

describe("upsertK3CommandDetailSurface", () => {
  it("opens a closed panel on the new tab and leaves other tabs alone", () => {
    const next = upsertK3CommandDetailSurface(CLOSED, surface("a"));
    expect(next.isOpen).toBe(true);
    expect(next.activeSurfaceId).toBe("k3-command-detail");
    expect(next.surfaces).toEqual([{ id: "diff", kind: "diff" }, surface("a")]);
  });

  it("replaces the one tab's item instead of adding another, and activates it", () => {
    const first = upsertK3CommandDetailSurface(CLOSED, surface("a"));
    const switched = upsertK3CommandDetailSurface(
      { ...first, activeSurfaceId: "diff" },
      surface("b"),
    );
    expect(switched.surfaces).toEqual([{ id: "diff", kind: "diff" }, surface("b")]);
    expect(switched.activeSurfaceId).toBe("k3-command-detail");
  });
});
