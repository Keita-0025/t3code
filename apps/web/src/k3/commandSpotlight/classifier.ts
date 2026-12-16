export type K3SpotlightCategory = "aws" | "query" | "cmd" | "skill" | "url";

export type K3SpotlightBadge = "AWS" | "QUERY" | "CMD" | "SKILL" | "URL" | "SEARCH";

export interface K3SpotlightLink {
  readonly url: string;
  readonly title?: string | undefined;
  readonly snippet?: string | undefined;
}

export interface K3SkillInvocationInput {
  readonly name: string;
  readonly args?: string | undefined;
}

export interface K3RawSpotlightCandidate {
  readonly id: string;
  readonly createdAt?: string | undefined;
  readonly itemType?: string | undefined;
  readonly tone?: string | undefined;
  readonly toolAction?: string | undefined;
  readonly toolName?: string | null | undefined;
  readonly toolTitle?: string | undefined;
  readonly label?: string | undefined;
  readonly detail?: string | undefined;
  readonly command?: string | undefined;
  readonly rawCommand?: string | undefined;
  readonly input?: unknown;
  readonly outputText?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly failed?: boolean | undefined;
  readonly filePaths?: ReadonlyArray<string> | undefined;
  readonly skillInvocation?: K3SkillInvocationInput | undefined;
  readonly searchPattern?: string | undefined;
  readonly webSearchPatterns?: ReadonlyArray<string> | undefined;
  readonly webSearchResults?:
    | ReadonlyArray<{
        readonly url?: string | undefined;
        readonly title?: string | undefined;
        readonly snippet?: string | undefined;
      }>
    | undefined;
}

export interface K3ClassifiedSpotlight {
  readonly category: K3SpotlightCategory;
  readonly badge: K3SpotlightBadge;
  readonly summary: string;
  readonly commandText?: string | undefined;
  readonly rawCommand?: string | undefined;
  readonly skillName?: string | undefined;
  readonly skillPath?: string | undefined;
  readonly skillArgs?: string | undefined;
  readonly toolName?: string | undefined;
  readonly queryText?: string | undefined;
  readonly links: ReadonlyArray<K3SpotlightLink>;
}

const EXCLUDED_ITEM_TYPES = new Set([
  "reasoning",
  "system_notice",
  "notification",
  "approval_request",
  "user_input_request",
  "checkpoint",
  "error",
  "todo_list",
  "compaction",
  "handoff",
  "fork",
  "thread_created",
  "subagent",
  "run_interrupt_request",
  "run_interrupt_result",
  "user_message",
  "assistant_message",
  "proposed_plan",
]);

const PLAIN_FILE_EDIT_OR_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "write",
  "write_file",
  "write_to_file",
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "notebookedit",
  "notebook_edit",
  "todowrite",
  "todo_write",
  "apply_patch",
]);

const EDIT_ONLY_TOOLS = new Set([
  "write",
  "write_file",
  "write_to_file",
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "notebookedit",
  "notebook_edit",
  "todowrite",
  "todo_write",
  "apply_patch",
]);

const READ_ONLY_TOOLS = new Set(["read", "read_file", "view_file", "open_file"]);

const AWS_PROGRAMS = new Set([
  "aws",
  "aws-vault",
  "sam",
  "cdk",
  "eksctl",
  "ecs-cli",
  "vision-todo-logs",
]);

const QUERY_CLI_PROGRAMS = new Set([
  "psql",
  "sqlite3",
  "mysql",
  "mariadb",
  "duckdb",
  "clickhouse-client",
  "mongosh",
  "redis-cli",
  "bq",
  "snowsql",
  "usql",
  "pgcli",
  "mycli",
  "turso",
  "sqlcmd",
  "mysqlsh",
  "litecli",
  "cqlsh",
]);

const SHELL_WRAPPER_PROGRAMS = new Set(["bash", "zsh", "sh", "dash", "ksh", "fish", "ash"]);

