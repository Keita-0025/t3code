import { describe, expect, it } from "vite-plus/test";
import { classifyK3Selection, type K3SelectionContext } from "../selection";
import {
  commandItem,
  fetchItem,
  projectedItem,
  skillItem,
  spotlightItemOf,
  THREAD_REF,
  webSearchItem,
} from "./fixtures";

const SKILLS = [{ name: "known", path: "/skills/known/SKILL.md", enabled: true }];
const LIVE: K3SelectionContext = {
  threadRef: THREAD_REF,
  turnItemSource: undefined,
  skills: SKILLS,
};
const GUEST: K3SelectionContext = { ...LIVE, threadRef: null };
const LINKED: K3SelectionContext = { ...LIVE, turnItemSource: {} as never };

describe("classifyK3Selection", () => {
  const command = spotlightItemOf(commandItem("cmd-1", "aws s3 ls", "out", 0));

  it("sends commands to the detail panel, naming the item by its turn item id", () => {
    expect(classifyK3Selection(command, LIVE)).toEqual({
      kind: "detail-panel",
      ref: THREAD_REF,
      surface: {
        id: "k3-command-detail",
        kind: "k3-command-detail",
        environmentId: THREAD_REF.environmentId,
        threadId: THREAD_REF.threadId,
        itemId: "cmd-1",
      },
    });
  });

  it("sends MCP-style tools and multi-link searches to the panel too", () => {
    const query = spotlightItemOf(
      projectedItem("q-1", {
        type: "dynamic_tool",
        toolName: "mcp__postgres__query",
        input: { sql: "SELECT 1" },
      }),
    );
    expect(classifyK3Selection(query, LIVE).kind).toBe("detail-panel");
    expect(classifyK3Selection(spotlightItemOf(webSearchItem("ws-1")), LIVE).kind).toBe(
      "detail-panel",
    );
  });

  it("opens a resolvable skill as a file and keeps an unresolvable one in the panel", () => {
    expect(classifyK3Selection(spotlightItemOf(skillItem("s-1", "known")), LIVE)).toEqual({
      kind: "open-file",
      path: "/skills/known/SKILL.md",
    });
    expect(
      classifyK3Selection(spotlightItemOf(skillItem("s-2", "nowhere", "--x")), LIVE).kind,
    ).toBe("detail-panel");
  });

  it("leaves a single direct URL as a link", () => {
    const direct = spotlightItemOf(fetchItem("f-1", "https://docs.example.com/direct"));
    expect(classifyK3Selection(direct, LIVE)).toEqual({ kind: "external-link" });
  });

  it("falls back to inline expansion where no panel can show the live item", () => {
    expect(classifyK3Selection(command, GUEST)).toEqual({ kind: "inline" });
    expect(classifyK3Selection(command, LINKED)).toEqual({ kind: "inline" });
    expect(classifyK3Selection(spotlightItemOf(skillItem("s-3", "nowhere")), GUEST)).toEqual({
      kind: "inline",
    });
  });

  it("stays inline for an item with no projected row to find again", () => {
    expect(classifyK3Selection({ ...command, projectedItem: undefined }, LIVE)).toEqual({
      kind: "inline",
    });
  });
});
