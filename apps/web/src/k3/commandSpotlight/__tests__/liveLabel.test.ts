import { describe, expect, it } from "vite-plus/test";
import { formatLiveSpotlightPreview, truncatePreviewText } from "../liveLabel";

describe("truncatePreviewText", () => {
  it("normalizes newlines and multiple spaces into a single line", () => {
    expect(truncatePreviewText("aws logs tail\n  /aws/ecs/prod   --since 10m", 96)).toBe(
      "aws logs tail /aws/ecs/prod --since 10m",
    );
  });

  it("truncates cleanly with an ellipsis", () => {
    expect(truncatePreviewText("abcdefghij", 6)).toBe("abcde…");
    expect(truncatePreviewText("abc", 6)).toBe("abc");
  });
});

describe("formatLiveSpotlightPreview", () => {
  it("returns unwrapped command preview for AWS and shell commands", () => {
    expect(
      formatLiveSpotlightPreview({
        id: "1",
        itemType: "command_execution",
        rawCommand: 'bash -lc "aws logs tail /aws/ecs/prod\n  --since 10m"',
      }),
    ).toEqual({
      category: "aws",
      badge: "AWS",
      preview: "aws logs tail /aws/ecs/prod --since 10m",
    });

    expect(
      formatLiveSpotlightPreview(
        {
          id: "2",
          itemType: "command_execution",
          command:
            "pnpm --filter @t3tools/web exec vp test run --project unit src/k3/commandSpotlight/",
        },
        32,
      ),
    ).toEqual({
      category: "cmd",
      badge: "CMD",
      preview: "pnpm --filter @t3tools/web exec…",
    });
  });

  it("returns skill name and optional args for skill items", () => {
    expect(
      formatLiveSpotlightPreview({
        id: "3",
        itemType: "dynamic_tool",
        toolName: "Skill",
        skillInvocation: { name: "keta-pr-evidence", args: "--video" },
      }),
    ).toEqual({
      category: "skill",
      badge: "SKILL",
      preview: "keta-pr-evidence --video",
    });

    expect(
      formatLiveSpotlightPreview({
        id: "4",
        itemType: "dynamic_tool",
        toolName: "Read",
        toolAction: "read",
        filePaths: ["/repo/.agents/skills/poteto-mode/SKILL.md"],
      }),
    ).toEqual({
      category: "skill",
      badge: "SKILL",
      preview: "poteto-mode",
    });
  });

  it("returns tool name + query preview for MCP queries and pattern for file_search", () => {
    expect(
      formatLiveSpotlightPreview({
        id: "5",
        itemType: "dynamic_tool",
        toolName: "mcp__logs__search",
        input: { query: "level:error service:api" },
      }),
    ).toEqual({
      category: "query",
      badge: "QUERY",
      preview: "mcp__logs__search: level:error service:api",
    });

    expect(
      formatLiveSpotlightPreview({
        id: "6",
        itemType: "file_search",
        searchPattern: "K3LiveCommandDecorator",
      }),
    ).toEqual({
      category: "query",
      badge: "QUERY",
      preview: "K3LiveCommandDecorator",
    });
  });

  it("returns query or URL preview for web search / URL items", () => {
    expect(
      formatLiveSpotlightPreview({
        id: "7",
        itemType: "web_search",
        webSearchPatterns: ["t3code legend list"],
        webSearchResults: [{ url: "https://example.com" }],
      }),
    ).toEqual({
      category: "url",
      badge: "URL",
      preview: "t3code legend list",
    });

    expect(
      formatLiveSpotlightPreview({
        id: "8",
        itemType: "dynamic_tool",
        toolName: "WebFetch",
        input: { url: "https://example.com/guide" },
      }),
    ).toEqual({
      category: "url",
      badge: "URL",
      preview: "https://example.com/guide",
    });
  });

  it("returns null for excluded items such as reasoning and normal file reads", () => {
    expect(
      formatLiveSpotlightPreview({
        id: "9",
        itemType: "reasoning",
        tone: "thinking",
        detail: "Thinking about architecture...",
      }),
    ).toBeNull();

    expect(
      formatLiveSpotlightPreview({
        id: "10",
        itemType: "dynamic_tool",
        toolName: "Read",
        toolAction: "read",
        filePaths: ["/repo/apps/web/src/App.tsx"],
      }),
    ).toBeNull();
  });
});