const COMMAND_PREFIX_WRAPPERS = new Set([
  "sudo",
  "env",
  "time",
  "command",
  "nohup",
  "exec",
  "nice",
]);

const PACKAGE_RUNNERS = new Set(["npx", "pnpm", "yarn", "bunx", "bun", "uvx"]);

const SKILL_MD_PATTERN = /(?:^|[\\/])SKILL\.md$/iu;

const WEB_TOOL_NAME_PATTERN =
  /(?:^|[_./:-])(?:web[_-]?fetch|web[_-]?search|fetch[_-]?url|web[_-]?browse|browse[_-]?(?:web|url|page|site)|open[_-]?url|http[_-]?get|scrape|search[_-]?web|google[_-]?search|perplexity|tavily|exa|firecrawl)(?:$|[_./:-])|(?:^|[:./])browse$/iu;

const QUERY_TOOL_NAME_PATTERN =
  /^mcp__|(?:^|[_./:-])(?:grep|ripgrep|rg|glob|find|search|query|sql|logs|describe|lookup|list|get|fetch|select)(?:$|[_./:-])/iu;

const QUERY_INPUT_KEYS = ["query", "sql", "pattern", "jql", "filter"] as const;
const URL_INPUT_KEYS = ["url", "href", "uri", "link", "urls", "website", "endpoint"] as const;
const PATH_INPUT_KEYS = [
  "path",
  "filePath",
  "file_path",
  "relativePath",
  "filename",
  "fileName",
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sanitizeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//") && !/^\/\/[^/\\]/u.test(trimmed)) {
    return null;
  }
  try {
    const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.hostname.length === 0) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeProgramName(token: string): string {
  const unquoted = stripOuterQuotes(token);
  const base = unquoted.split(/[\\/]/u).at(-1) ?? unquoted;
  return base.toLowerCase().replace(/\.exe$/u, "");
}

function stripOuterQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if (first === "'" && last === "'") {
      return token.slice(1, -1);
    }
    if (first === '"' && last === '"') {
      return token.slice(1, -1).replace(/\\(["\\$`])/gu, "$1");
    }
  }
  return token;
}

/**
 * Tokenizes a single shell command segment while respecting single quotes,
 * double quotes, ANSI-C `$'...'` quotes, and backslash escapes. Returns null if quotes are unbalanced.
 */
function tokenizeShellSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inAnsiSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inAnsiSingle) {
      if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === "n") current += "\n";
        else if (next === "t") current += "\t";
        else if (next === "r") current += "\r";
        else current += next;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inAnsiSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "$" && segment[i + 1] === "'") {
      inAnsiSingle = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inAnsiSingle || inDouble) {
    return null;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token);
}

