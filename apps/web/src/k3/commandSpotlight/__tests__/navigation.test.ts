import { describe, expect, it } from "vite-plus/test";
import { K3_COMMAND_DETAIL_SURFACE_ID } from "../../commandDetail/surface";
import {
  findActiveSpotlightIndex,
  isSpotlightActionActive,
  resolveSpotlightNavKey,
  stepSpotlightIndex,
} from "../navigation";

const PLAIN = { metaKey: false, ctrlKey: false, altKey: false };

describe("resolveSpotlightNavKey", () => {
  it("maps plain j/k, arrow keys, and Escape", () => {
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "j" })).toBe("next");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "J" })).toBe("next");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "ArrowDown" })).toBe("next");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "k" })).toBe("prev");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "K" })).toBe("prev");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "ArrowUp" })).toBe("prev");
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "Escape" })).toBe("blur");
  });

  it("ignores modified, composing, or unrelated keys", () => {
    expect(resolveSpotlightNavKey({ ...PLAIN, metaKey: true, key: "j" })).toBeNull();
    expect(resolveSpotlightNavKey({ ...PLAIN, ctrlKey: true, key: "k" })).toBeNull();
    expect(resolveSpotlightNavKey({ ...PLAIN, altKey: true, key: "ArrowDown" })).toBeNull();
    expect(resolveSpotlightNavKey({ ...PLAIN, isComposing: true, key: "j" })).toBeNull();
    expect(resolveSpotlightNavKey({ ...PLAIN, key: "Enter" })).toBeNull();
  });
});

describe("stepSpotlightIndex", () => {
  it("moves within bounds and stops at edges", () => {
    expect(stepSpotlightIndex(0, "next", 3)).toBe(1);
    expect(stepSpotlightIndex(1, "next", 3)).toBe(2);
    expect(stepSpotlightIndex(2, "next", 3)).toBeNull();
    expect(stepSpotlightIndex(2, "prev", 3)).toBe(1);
    expect(stepSpotlightIndex(0, "prev", 3)).toBeNull();
    expect(stepSpotlightIndex(0, "next", 0)).toBeNull();
  });
});

describe("isSpotlightActionActive", () => {
  it("matches command detail and file surfaces", () => {
    const detailSurface = {
      id: K3_COMMAND_DETAIL_SURFACE_ID,
      kind: "k3-command-detail" as const,
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "cmd-1",
    };
    const fileSurface = {
      id: "file:/skills/known/SKILL.md",
      kind: "file" as const,
      relativePath: "/skills/known/SKILL.md",
    };

    expect(
      isSpotlightActionActive(
        {
          kind: "detail-panel",
          ref: { environmentId: "env-1" as never, threadId: "thread-1" as never },
          surface: detailSurface,
        },
        detailSurface,
      ),
    ).toBe(true);
    expect(
      isSpotlightActionActive(
        {
          kind: "detail-panel",
          ref: { environmentId: "env-1" as never, threadId: "thread-1" as never },
          surface: { ...detailSurface, itemId: "cmd-2" },
        },
        detailSurface,
      ),
    ).toBe(false);
    expect(
      isSpotlightActionActive({ kind: "open-file", path: "/skills/known/SKILL.md" }, fileSurface),
    ).toBe(true);
    expect(
      isSpotlightActionActive({ kind: "open-file", path: "/skills/other/SKILL.md" }, fileSurface),
    ).toBe(false);
    expect(isSpotlightActionActive({ kind: "external-link" }, detailSurface)).toBe(false);
    expect(isSpotlightActionActive({ kind: "inline" }, null)).toBe(false);

    const actions = [
      { kind: "open-file" as const, path: "/skills/known/SKILL.md" },
      {
        kind: "detail-panel" as const,
        ref: { environmentId: "env-1" as never, threadId: "thread-1" as never },
        surface: detailSurface,
      },
    ];
    expect(findActiveSpotlightIndex(actions, fileSurface)).toBe(0);
    expect(findActiveSpotlightIndex(actions, detailSurface)).toBe(1);
    expect(findActiveSpotlightIndex(actions, null)).toBe(-1);
  });
});
