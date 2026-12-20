import { describe, expect, it } from "vite-plus/test";
import { k3CommandDetailOpener } from "../openCommandDetail";
import {
  commandItem,
  fetchItem,
  projectedItem,
  skillItem,
  THREAD_REF,
  webSearchItem,
  workEntryOf,
} from "./fixtures";

const ctx = {
  threadRef: THREAD_REF,
  turnItemSource: undefined,
  skills: [{ name: "known", path: "/skills/known/SKILL.md", enabled: true }],
};
const opens = (row: Parameters<typeof workEntryOf>[0]) =>
  k3CommandDetailOpener(workEntryOf(row), ctx) !== null;

describe("k3CommandDetailOpener", () => {
  it("takes the work rows the spotlight list shows as commands and queries", () => {
    expect(opens(commandItem("c", "ls"))).toBe(true);
    expect(opens(webSearchItem("w"))).toBe(true);
    expect(
      opens(
        projectedItem("q", {
          type: "dynamic_tool",
          toolName: "mcp__postgres__query",
          input: { sql: "SELECT 1" },
        }),
      ),
    ).toBe(true);
  });

  it("opens skill files and skill details, and leaves URLs, reads and edits inline", () => {
    expect(opens(skillItem("s", "known"))).toBe(true);
    expect(opens(skillItem("s-missing", "anything"))).toBe(true);
    expect(
      opens(
        projectedItem("skill-read", {
          type: "dynamic_tool",
          toolName: "Read",
          input: { path: "/Users/keita/.claude/skills/keta-macos-safe-disk-cleanup/SKILL.md" },
        }),
      ),
    ).toBe(true);
    expect(opens(fetchItem("f", "https://docs.example.com/direct"))).toBe(false);
    expect(
      opens(
        projectedItem("r", {
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: "/a.ts" },
        }),
      ),
    ).toBe(false);
    expect(opens(projectedItem("t", { type: "reasoning", text: "thinking" } as never))).toBe(false);
  });

  it("leaves a row without a panel to expand inline", () => {
    const entry = workEntryOf(commandItem("c", "ls"));
    expect(k3CommandDetailOpener(entry, { ...ctx, threadRef: null })).toBeNull();
  });
});