function skipEnvFlags(tokens: ReadonlyArray<string>, startIdx: number): number {
  let idx = startIdx;
  while (idx < tokens.length) {
    const arg = tokens[idx]!;
    if (arg === "--") {
      idx += 1;
      break;
    }
    if (isEnvAssignment(arg)) {
      idx += 1;
      continue;
    }
    if (/^-[uCS]$/u.test(arg) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (
      (arg === "--unset" || arg === "--chdir" || arg === "--split-string") &&
      idx + 1 < tokens.length
    ) {
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function skipSudoFlags(tokens: ReadonlyArray<string>, startIdx: number): number {
  let idx = startIdx;
  while (idx < tokens.length) {
    const arg = tokens[idx]!;
    if (arg === "--") {
      idx += 1;
      break;
    }
    if (isEnvAssignment(arg)) {
      idx += 1;
      continue;
    }
    if (/^-[ugCphrt]$/u.test(arg) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (
      (arg === "--user" || arg === "--group" || arg === "--host" || arg === "--chdir") &&
      idx + 1 < tokens.length
    ) {
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

/**
 * Unwraps outer shell invocation wrappers such as `bash -lc "..."`,
 * `zsh -lc '...'`, `/bin/sh -c "..."`, `sudo bash -lc "..."`, and `env FOO=1 bash -lc "..."`.
 */
export function unwrapShellCommand(rawCommand: string): string {
  let current = rawCommand.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const tokens = tokenizeShellSegment(current);
    if (!tokens || tokens.length < 3) break;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (isEnvAssignment(tok)) {
        idx += 1;
        continue;
      }
      const prog = normalizeProgramName(tok);
      if (prog === "env") {
        idx = skipEnvFlags(tokens, idx + 1);
        continue;
      }
      if (prog === "sudo") {
        idx = skipSudoFlags(tokens, idx + 1);
        continue;
      }
      break;
    }

    const shellTok = tokens[idx];
    if (!shellTok) break;
    const shellProg = normalizeProgramName(shellTok);
    if (!SHELL_WRAPPER_PROGRAMS.has(shellProg)) break;

    let flagIdx = idx + 1;
    let foundCommandFlag = false;
    while (flagIdx < tokens.length) {
      const arg = tokens[flagIdx]!;
      if (arg === "--") {
        flagIdx += 1;
        break;
      }
      if (arg === "--command") {
        foundCommandFlag = true;
        flagIdx += 1;
        if (tokens[flagIdx] === "--") {
          flagIdx += 1;
        }
        break;
      }
      if (/^-[a-zA-Z]+$/u.test(arg)) {
        if (arg.includes("c")) {
          foundCommandFlag = true;
        }
        if (/[oO]$/u.test(arg) && flagIdx + 1 < tokens.length) {
          flagIdx += 2;
          continue;
        }
        flagIdx += 1;
        continue;
      }
      if (/^\+[a-zA-Z]+$/u.test(arg)) {
        if (/[oO]$/u.test(arg) && flagIdx + 1 < tokens.length) {
          flagIdx += 2;
          continue;
        }
        flagIdx += 1;
        continue;
      }
      if ((arg === "--rcfile" || arg === "--init-file") && flagIdx + 1 < tokens.length) {
        flagIdx += 2;
        continue;
      }
      if (arg.startsWith("--")) {
        flagIdx += 1;
        continue;
      }
      break;
    }

    if (!foundCommandFlag || flagIdx >= tokens.length) break;
    const script = tokens[flagIdx]!.trim();
    if (!script) break;
    // Only unwrap when the script is the payload (ignore optional $0 / positional args only if none or standard)
    if (flagIdx !== tokens.length - 1) break;
    current = script;
  }
  return current;
}

/**
 * Splits a shell command into top-level segments separated by `&&`, `||`, `;`, `|`, or newlines,
 * ignoring operators inside single/double/ANSI-C quotes and skipping heredoc body lines.
 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  let current = "";
  let inSingle = false;
  let inAnsiSingle = false;
  let inDouble = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inAnsiSingle) {
      current += ch;
      if (ch === "\\" && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "'") inAnsiSingle = false;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "\\" && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      inAnsiSingle = true;
      current += "$'";
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<") {
      if (command[i + 2] === "<") {
        current += "<<<";
        i += 2;
        continue;
      }
      let scan = i + 2;
      let stripTabs = false;
      if (command[scan] === "-") {
        stripTabs = true;
        scan += 1;
      }
      while (scan < command.length && (command[scan] === " " || command[scan] === "\t")) {
        scan += 1;
      }
      let delimiter = "";
      let delimQuote: "'" | '"' | null = null;
      while (scan < command.length) {
        const dc = command[scan]!;
        if (delimQuote !== null) {
          if (dc === delimQuote) {
            delimQuote = null;
          } else {
            delimiter += dc;
          }
          scan += 1;
          continue;
        }
        if (dc === "'" || dc === '"') {
          delimQuote = dc;
          scan += 1;
          continue;
        }
        if (dc === "\\" && scan + 1 < command.length) {
          delimiter += command[scan + 1]!;
          scan += 2;
          continue;
        }
        if (/[\s;&|<>()]/u.test(dc)) {
          break;
        }
        delimiter += dc;
        scan += 1;
      }
      if (delimiter.length > 0) {
        pendingHeredocs.push({ delimiter, stripTabs });
      }
      current += command.slice(i, scan);
      i = scan - 1;
      continue;
    }
    if (ch === "\n") {
      pushCurrent();
      if (pendingHeredocs.length > 0) {
        let cursor = i + 1;
        for (const heredoc of pendingHeredocs) {
          while (cursor < command.length) {
            const nextNewline = command.indexOf("\n", cursor);
            const lineEnd = nextNewline === -1 ? command.length : nextNewline;
            let line = command.slice(cursor, lineEnd);
            if (line.endsWith("\r")) {
              line = line.slice(0, -1);
            }
            const candidateLine = heredoc.stripTabs ? line.replace(/^\t+/u, "") : line;
            cursor = nextNewline === -1 ? command.length : nextNewline + 1;
            if (candidateLine === heredoc.delimiter) {
              break;
            }
          }
        }
        pendingHeredocs.length = 0;
        i = cursor - 1;
      }
      continue;
    }
    if (ch === ";") {
      pushCurrent();
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pushCurrent();
      i += 1;
      continue;
    }
    if (ch === "|") {
      pushCurrent();
      if (command[i + 1] === "|") {
        i += 1;
      }
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

/**
 * Strips leading env assignments and prefix wrappers (`sudo`, `env`, `time`, `command`, `nohup`, `nice`)
 * from a tokenized segment and returns the remaining command tokens.
 */
function stripSegmentWrappers(tokens: ReadonlyArray<string>): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const prog = normalizeProgramName(tok);
    if (!COMMAND_PREFIX_WRAPPERS.has(prog)) {
      break;
    }
    idx += 1;
    if (prog === "sudo") {
      idx = skipSudoFlags(tokens, idx);
      continue;
    }
    if (prog === "env") {
      idx = skipEnvFlags(tokens, idx);
      continue;
    }
    if (prog === "nice") {
      if (idx < tokens.length && tokens[idx] === "-n" && idx + 1 < tokens.length) {
        idx += 2;
      } else if (idx < tokens.length && /^-\d+$/u.test(tokens[idx]!)) {
        idx += 1;
      }
      continue;
    }
    if (prog === "time") {
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        idx += 1;
      }
      continue;
    }
    if (prog === "command") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx += 1;
          break;
        }
        if (/^-[a-zA-Z]*[vV][a-zA-Z]*$/u.test(arg)) {
          return [];
        }
        if (arg.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
  }
  return tokens.slice(idx);
}

function stripPackageRunnerPrefix(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  if (tokens.length < 2) return tokens;
  const first = normalizeProgramName(tokens[0]!);
  if (!PACKAGE_RUNNERS.has(first)) return tokens;
  let idx = 1;
  while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
    // Handle `--filter pkg` or `-F pkg` for pnpm/yarn
    if ((tokens[idx] === "--filter" || tokens[idx] === "-F") && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    idx += 1;
  }
  if (
    idx < tokens.length &&
    (tokens[idx] === "exec" || tokens[idx] === "dlx" || tokens[idx] === "run")
  ) {
    idx += 1;
  }
  return idx < tokens.length ? tokens.slice(idx) : tokens;
}

function classifySegmentTokens(rawTokens: ReadonlyArray<string>): "aws" | "query" | "cmd" {
  const unwrapped = stripSegmentWrappers(rawTokens);
  if (unwrapped.length === 0) return "cmd";

  const effective = stripPackageRunnerPrefix(unwrapped);
  const prog = normalizeProgramName(effective[0] ?? "");
  if (!prog) return "cmd";

  if (AWS_PROGRAMS.has(prog)) {
    return "aws";
  }
  if (QUERY_CLI_PROGRAMS.has(prog)) {
    return "query";
  }

  const sub1 = effective[1]?.toLowerCase();
  const sub2 = effective[2]?.toLowerCase();
  if (prog === "prisma" && sub1 === "db" && sub2 === "execute") {
    return "query";
  }
  if (prog === "wrangler" && sub1 === "d1" && sub2 === "execute") {
    return "query";
  }
  if (prog === "supabase" && sub1 === "db" && (sub2 === "query" || sub2 === "dump")) {
    return "query";
  }
  if ((prog === "cockroach" || prog === "surreal") && sub1 === "sql") {
    return "query";
  }
  if (prog === "gcloud" && sub1 === "sql" && sub2 === "connect") {
    return "query";
  }
  if (
    prog === "gcloud" &&
    sub1 === "spanner" &&
    effective.some((t) => t.toLowerCase() === "execute-sql")
  ) {
    return "query";
  }

  return "cmd";
}

export function classifyShellCommand(rawCommand: string): {
  readonly category: "aws" | "query" | "cmd";
  readonly badge: "AWS" | "QUERY" | "CMD";
  readonly unwrappedCommand: string;
} {
  const unwrappedCommand = unwrapShellCommand(rawCommand);
  const segments = splitShellSegments(unwrappedCommand);
  let foundQuery = false;

  for (const segment of segments) {
    const tokens = tokenizeShellSegment(segment) ?? segment.split(/\s+/u).filter(Boolean);
    const kind = classifySegmentTokens(tokens);
    if (kind === "aws") {
      return { category: "aws", badge: "AWS", unwrappedCommand };
    }
    if (kind === "query") {
      foundQuery = true;
    }
  }

  if (foundQuery) {
    return { category: "query", badge: "QUERY", unwrappedCommand };
  }
  return { category: "cmd", badge: "CMD", unwrappedCommand };
}

function extractSkillPathFromCandidate(candidate: K3RawSpotlightCandidate): string | undefined {
  const paths: string[] = [];
  if (candidate.filePaths) {
    for (const p of candidate.filePaths) {
      if (p.trim()) paths.push(p.trim());
    }
  }
  const inputRecord = asRecord(candidate.input);
  if (inputRecord) {
    for (const key of PATH_INPUT_KEYS) {
      const value = asNonEmptyString(inputRecord[key]);
      if (value) paths.push(value);
    }
  }
  return paths.find((p) => SKILL_MD_PATTERN.test(p));
}

function deriveSkillNameFromPath(skillPath: string): string {
  const normalized = skillPath.replaceAll("\\", "/").replace(/\/+$/u, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const parent = parts[parts.length - 2]!;
    if (parent && parent !== "." && parent !== "..") {
      return parent;
    }
  }
  return "SKILL.md";
}

function collectLinksFromUnknown(
  value: unknown,
  links: K3SpotlightLink[],
  seen: Set<string>,
  depth: number,
): void {
  if (depth > 4 || links.length >= 20 || value == null) return;
  if (typeof value === "string") {
    const safe = sanitizeExternalUrl(value);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      links.push({ url: safe });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectLinksFromUnknown(entry, links, seen, depth + 1);
      if (links.length >= 20) return;
    }
    return;
  }
  const record = asRecord(value);
  if (!record) return;

  for (const key of URL_INPUT_KEYS) {
    const raw = record[key];
    if (typeof raw === "string") {
      const safe = sanitizeExternalUrl(raw);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        links.push({
          url: safe,
          title: asNonEmptyString(record.title),
          snippet: asNonEmptyString(record.snippet),
        });
      }
    } else if (Array.isArray(raw)) {
      collectLinksFromUnknown(raw, links, seen, depth + 1);
    }
  }
  for (const nestedKey of ["results", "items", "links", "pages", "sources"]) {
    if (nestedKey in record) {
      collectLinksFromUnknown(record[nestedKey], links, seen, depth + 1);
    }
  }
}

function extractCandidateLinks(candidate: K3RawSpotlightCandidate): K3SpotlightLink[] {
  const links: K3SpotlightLink[] = [];
  const seen = new Set<string>();

  if (candidate.webSearchResults) {
    for (const result of candidate.webSearchResults) {
      const safe = sanitizeExternalUrl(result.url);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        links.push({
          url: safe,
          title: asNonEmptyString(result.title),
          snippet: asNonEmptyString(result.snippet),
        });
      }
    }
  }

  collectLinksFromUnknown(candidate.input, links, seen, 0);
  return links;
}

