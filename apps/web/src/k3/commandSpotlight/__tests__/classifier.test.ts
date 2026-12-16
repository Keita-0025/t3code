import { describe, expect, it } from "vite-plus/test";
import {
  classifyShellCommand,
  classifySpotlightCandidate,
  sanitizeExternalUrl,
  unwrapShellCommand,
} from "../classifier";

describe("unwrapShellCommand", () => {
  it("unwraps bash -lc, zsh -lc, and /bin/sh -c wrappers", () => {
    expect(unwrapShellCommand('bash -lc "aws s3 ls s3://my-bucket"')).toBe(
      "aws s3 ls s3://my-bucket",
    );
    expect(unwrapShellCommand("zsh -lc 'psql -c \"SELECT 1\"'")).toBe('psql -c "SELECT 1"');
    expect(unwrapShellCommand('/bin/sh -c "git status --short"')).toBe("git status --short");
  });

  it("unwraps env-prefixed shell wrappers", () => {
    expect(
      unwrapShellCommand('env FOO=1 /bin/bash -lc "AWS_PROFILE=prod aws logs tail /aws/ecs/prod"'),
    ).toBe("AWS_PROFILE=prod aws logs tail /aws/ecs/prod");
  });

  it("keeps command intact when quotes are unbalanced", () => {
    const raw = 'bash -lc "echo unbalanced';
    expect(unwrapShellCommand(raw)).toBe(raw);
  });
});

describe("classifyShellCommand", () => {
  it("classifies AWS CLI commands including wrappers, env prefixes, and compound chains", () => {
    expect(classifyShellCommand("aws s3 ls")).toMatchObject({ category: "aws", badge: "AWS" });
    expect(
      classifyShellCommand('bash -lc "AWS_PROFILE=prod sudo -E aws logs tail /aws/ecs/prod"'),
    ).toMatchObject({
      category: "aws",
      badge: "AWS",
      unwrappedCommand: "AWS_PROFILE=prod sudo -E aws logs tail /aws/ecs/prod",
    });
    expect(classifyShellCommand("cd infra && cdk diff")).toMatchObject({
      category: "aws",
      badge: "AWS",
    });
    expect(classifyShellCommand("time vision-todo-logs --since 10m")).toMatchObject({
      category: "aws",
      badge: "AWS",
    });
    expect(classifyShellCommand("echo ok || eksctl get cluster")).toMatchObject({
      category: "aws",
      badge: "AWS",
    });
    expect(classifyShellCommand("aws-vault exec prod -- sam deploy")).toMatchObject({
      category: "aws",
      badge: "AWS",
    });
  });

  it("classifies DB and SQL CLI commands as query", () => {
    expect(classifyShellCommand('psql "$DATABASE_URL" -c "SELECT now()"')).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
    expect(classifyShellCommand("sqlite3 app.db 'SELECT count(*) FROM users'")).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
    expect(classifyShellCommand("env PGPASSWORD=secret pgcli -h localhost")).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
    expect(classifyShellCommand("pnpm exec prisma db execute --file query.sql")).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
    expect(classifyShellCommand("cd db; duckdb analytics.duckdb -c 'SHOW TABLES'")).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
    expect(classifyShellCommand("redis-cli GET session:123")).toMatchObject({
      category: "query",
      badge: "QUERY",
    });
  });

  it("classifies general shell commands as cmd", () => {
    expect(classifyShellCommand("git status --short")).toMatchObject({
      category: "cmd",
      badge: "CMD",
    });
    expect(classifyShellCommand('bash -lc "pnpm test && pnpm build"')).toMatchObject({
      category: "cmd",
      badge: "CMD",
      unwrappedCommand: "pnpm test && pnpm build",
    });
  });
});

describe("sanitizeExternalUrl", () => {
  it("allows http and https URLs only", () => {
    expect(sanitizeExternalUrl("https://example.com/docs?q=1")).toBe(
      "https://example.com/docs?q=1",
    );
    expect(sanitizeExternalUrl("http://localhost:3000/test")).toBe("http://localhost:3000/test");
    expect(sanitizeExternalUrl("//example.com/path")).toBe("https://example.com/path");
    expect(sanitizeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeExternalUrl("data:text/html,hi")).toBeNull();
    expect(sanitizeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeExternalUrl("not a url")).toBeNull();
  });
});