function extractQueryPreviewFromInput(input: unknown): string | undefined {
  const record = asRecord(input);
  if (!record) {
    return asNonEmptyString(input);
  }
  const preferredKeys = [
    ...QUERY_INPUT_KEYS,
    "glob",
    "globPattern",
    "q",
    "search",
    "term",
    "expression",
    "queries",
    "logGroupName",
    "log_group",
    "table",
    "prompt",
  ];
  for (const key of preferredKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
    if (Array.isArray(val)) {
      const joined = val
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim())
        .join(", ");
      if (joined) return joined;
    }
    if (val !== null && typeof val === "object") {
      try {
        const serialized = JSON.stringify(val);
        if (serialized && serialized !== "{}") return serialized;
      } catch {
        // Ignore unserializable objects.
      }
    }
  }
  return undefined;
}

function hasQueryInputKey(input: unknown): boolean {
  const record = asRecord(input);
  if (!record) return false;
  return QUERY_INPUT_KEYS.some((key) => {
    const value = record[key];
    if (typeof value === "string") return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    return (
      value !== null &&
      value !== undefined &&
      typeof value === "object" &&
      Object.keys(value).length > 0
    );
  });
}

export function classifySpotlightCandidate(
  candidate: K3RawSpotlightCandidate,
): K3ClassifiedSpotlight | null {
  const itemType = candidate.itemType;
  const tone = candidate.tone;

  if (tone === "thinking") return null;
  if (itemType && EXCLUDED_ITEM_TYPES.has(itemType)) return null;

  const commandSource =
    asNonEmptyString(candidate.command) ?? asNonEmptyString(candidate.rawCommand);

  // `file_change` is excluded unless a legacy entry explicitly carries a command.
  if (itemType === "file_change" && !commandSource) {
    return null;
  }

  const toolName = asNonEmptyString(candidate.toolName);
  const normalizedToolName = toolName?.toLowerCase();

  // 1. Skill tool invocation (`Skill` dynamic_tool)
  if (candidate.skillInvocation?.name.trim()) {
    const skillName = candidate.skillInvocation.name.trim();
    const skillArgs = asNonEmptyString(candidate.skillInvocation.args);
    const skillPath = extractSkillPathFromCandidate(candidate);
    return {
      category: "skill",
      badge: "SKILL",
      summary: skillArgs ? `${skillName} ${skillArgs}` : skillName,
      skillName,
      skillPath,
      skillArgs,
      toolName: toolName ?? "Skill",
      links: [],
    };
  }

  // 2. Shell commands (`command_execution` or entries with a shell command)
  if (itemType === "command_execution" || commandSource) {
    if (!commandSource) return null;
    const { category, badge, unwrappedCommand } = classifyShellCommand(commandSource);
    const displayCmd = unwrappedCommand || commandSource;
    return {
      category,
      badge,
      summary: displayCmd,
      commandText: displayCmd,
      rawCommand: asNonEmptyString(candidate.rawCommand) ?? commandSource,
      links: [],
    };
  }

  // 3. `SKILL.md` file Read (restricted to read operations, excluding search/write/edit tools)
  const isEditTool =
    candidate.toolAction === "edit" ||
    (normalizedToolName !== undefined && EDIT_ONLY_TOOLS.has(normalizedToolName));
  const isReadTool =
    candidate.toolAction === "read" ||
    (normalizedToolName !== undefined && READ_ONLY_TOOLS.has(normalizedToolName));
  if (!isEditTool && isReadTool) {
    const skillPath = extractSkillPathFromCandidate(candidate);
    if (skillPath) {
      const skillName = deriveSkillNameFromPath(skillPath);
      return {
        category: "skill",
        badge: "SKILL",
        summary: skillName,
        skillName,
        skillPath,
        toolName,
        links: [],
      };
    }
  }

  // 4. Web search / web fetch / browse tools with external URLs
  const links = extractCandidateLinks(candidate);
  if (itemType === "web_search") {
    const patterns = candidate.webSearchPatterns?.map((pattern) => pattern.trim()).filter(Boolean);
    const queryText =
      (patterns && patterns.length > 0 ? patterns.join(", ") : undefined) ??
      extractQueryPreviewFromInput(candidate.input) ??
      asNonEmptyString(candidate.toolTitle) ??
      asNonEmptyString(candidate.label);
    const badge: K3SpotlightBadge = links.length > 0 ? "URL" : "SEARCH";
    const summary = queryText ?? links[0]?.title ?? links[0]?.url ?? "Web search";
    return {
      category: "url",
      badge,
      summary,
      queryText,
      toolName,
      links,
    };
  }

  const isWebDynamicTool =
    (normalizedToolName !== undefined && WEB_TOOL_NAME_PATTERN.test(normalizedToolName)) ||
    (candidate.toolAction === "search" && links.length > 0);
  if (isWebDynamicTool) {
    const queryText = extractQueryPreviewFromInput(candidate.input);
    const badge: K3SpotlightBadge = links.length > 0 ? "URL" : "SEARCH";
    const summary =
      links[0]?.url ?? queryText ?? toolName ?? asNonEmptyString(candidate.toolTitle) ?? "Web";
    return {
      category: "url",
      badge,
      summary,
      queryText,
      toolName,
      links,
    };
  }

  // 5. File search (`file_search`)
  if (itemType === "file_search") {
    const queryText =
      asNonEmptyString(candidate.searchPattern) ??
      extractQueryPreviewFromInput(candidate.input) ??
      asNonEmptyString(candidate.toolTitle) ??
      asNonEmptyString(candidate.label);
    return {
      category: "query",
      badge: "QUERY",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- pure classifier fallback without React/i18n dependency
      summary: queryText ?? "File search",
      queryText,
      toolName,
      links: [],
    };
  }

  // 6. Exclude plain file read/edit/write tools (already checked for SKILL.md above)
  if (
    candidate.toolAction === "read" ||
    candidate.toolAction === "edit" ||
    (normalizedToolName !== undefined && PLAIN_FILE_EDIT_OR_READ_TOOLS.has(normalizedToolName))
  ) {
    return null;
  }

  // 7. Search / MCP / Query `dynamic_tool` calls
  const isSearchAction =
    candidate.toolAction === "file-search" ||
    candidate.toolAction === "code-search" ||
    candidate.toolAction === "search";
  const isQueryToolName =
    normalizedToolName !== undefined && QUERY_TOOL_NAME_PATTERN.test(normalizedToolName);
  const isQueryInput = hasQueryInputKey(candidate.input);

  if (isSearchAction || isQueryToolName || isQueryInput) {
    const queryText =
      asNonEmptyString(candidate.searchPattern) ??
      extractQueryPreviewFromInput(candidate.input) ??
      asNonEmptyString(candidate.detail) ??
      asNonEmptyString(candidate.toolTitle);
    const summary =
      toolName && queryText
        ? queryText.startsWith(toolName)
          ? queryText
          : `${toolName}: ${queryText}`
        : (queryText ?? toolName ?? asNonEmptyString(candidate.label) ?? "Query");
    return {
      category: "query",
      badge: "QUERY",
      summary,
      queryText,
      toolName,
      links,
    };
  }

  return null;
}