describe("classifySpotlightCandidate", () => {
  it("extracts Skill tool invocations", () => {
    const result = classifySpotlightCandidate({
      id: "w1",
      itemType: "dynamic_tool",
      toolName: "Skill",
      skillInvocation: { name: "poteto-mode", args: "--fast" },
    });
    expect(result).toMatchObject({
      category: "skill",
      badge: "SKILL",
      skillName: "poteto-mode",
      skillArgs: "--fast",
      summary: "poteto-mode --fast",
    });
  });

  it("extracts SKILL.md reads and derives skillName from parent directory", () => {
    const result = classifySpotlightCandidate({
      id: "w2",
      itemType: "dynamic_tool",
      toolName: "Read",
      toolAction: "read",
      filePaths: ["/home/user/.agents/skills/keta-pr-evidence/SKILL.md"],
    });
    expect(result).toMatchObject({
      category: "skill",
      badge: "SKILL",
      skillName: "keta-pr-evidence",
      skillPath: "/home/user/.agents/skills/keta-pr-evidence/SKILL.md",
    });

    const rootSkill = classifySpotlightCandidate({
      id: "w3",
      itemType: "dynamic_tool",
      toolName: "view_file",
      toolAction: "read",
      filePaths: ["SKILL.md"],
    });
    expect(rootSkill).toMatchObject({
      category: "skill",
      badge: "SKILL",
      skillName: "SKILL.md",
      skillPath: "SKILL.md",
    });
  });

  it("excludes plain file reads, edits, writes, reasoning, and non-command notices", () => {
    expect(
      classifySpotlightCandidate({
        id: "r1",
        itemType: "reasoning",
        tone: "thinking",
        detail: "Let me think...",
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "f1",
        itemType: "dynamic_tool",
        toolName: "Read",
        toolAction: "read",
        filePaths: ["/repo/src/index.ts"],
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "e1",
        itemType: "dynamic_tool",
        toolName: "Edit",
        toolAction: "edit",
        filePaths: ["/repo/skills/my-skill/SKILL.md"],
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "fc1",
        itemType: "file_change",
        filePaths: ["/repo/src/app.ts"],
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "n1",
        itemType: "system_notice",
        label: "Notice",
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "a1",
        itemType: "approval_request",
        label: "Approve?",
      }),
    ).toBeNull();
  });

  it("includes legacy file_change entry only when it explicitly carries a command", () => {
    const legacy = classifySpotlightCandidate({
      id: "fc-cmd",
      itemType: "file_change",
      command: "git apply patch.diff",
    });
    expect(legacy).toMatchObject({
      category: "cmd",
      badge: "CMD",
      commandText: "git apply patch.diff",
    });
  });

  it("classifies file_search and MCP/query dynamic_tool calls as query", () => {
    const fileSearch = classifySpotlightCandidate({
      id: "fs1",
      itemType: "file_search",
      searchPattern: "K3TurnSpotlightHost",
    });
    expect(fileSearch).toMatchObject({
      category: "query",
      badge: "QUERY",
      queryText: "K3TurnSpotlightHost",
    });

    const mcpQuery = classifySpotlightCandidate({
      id: "mcp1",
      itemType: "dynamic_tool",
      toolName: "mcp__postgres__query",
      input: { sql: "SELECT * FROM runs LIMIT 5" },
    });
    expect(mcpQuery).toMatchObject({
      category: "query",
      badge: "QUERY",
      toolName: "mcp__postgres__query",
      queryText: "SELECT * FROM runs LIMIT 5",
    });
  });

  it("classifies web_search and web fetch tools with sanitized http(s) links", () => {
    const withResults = classifySpotlightCandidate({
      id: "ws1",
      itemType: "web_search",
      webSearchPatterns: ["vitest browser mode"],
      webSearchResults: [
        { url: "https://vitest.dev/guide/browser/", title: "Vitest Browser Mode" },
        { url: "javascript:alert(1)", title: "Bad" },
      ],
    });
    expect(withResults).toMatchObject({
      category: "url",
      badge: "URL",
      queryText: "vitest browser mode",
      links: [{ url: "https://vitest.dev/guide/browser/", title: "Vitest Browser Mode" }],
    });

    const searchOnly = classifySpotlightCandidate({
      id: "ws2",
      itemType: "web_search",
      webSearchPatterns: ["legend list react"],
    });
    expect(searchOnly).toMatchObject({
      category: "url",
      badge: "SEARCH",
      queryText: "legend list react",
      links: [],
    });

    const webFetch = classifySpotlightCandidate({
      id: "wf1",
      itemType: "dynamic_tool",
      toolName: "WebFetch",
      input: { url: "https://docs.example.com/api" },
    });
    expect(webFetch).toMatchObject({
      category: "url",
      badge: "URL",
      links: [{ url: "https://docs.example.com/api" }],
    });
  });

  it("handles complex shell wrappers, command -v guards, and heredoc bodies without false positives", () => {
    expect(
      classifySpotlightCandidate({
        id: "sh-eo",
        itemType: "command_execution",
        command: 'bash -eo pipefail -c "aws s3 ls"',
      }),
    ).toMatchObject({ category: "aws", badge: "AWS" });

    expect(
      classifySpotlightCandidate({
        id: "sh-dd",
        itemType: "command_execution",
        command: 'bash -lc -- "aws s3 ls"',
      }),
    ).toMatchObject({ category: "aws", badge: "AWS" });

    expect(
      classifySpotlightCandidate({
        id: "sh-env-u",
        itemType: "command_execution",
        command: 'env -u AWS_SESSION_TOKEN bash -lc "aws sts get-caller-identity"',
      }),
    ).toMatchObject({ category: "aws", badge: "AWS" });

    expect(
      classifySpotlightCandidate({
        id: "sh-sudo",
        itemType: "command_execution",
        command: 'sudo bash -lc "aws ec2 describe-instances"',
      }),
    ).toMatchObject({ category: "aws", badge: "AWS" });

    expect(
      classifySpotlightCandidate({
        id: "sh-ansic",
        itemType: "command_execution",
        command: "bash -lc $'aws s3 ls'",
      }),
    ).toMatchObject({ category: "aws", badge: "AWS" });

    expect(
      classifySpotlightCandidate({
        id: "sh-cmd-v",
        itemType: "command_execution",
        command: "command -v aws >/dev/null && git status",
      }),
    ).toMatchObject({ category: "cmd", badge: "CMD" });

    expect(
      classifySpotlightCandidate({
        id: "sh-heredoc",
        itemType: "command_execution",
        command: "cat <<'EOF' > notes.md\naws s3 ls\npsql -c 'SELECT 1'\nEOF",
      }),
    ).toMatchObject({ category: "cmd", badge: "CMD" });
  });

  it("avoids false positives on non-read SKILL.md tools, partial token matches, and triple-slash URLs", () => {
    expect(
      classifySpotlightCandidate({
        id: "grep-skill",
        itemType: "dynamic_tool",
        toolName: "Grep",
        toolAction: "code-search",
        filePaths: ["/repo/.agents/skills/poteto-mode/SKILL.md"],
        input: { pattern: "foo", path: "/repo/.agents/skills/poteto-mode/SKILL.md" },
      }),
    ).toMatchObject({ category: "query", badge: "QUERY" });

    expect(
      classifySpotlightCandidate({
        id: "ex-1",
        itemType: "dynamic_tool",
        toolName: "examine_file",
        input: { path: "a.ts" },
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "ex-2",
        itemType: "dynamic_tool",
        toolName: "create_widget",
        input: { name: "box" },
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "ex-3",
        itemType: "dynamic_tool",
        toolName: "update_checklist",
        input: { done: true },
      }),
    ).toBeNull();

    expect(
      classifySpotlightCandidate({
        id: "url-triple-slash",
        itemType: "web_search",
        webSearchPatterns: ["test"],
        webSearchResults: [{ url: "///etc/passwd", title: "Bad path" }],
      }),
    ).toMatchObject({
      category: "url",
      badge: "SEARCH",
      links: [],
    });
  });
});
