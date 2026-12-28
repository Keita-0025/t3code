#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { readAppMetadata, resolveAsarPath } from "./apply-web-patch.mjs";

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = NodePath.resolve(SCRIPT_DIR, "..", "..");
export const DEFAULT_MANIFEST_PATH = NodePath.join(SCRIPT_DIR, "features.json");
export const DEFAULT_TARGETS_PATH = NodePath.join(SCRIPT_DIR, "targets.json");

const SHA40_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const COMMIT_PREFIX_PATTERN = /^[0-9a-f]{7,40}$/i;

// Only classify true test-runner/environment inability as unverifiable (never real TS/import breaks).
const UNVERIFIABLE_PATTERNS = [
  /Executable doesn't exist/i,
  /Please run the following command to download new browsers/i,
  /browserType\.launch/i,
  /Failed to launch browser/i,
  /command not found/i,
  /No test files found/i,
  /ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL.*ENOENT/i,
  /spawnSync .* ENOENT/i,
  /Failed to load url .*node_modules/i,
];

const CODE_BREAK_PATTERNS = [
  /error TS\d+/i,
  /typescript\(TS\d+\)/i,
  /Cannot find module ['"`](?:\.\.?\/|~\/|@t3tools\/)/i,
  /AssertionError/i,
  /SyntaxError/i,
  /ReferenceError/i,
];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodepoints(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256Buffer(buffer) {
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256FileSync(filePath) {
  return sha256Buffer(NodeFS.readFileSync(filePath));
}

function tryGetRepoHead(repoRoot) {
  const res = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return SHA40_PATTERN.test(sha) ? sha : null;
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function assertSafeGitRef(ref, label = "git ref") {
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`);
  }
  if (
    ref.startsWith("-") ||
    ref.includes(":") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    /[\s\x00-\x1f\x7f\\]/.test(ref)
  ) {
    throw new Error(`Invalid ${label} "${ref}": forbidden characters or refspec syntax`);
  }
  return ref;
}

export function assertSafeRemoteName(remote) {
  if (typeof remote !== "string" || !/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith("-")) {
    throw new Error(`Invalid git remote name "${String(remote)}"`);
  }
  return remote;
}

export function ensureWithinDir(baseDir, relPath, label = "path") {
  const resolvedBase = NodePath.resolve(baseDir);
  if (typeof relPath !== "string" || relPath.length === 0 || NodePath.isAbsolute(relPath)) {
    throw new Error(`Invalid ${label} "${String(relPath)}": must be a relative path`);
  }
  const target = NodePath.resolve(resolvedBase, relPath);
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${NodePath.sep}`)) {
    throw new Error(`Invalid ${label} "${relPath}": escapes directory "${resolvedBase}"`);
  }
  return target;
}

export function normalizeRelPath(relPath) {
  return relPath
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

export function matchesGlobPattern(filePath, pattern) {
  const normalizedFile = normalizeRelPath(filePath);
  const normalizedPattern = normalizeRelPath(pattern);
  if (normalizedPattern === normalizedFile) return true;
  if (normalizedPattern.endsWith("/**")) {
    const prefix = normalizedPattern.slice(0, -3);
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalizedPattern.endsWith("/*")) {
    const prefix = normalizedPattern.slice(0, -2);
    if (!normalizedFile.startsWith(`${prefix}/`)) return false;
    const rest = normalizedFile.slice(prefix.length + 1);
    return !rest.includes("/");
  }
  const escaped = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**", "___DOUBLE_STAR___")
    .replaceAll("*", "[^/]*")
    .replaceAll("___DOUBLE_STAR___", ".*");
  return new RegExp(`^${escaped}$`).test(normalizedFile);
}

export function matchesAnyPattern(filePath, patterns) {
  return patterns.some((pattern) => matchesGlobPattern(filePath, pattern));
}

export function runProcess(command, args, options = {}) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  return {
    command,
    args,
    cwd: options.cwd ?? process.cwd(),
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

export function runGit(repoDir, args, options = {}) {
  return runProcess("git", args, {
    cwd: repoDir,
    input: options.input,
    env: options.env,
  });
}

function requireGitOk(repoDir, args, label) {
  const res = runGit(repoDir, args);
  if (res.error || res.status !== 0) {
    const detail = res.error ? res.error.message : (res.stderr || res.stdout).trim();
    throw new Error(`${label} failed (git ${args.join(" ")}): ${detail}`);
  }
  return res.stdout;
}

function validateFeatureCommonFields(feature, resolvedPath) {
  if (
    !Array.isArray(feature.allowedPaths) ||
    feature.allowedPaths.length === 0 ||
    feature.allowedPaths.some((p) => typeof p !== "string" || p.length === 0)
  ) {
    throw new Error(`Feature "${feature.id}" must define non-empty string allowedPaths`);
  }
  if (
    feature.excludePaths !== undefined &&
    (!Array.isArray(feature.excludePaths) ||
      feature.excludePaths.some((p) => typeof p !== "string" || p.length === 0))
  ) {
    throw new Error(`Feature "${feature.id}" has invalid excludePaths`);
  }
  if (!Array.isArray(feature.tests)) {
    throw new Error(`Feature "${feature.id}" must define tests array in "${resolvedPath}"`);
  }
  for (const spec of feature.tests) {
    if (
      !isPlainObject(spec) ||
      typeof spec.name !== "string" ||
      spec.name.length === 0 ||
      typeof spec.command !== "string" ||
      spec.command.length === 0 ||
      !Array.isArray(spec.args) ||
      spec.args.some((a) => typeof a !== "string")
    ) {
      throw new Error(`Feature "${feature.id}" has invalid test specification`);
    }
    if (spec.cwd !== undefined) {
      ensureWithinDir("/worktree-check", spec.cwd, `feature "${feature.id}" test cwd`);
    }
  }
}

export function loadTargetsConfig(targetsPath = DEFAULT_TARGETS_PATH, options = {}) {
  const resolvedPath = NodePath.resolve(targetsPath);
  if (!NodeFS.existsSync(resolvedPath)) {
    if (options.required) {
      throw new Error(`Targets config not found: ${resolvedPath}`);
    }
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse targets config "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !isPlainObject(parsed.targets)) {
    throw new Error(`Invalid targets config schema in "${resolvedPath}"`);
  }
  for (const [targetKey, entry] of Object.entries(parsed.targets)) {
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid target entry "${targetKey}" in "${resolvedPath}"`);
    }
    if (typeof entry.commit !== "string" || !SHA40_PATTERN.test(entry.commit)) {
      throw new Error(`Target "${targetKey}" has invalid commit SHA "${String(entry.commit)}"`);
    }
    if (entry.syncMode !== "git-commits" && entry.syncMode !== "compat-patches") {
      throw new Error(`Target "${targetKey}" has unsupported syncMode "${String(entry.syncMode)}"`);
    }
    if (
      entry.syncMode === "compat-patches" &&
      (typeof entry.compatManifest !== "string" || entry.compatManifest.length === 0)
    ) {
      throw new Error(`Target "${targetKey}" requires compatManifest for compat-patches syncMode`);
    }
    if (
      !Array.isArray(entry.requiredFeatureIds) ||
      entry.requiredFeatureIds.length === 0 ||
      entry.requiredFeatureIds.some((id) => typeof id !== "string" || id.length === 0)
    ) {
      throw new Error(`Target "${targetKey}" must define non-empty requiredFeatureIds`);
    }
  }
  return {
    targetsPath: resolvedPath,
    schemaVersion: parsed.schemaVersion,
    defaultTarget: typeof parsed.defaultTarget === "string" ? parsed.defaultTarget : null,
    targets: parsed.targets,
  };
}

export function findTargetByCommit(targetsConfig, commitSha) {
  if (!targetsConfig || !commitSha) return null;
  const lower = commitSha.toLowerCase();
  for (const [key, entry] of Object.entries(targetsConfig.targets)) {
    if (entry.commit.toLowerCase() === lower) {
      return { key, entry };
    }
  }
  return null;
}

export function loadCompatManifest(compatManifestPath, expectedCommit = null) {
  const resolvedPath = NodePath.resolve(compatManifestPath);
  if (!NodeFS.existsSync(resolvedPath)) {
    throw new Error(`Compat manifest not found: ${resolvedPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse compat manifest "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== 1 ||
    parsed.mode !== "compat-patches" ||
    !isPlainObject(parsed.upstreamBase) ||
    typeof parsed.upstreamBase.commit !== "string" ||
    !SHA40_PATTERN.test(parsed.upstreamBase.commit) ||
    !Array.isArray(parsed.features)
  ) {
    throw new Error(`Invalid compat-patches manifest schema in "${resolvedPath}"`);
  }
  if (
    expectedCommit !== null &&
    parsed.upstreamBase.commit.toLowerCase() !== expectedCommit.toLowerCase()
  ) {
    throw new Error(
      `Compat manifest "${resolvedPath}" upstreamBase.commit (${parsed.upstreamBase.commit}) does not match resolved upstream commit (${expectedCommit})`,
    );
  }

  const compatDir = NodePath.dirname(resolvedPath);
  const seenIds = new Set();
  const normalizedFeatures = [];

  for (const feature of parsed.features) {
    if (!isPlainObject(feature)) {
      throw new Error(`Invalid compat feature entry in "${resolvedPath}"`);
    }
    if (typeof feature.id !== "string" || feature.id.length === 0) {
      throw new Error(`Compat feature entry missing valid "id" in "${resolvedPath}"`);
    }
    if (seenIds.has(feature.id)) {
      throw new Error(`Duplicate compat feature id "${feature.id}" in "${resolvedPath}"`);
    }
    seenIds.add(feature.id);

    if (typeof feature.patchFile !== "string" || feature.patchFile.length === 0) {
      throw new Error(`Compat feature "${feature.id}" missing valid "patchFile"`);
    }
    ensureWithinDir(compatDir, feature.patchFile, `compat feature "${feature.id}" patchFile`);
    if (typeof feature.patchSha256 !== "string" || !SHA256_PATTERN.test(feature.patchSha256)) {
      throw new Error(
        `Compat feature "${feature.id}" has invalid patchSha256 "${String(feature.patchSha256)}"`,
      );
    }
    validateFeatureCommonFields(feature, resolvedPath);
    normalizedFeatures.push({
      ...feature,
      _compatDir: compatDir,
    });
  }

  for (const feature of normalizedFeatures) {
    for (const dep of feature.dependsOn ?? []) {
      if (!seenIds.has(dep)) {
        throw new Error(`Compat feature "${feature.id}" depends on unknown feature "${dep}"`);
      }
    }
  }

  return {
    manifestPath: resolvedPath,
    schemaVersion: parsed.schemaVersion,
    mode: "compat-patches",
    target: typeof parsed.target === "string" ? parsed.target : null,
    defaultUpstreamBase: parsed.upstreamBase,
    compatDir,
    features: normalizedFeatures,
  };
}

export function loadFeatureManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const resolvedPath = NodePath.resolve(manifestPath);
  if (!NodeFS.existsSync(resolvedPath)) {
    throw new Error(`Feature manifest not found: ${resolvedPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse feature manifest "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (isPlainObject(parsed) && parsed.mode === "compat-patches") {
    return loadCompatManifest(resolvedPath);
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.features)) {
    throw new Error(`Invalid feature manifest schema in "${resolvedPath}"`);
  }
  const seenIds = new Set();
  for (const feature of parsed.features) {
    if (!isPlainObject(feature)) {
      throw new Error(`Invalid feature entry in "${resolvedPath}"`);
    }
    if (typeof feature.id !== "string" || feature.id.length === 0) {
      throw new Error(`Feature entry missing valid "id" in "${resolvedPath}"`);
    }
    if (seenIds.has(feature.id)) {
      throw new Error(`Duplicate feature id "${feature.id}" in "${resolvedPath}"`);
    }
    seenIds.add(feature.id);
    assertSafeGitRef(feature.branch, `feature "${feature.id}" branch`);
    if (typeof feature.baseSha !== "string" || !SHA40_PATTERN.test(feature.baseSha)) {
      throw new Error(`Feature "${feature.id}" has invalid baseSha "${feature.baseSha}"`);
    }
    if (typeof feature.pinnedSha !== "string" || !SHA40_PATTERN.test(feature.pinnedSha)) {
      throw new Error(`Feature "${feature.id}" has invalid pinnedSha "${feature.pinnedSha}"`);
    }
    if (
      feature.originUpstreamSha !== undefined &&
      (typeof feature.originUpstreamSha !== "string" ||
        !SHA40_PATTERN.test(feature.originUpstreamSha))
    ) {
      throw new Error(
        `Feature "${feature.id}" has invalid originUpstreamSha "${feature.originUpstreamSha}"`,
      );
    }
    validateFeatureCommonFields(feature, resolvedPath);
  }

  for (const feature of parsed.features) {
    for (const dep of feature.dependsOn ?? []) {
      if (!seenIds.has(dep)) {
        throw new Error(`Feature "${feature.id}" depends on unknown feature "${dep}"`);
      }
    }
  }

  return {
    manifestPath: resolvedPath,
    schemaVersion: parsed.schemaVersion,
    mode: "git-commits",
    target: null,
    defaultUpstreamBase: parsed.defaultUpstreamBase ?? null,
    features: parsed.features,
  };
}

export function sortFeaturesTopologically(features) {
  const byId = new Map(features.map((f) => [f.id, f]));
  const state = new Map();
  const ordered = [];

  const visit = (id, trail) => {
    const current = state.get(id) ?? 0;
    if (current === 2) return;
    if (current === 1) {
      throw new Error(`Cyclic feature dependency detected: ${[...trail, id].join(" -> ")}`);
    }
    state.set(id, 1);
    const feature = byId.get(id);
    if (!feature) return;
    for (const depId of feature.dependsOn ?? []) {
      if (byId.has(depId)) {
        visit(depId, [...trail, id]);
      }
    }
    state.set(id, 2);
    ordered.push(feature);
  };

  for (const feature of features) {
    visit(feature.id, []);
  }
  return ordered;
}

export function selectRequestedFeatures(manifest, options = {}) {
  const allById = new Map(manifest.features.map((f) => [f.id, f]));
  const validateId = (id) => {
    if (!allById.has(id)) {
      const valid = [...allById.keys()].join(", ");
      throw new Error(`Unknown K3 feature "${id}". Valid features: ${valid}`);
    }
  };

  let selectedIds;
  if (Array.isArray(options.features) && options.features.length > 0) {
    for (const id of options.features) validateId(id);
    selectedIds = new Set(options.features);
  } else {
    selectedIds = new Set(manifest.features.filter((f) => f.enabled !== false).map((f) => f.id));
  }

  for (const id of options.enable ?? []) {
    validateId(id);
    selectedIds.add(id);
  }
  for (const id of options.disable ?? []) {
    validateId(id);
    selectedIds.delete(id);
  }

  const orderedAll = sortFeaturesTopologically(manifest.features);
  const selected = orderedAll.filter((f) => selectedIds.has(f.id));
  const disabled = orderedAll.filter((f) => !selectedIds.has(f.id));
  return { selected, disabled, orderedAll };
}

export function resolveUpstreamBase(repoRoot, manifest, options = {}) {
  let source = "manifest-default";
  let requestedRef =
    manifest.defaultUpstreamBase?.commit ?? manifest.defaultUpstreamBase?.ref ?? null;
  let appVersion = null;
  let appAsarPath = null;

  if (options.fromAsar || options.fromApp) {
    appAsarPath = resolveAsarPath({
      appPath: options.fromApp,
      asarPath: options.fromAsar,
    });
    const metadata = readAppMetadata(appAsarPath);
    appVersion = metadata.version ?? null;
    if (!metadata.t3codeCommitHash || !COMMIT_PREFIX_PATTERN.test(metadata.t3codeCommitHash)) {
      throw new Error(
        `App ASAR "${appAsarPath}" does not contain a valid t3codeCommitHash (got: ${String(metadata.t3codeCommitHash)})`,
      );
    }
    requestedRef = metadata.t3codeCommitHash;
    source = options.fromAsar ? "asar-metadata" : "app-metadata";
  } else if (options.base) {
    requestedRef = options.base;
    source = "cli-base";
  }

  if (!requestedRef) {
    throw new Error(
      "No upstream base commit or ref specified (use --base, --from-app, or --from-asar).",
    );
  }
  assertSafeGitRef(requestedRef, "upstream base ref");

  if (options.fetch) {
    const remote = assertSafeRemoteName(options.remote || detectDefaultRemote(repoRoot));
    requireGitOk(repoRoot, ["fetch", "--tags", "--", remote], `Fetch tags from ${remote}`);
    const checkExisting = runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${requestedRef}^{commit}`,
    ]);
    if (checkExisting.status !== 0) {
      runGit(repoRoot, ["fetch", "--", remote, requestedRef]);
    }
  }

  const resolved = runGit(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${requestedRef}^{commit}`,
  ]);
  if (resolved.status !== 0) {
    throw new Error(
      `Could not resolve exact upstream base commit "${requestedRef}" in "${repoRoot}". ` +
        `Fetch upstream refs first or pass --fetch --remote <name>.`,
    );
  }
  const commit = resolved.stdout.trim();
  if (!SHA40_PATTERN.test(commit)) {
    throw new Error(
      `Resolved upstream base "${requestedRef}" is not a valid 40-char commit SHA: "${commit}"`,
    );
  }

  if (
    source === "manifest-default" &&
    manifest.defaultUpstreamBase?.ref &&
    manifest.defaultUpstreamBase?.commit
  ) {
    assertSafeGitRef(manifest.defaultUpstreamBase.ref, "manifest defaultUpstreamBase.ref");
    const refCheck = runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${manifest.defaultUpstreamBase.ref}^{commit}`,
    ]);
    if (refCheck.status === 0 && refCheck.stdout.trim() !== manifest.defaultUpstreamBase.commit) {
      throw new Error(
        `Default upstream ref "${manifest.defaultUpstreamBase.ref}" points to ${refCheck.stdout.trim()}, ` +
          `expected ${manifest.defaultUpstreamBase.commit}. Pass --base explicitly.`,
      );
    }
  }

  const subject = runGit(repoRoot, ["show", "-s", "--format=%s", commit]).stdout.trim();
  return {
    source,
    requestedRef,
    commit,
    shortCommit: commit.slice(0, 10),
    subject,
    appVersion,
    appAsarPath,
  };
}

function detectDefaultRemote(repoRoot) {
  if (runGit(repoRoot, ["remote", "get-url", "upstream"]).status === 0) {
    return "upstream";
  }
  return "origin";
}

function parseUnifiedZeroHunks(diffText) {
  const hunks = [];
  const lines = diffText.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    const removed = [];
    const added = [];
    let noNewlineOld = false;
    let noNewlineNew = false;
    i += 1;
    let lastKind = null;
    while (i < lines.length && !lines[i].startsWith("@@ ") && !lines[i].startsWith("diff --git ")) {
      const entry = lines[i];
      if (entry.startsWith("-")) {
        removed.push(entry.slice(1));
        lastKind = "-";
      } else if (entry.startsWith("+")) {
        added.push(entry.slice(1));
        lastKind = "+";
      } else if (entry === "\\ No newline at end of file") {
        if (lastKind === "-") noNewlineOld = true;
        if (lastKind === "+") noNewlineNew = true;
      }
      i += 1;
    }
    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      removed,
      added,
      noNewlineOld,
      noNewlineNew,
    });
  }
  return hunks;
}

function splitFileLines(content) {
  const endsWithNewline = content.endsWith("\n");
  if (content.length === 0) {
    return { lines: [], endsWithNewline: false };
  }
  const body = endsWithNewline ? content.slice(0, -1) : content;
  return { lines: body.split("\n"), endsWithNewline };
}

function joinFileLines(lines, endsWithNewline) {
  if (lines.length === 0) return "";
  return endsWithNewline ? `${lines.join("\n")}\n` : lines.join("\n");
}

/**
 * Synthesizes a clean patch rooted at `originUpstreamSha` for a legacy stacked feature
 * (`originUpstreamSha -> baseSha -> pinnedSha`), stripping ONLY untouched ancestor hunks.
 * Fails closed (`null`) if the feature modifies or deletes any line owned by a stacked ancestor.
 */
export function buildDestackedFileTexts(repoRoot, originSha, baseSha, pinnedSha, filePath) {
  const originShow = runGit(repoRoot, ["show", `${originSha}:${filePath}`]);
  const baseShow = runGit(repoRoot, ["show", `${baseSha}:${filePath}`]);
  const tipShow = runGit(repoRoot, ["show", `${pinnedSha}:${filePath}`]);
  if (originShow.status !== 0 || baseShow.status !== 0 || tipShow.status !== 0) {
    return null;
  }

  const ancestorDiff = runGit(repoRoot, ["diff", "-U0", originSha, baseSha, "--", filePath]);
  const featureDiff = runGit(repoRoot, ["diff", "-U0", baseSha, pinnedSha, "--", filePath]);
  if (ancestorDiff.status !== 0 || featureDiff.status !== 0) {
    return null;
  }

  const ancestorHunks = parseUnifiedZeroHunks(ancestorDiff.stdout);
  const featureHunks = parseUnifiedZeroHunks(featureDiff.stdout);
  if (ancestorHunks.length === 0) {
    return { cleanBase: originShow.stdout, cleanTip: tipShow.stdout };
  }

  const ancestorIntervals = ancestorHunks.map((h) => ({
    start: h.newStart,
    end: h.newCount > 0 ? h.newStart + h.newCount - 1 : h.newStart,
    isPureDeletionInBase: h.newCount === 0,
    ...h,
  }));

  for (const fh of featureHunks) {
    if (fh.oldCount === 0) {
      for (const ah of ancestorIntervals) {
        if (!ah.isPureDeletionInBase && fh.oldStart >= ah.start && fh.oldStart < ah.end) {
          return null;
        }
      }
      continue;
    }
    const fStart = fh.oldStart;
    const fEnd = fh.oldStart + fh.oldCount - 1;
    for (const ah of ancestorIntervals) {
      if (ah.isPureDeletionInBase) {
        if (ah.start >= fStart && ah.start < fEnd) {
          return null;
        }
      } else if (fStart <= ah.end && fEnd >= ah.start) {
        return null;
      }
    }
  }

  const baseParsed = splitFileLines(baseShow.stdout);
  const originParsed = splitFileLines(originShow.stdout);
  const tipParsed = splitFileLines(tipShow.stdout);

  const ancestorAtLine = new Map();
  const ancestorInsertAfter = new Map();
  for (const ah of ancestorIntervals) {
    if (ah.isPureDeletionInBase) {
      const list = ancestorInsertAfter.get(ah.newStart) ?? [];
      list.push(ah);
      ancestorInsertAfter.set(ah.newStart, list);
    } else {
      ancestorAtLine.set(ah.start, ah);
    }
  }

  const featureAtLine = new Map();
  const featureInsertAfter = new Map();
  for (const fh of featureHunks) {
    if (fh.oldCount === 0) {
      const list = featureInsertAfter.get(fh.oldStart) ?? [];
      list.push(fh);
      featureInsertAfter.set(fh.oldStart, list);
    } else {
      featureAtLine.set(fh.oldStart, fh);
    }
  }

  const cleanBaseLines = [];
  const cleanTipLines = [];

  const emitInsertionsAfter = (lineNum) => {
    for (const ah of ancestorInsertAfter.get(lineNum) ?? []) {
      cleanBaseLines.push(...ah.removed);
      cleanTipLines.push(...ah.removed);
    }
    for (const fh of featureInsertAfter.get(lineNum) ?? []) {
      cleanTipLines.push(...fh.added);
    }
  };

  emitInsertionsAfter(0);

  let lineNum = 1;
  while (lineNum <= baseParsed.lines.length) {
    const ah = ancestorAtLine.get(lineNum);
    if (ah) {
      cleanBaseLines.push(...ah.removed);
      cleanTipLines.push(...ah.removed);
      const endLine = ah.start + ah.newCount - 1;
      for (let cursor = ah.start; cursor <= endLine; cursor += 1) {
        emitInsertionsAfter(cursor);
      }
      lineNum = endLine + 1;
      continue;
    }

    const fh = featureAtLine.get(lineNum);
    if (fh) {
      for (let k = 0; k < fh.oldCount; k += 1) {
        cleanBaseLines.push(baseParsed.lines[lineNum - 1 + k]);
      }
      cleanTipLines.push(...fh.added);
      const endLine = fh.oldStart + fh.oldCount - 1;
      for (let cursor = fh.oldStart; cursor <= endLine; cursor += 1) {
        emitInsertionsAfter(cursor);
      }
      lineNum = endLine + 1;
      continue;
    }

    const unchanged = baseParsed.lines[lineNum - 1];
    cleanBaseLines.push(unchanged);
    cleanTipLines.push(unchanged);
    emitInsertionsAfter(lineNum);
    lineNum += 1;
  }

  // Only adopt tip's trailing newline if the feature itself changed the trailing newline state.
  const featureChangedTrailingNewline = tipParsed.endsWithNewline !== baseParsed.endsWithNewline;
  const cleanTipEndsWithNewline = featureChangedTrailingNewline
    ? tipParsed.endsWithNewline
    : originParsed.endsWithNewline;

  const cleanBase = joinFileLines(cleanBaseLines, originParsed.endsWithNewline);
  const cleanTip = joinFileLines(cleanTipLines, cleanTipEndsWithNewline);

  if (cleanBase !== originShow.stdout) {
    return null;
  }
  return { cleanBase, cleanTip };
}

export function rewriteNoIndexDiffHeaders(diffText, filePath) {
  return diffText
    .replace(/^diff --git .*\n/, () => `diff --git a/${filePath} b/${filePath}\n`)
    .replace(/^index [0-9a-f]+\.\.[0-9a-f]+( \d+)?\n/m, () => "")
    .replace(/^--- .*\n/m, () => `--- a/${filePath}\n`)
    .replace(/^\+\+\+ .*\n/m, () => `+++ b/${filePath}\n`);
}

const ASI_SENSITIVE_KEYWORDS = new Set(["return", "throw", "break", "continue", "yield"]);
const JS_TS_FILE_PATTERN = /\.(?:[cm]?[jt]sx?)$/i;

export function isJsTsSourcePath(filePath) {
  return typeof filePath === "string" && JS_TS_FILE_PATTERN.test(filePath);
}

function consumeTemplateLiteral(source, startIndex) {
  let i = startIndex + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\" && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (c === "`") {
      return i + 1;
    }
    if (c === "$" && source[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const inner = source[i];
        if (inner === "'" || inner === '"') {
          const q = inner;
          i += 1;
          while (i < source.length) {
            if (source[i] === "\\" && i + 1 < source.length) {
              i += 2;
            } else if (source[i] === q) {
              i += 1;
              break;
            } else {
              i += 1;
            }
          }
          continue;
        }
        if (inner === "`") {
          i = consumeTemplateLiteral(source, i);
          continue;
        }
        if (inner === "/" && source[i + 1] === "/") {
          const end = source.indexOf("\n", i + 2);
          i = end === -1 ? source.length : end + 1;
          continue;
        }
        if (inner === "/" && source[i + 1] === "*") {
          const end = source.indexOf("*/", i + 2);
          i = end === -1 ? source.length : end + 2;
          continue;
        }
        if (inner === "{") depth += 1;
        else if (inner === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return source.length;
}

export function normalizeCodeFormattingTokens(source) {
  let sentinel = "__K3FMTTOK_";
  while (source.includes(sentinel)) {
    sentinel += "X";
  }
  const protectedTokens = [];
  const pushProtected = (raw) => {
    const idx = protectedTokens.length;
    protectedTokens.push(raw);
    return `${sentinel}${idx}_END__`;
  };

  let out = "";
  let i = 0;
  let afterAsiKeyword = false;
  let prevCodeChar = "";

  while (i < source.length) {
    const ch = source[i];

    // Protect single/double-quoted string literals verbatim via placeholder
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        if (c === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      out += pushProtected(source.slice(start, i));
      afterAsiKeyword = false;
      prevCodeChar = quote;
      continue;
    }

    // Protect template literals verbatim via placeholder
    if (ch === "`") {
      const start = i;
      i = consumeTemplateLiteral(source, start);
      out += pushProtected(source.slice(start, i));
      afterAsiKeyword = false;
      prevCodeChar = "`";
      continue;
    }

    // Protect line comments verbatim via placeholder (leaving line terminator for whitespace handling)
    if (ch === "/" && source[i + 1] === "/") {
      let end = i + 2;
      while (
        end < source.length &&
        source[end] !== "\n" &&
        source[end] !== "\r" &&
        source[end] !== "\u2028" &&
        source[end] !== "\u2029"
      ) {
        end += 1;
      }
      out += pushProtected(source.slice(i, end));
      i = end;
      continue;
    }

    // Protect block comments verbatim via placeholder
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const sliceEnd = end === -1 ? source.length : end + 2;
      const comment = source.slice(i, sliceEnd);
      out += pushProtected(comment);
      if (afterAsiKeyword && /[\r\n\u2028\u2029]/.test(comment)) {
        out += "\n";
        afterAsiKeyword = false;
      }
      i = sliceEnd;
      continue;
    }

    // Collapse whitespace outside literals/comments while preserving newlines after ASI-sensitive keywords
    if (/\s/.test(ch)) {
      let hasLineTerminator = false;
      while (i < source.length && /\s/.test(source[i])) {
        if (
          source[i] === "\n" ||
          source[i] === "\r" ||
          source[i] === "\u2028" ||
          source[i] === "\u2029"
        ) {
          hasLineTerminator = true;
        }
        i += 1;
      }
      if (afterAsiKeyword && hasLineTerminator) {
        if (!out.endsWith("\n")) {
          if (out.endsWith(" ")) {
            out = `${out.slice(0, -1)}\n`;
          } else {
            out += "\n";
          }
        }
        afterAsiKeyword = false;
      } else if (out.length > 0 && !out.endsWith(" ") && !out.endsWith("\n")) {
        out += " ";
      }
      continue;
    }

    // Scan full identifiers so only standalone ASI-sensitive keywords trigger newline preservation
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) {
        i += 1;
      }
      const ident = source.slice(start, i);
      out += ident;
      afterAsiKeyword = prevCodeChar !== "." && ASI_SENSITIVE_KEYWORDS.has(ident);
      prevCodeChar = ident[ident.length - 1];
      continue;
    }

    out += ch;
    afterAsiKeyword = false;
    prevCodeChar = ch;
    i += 1;
  }

  const normalized = out
    .replace(/[ \t]*([{}()[\],;])[ \t]*/g, "$1")
    .replace(/,([}\])])/g, "$1")
    .trim();

  if (protectedTokens.length === 0) {
    return normalized;
  }
  const placeholderRe = new RegExp(`${sentinel}(\\d+)_END__`, "g");
  return normalized.replace(placeholderRe, (_match, idx) => protectedTokens[Number(idx)]);
}

export function isFormatOnlyEquivalent(filePath, leftSource, rightSource) {
  if (!isJsTsSourcePath(filePath)) {
    return false;
  }
  return normalizeCodeFormattingTokens(leftSource) === normalizeCodeFormattingTokens(rightSource);
}

function unquoteGitPatchPath(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  let result = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next === "n") result += "\n";
      else if (next === "t") result += "\t";
      else if (next === "r") result += "\r";
      else if (next === '"' || next === "\\") result += next;
      else if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          result += String.fromCharCode(parseInt(oct, 8));
          i += 2;
        } else {
          result += next;
        }
      } else {
        result += next;
      }
      i += 1;
    } else {
      result += inner[i];
    }
  }
  return result;
}

function stripGitDiffPrefix(rawPath) {
  const unquoted = unquoteGitPatchPath(rawPath);
  if (unquoted === "/dev/null") return null;
  const stripped = unquoted.replace(/^[ab]\//, "");
  if (
    stripped.length === 0 ||
    NodePath.isAbsolute(stripped) ||
    stripped.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`Invalid or unsafe path in compat patch: "${rawPath}"`);
  }
  return normalizeRelPath(stripped);
}

export function parsePatchTouchedPaths(patchText) {
  const touched = new Set();
  const lines = patchText.split(/\r?\n/);
  let inHeader = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      const rest = line.slice("diff --git ".length).trim();
      let leftRaw = null;
      let rightRaw = null;
      if (rest.startsWith('"')) {
        const match = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
        if (!match) {
          throw new Error(`Malformed diff --git header in compat patch: "${line}"`);
        }
        leftRaw = match[1];
        rightRaw = match[2];
      } else {
        const splitIdx = rest.indexOf(" b/");
        if (splitIdx === -1) {
          throw new Error(`Malformed diff --git header in compat patch: "${line}"`);
        }
        leftRaw = rest.slice(0, splitIdx);
        rightRaw = rest.slice(splitIdx + 1);
      }
      const leftPath = stripGitDiffPrefix(leftRaw);
      const rightPath = stripGitDiffPrefix(rightRaw);
      if (leftPath) touched.add(leftPath);
      if (rightPath) touched.add(rightPath);
    } else if (line.startsWith("@@ ") || line === "GIT binary patch") {
      inHeader = false;
    } else if (!inHeader) {
      continue;
    } else if (line.startsWith("--- ")) {
      const p = stripGitDiffPrefix(line.slice(4).split("\t")[0]);
      if (p) touched.add(p);
    } else if (line.startsWith("+++ ")) {
      const p = stripGitDiffPrefix(line.slice(4).split("\t")[0]);
      if (p) touched.add(p);
    } else if (line.startsWith("rename from ")) {
      const p = stripGitDiffPrefix(line.slice("rename from ".length));
      if (p) touched.add(p);
    } else if (line.startsWith("rename to ")) {
      const p = stripGitDiffPrefix(line.slice("rename to ".length));
      if (p) touched.add(p);
    } else if (line.startsWith("copy from ")) {
      const p = stripGitDiffPrefix(line.slice("copy from ".length));
      if (p) touched.add(p);
    } else if (line.startsWith("copy to ")) {
      const p = stripGitDiffPrefix(line.slice("copy to ".length));
      if (p) touched.add(p);
    }
  }

  return [...touched];
}

function generateDestackedUnifiedPatch(repoRoot, feature, targetFiles, worktreeDir = null) {
  const originSha = feature.originUpstreamSha;
  if (!originSha || originSha === feature.baseSha) {
    return null;
  }
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-destack-"));
  try {
    const patchChunks = [];
    for (const filePath of targetFiles) {
      const originExists =
        runGit(repoRoot, ["cat-file", "-e", `${originSha}:${filePath}`]).status === 0;
      const baseExists =
        runGit(repoRoot, ["cat-file", "-e", `${feature.baseSha}:${filePath}`]).status === 0;
      const tipExists =
        runGit(repoRoot, ["cat-file", "-e", `${feature.pinnedSha}:${filePath}`]).status === 0;

      if (originExists && baseExists && tipExists) {
        const destacked = buildDestackedFileTexts(
          repoRoot,
          originSha,
          feature.baseSha,
          feature.pinnedSha,
          filePath,
        );
        if (destacked === null) {
          return null;
        }
        if (destacked.cleanBase === destacked.cleanTip) continue;
        const leftPath = NodePath.join(tmpDir, "left");
        const rightPath = NodePath.join(tmpDir, "right");
        NodeFS.writeFileSync(leftPath, destacked.cleanBase, "utf8");
        NodeFS.writeFileSync(rightPath, destacked.cleanTip, "utf8");
        const diffRes = runGit(repoRoot, [
          "diff",
          "--no-index",
          "--unified=3",
          "--",
          leftPath,
          rightPath,
        ]);
        if (diffRes.status !== 1 && diffRes.status !== 0) {
          return null;
        }
        if (diffRes.stdout.length > 0) {
          patchChunks.push(rewriteNoIndexDiffHeaders(diffRes.stdout, filePath));
        }
      } else if (!originExists && baseExists && tipExists && worktreeDir) {
        const wtFilePath = ensureWithinDir(worktreeDir, filePath, "destack worktree file");
        let handledFormatOnly = false;
        if (
          isJsTsSourcePath(filePath) &&
          NodeFS.existsSync(wtFilePath) &&
          NodeFS.lstatSync(wtFilePath).isFile()
        ) {
          const wtContent = NodeFS.readFileSync(wtFilePath, "utf8");
          const baseShow = runGit(repoRoot, ["show", `${feature.baseSha}:${filePath}`]);
          const tipShow = runGit(repoRoot, ["show", `${feature.pinnedSha}:${filePath}`]);
          if (
            baseShow.status === 0 &&
            tipShow.status === 0 &&
            wtContent !== baseShow.stdout &&
            isFormatOnlyEquivalent(filePath, wtContent, baseShow.stdout)
          ) {
            if (wtContent !== tipShow.stdout) {
              const leftPath = NodePath.join(tmpDir, "left");
              const rightPath = NodePath.join(tmpDir, "right");
              NodeFS.writeFileSync(leftPath, wtContent, "utf8");
              NodeFS.writeFileSync(rightPath, tipShow.stdout, "utf8");
              const diffRes = runGit(repoRoot, [
                "diff",
                "--no-index",
                "--unified=3",
                "--",
                leftPath,
                rightPath,
              ]);
              if (diffRes.status !== 1 && diffRes.status !== 0) {
                return null;
              }
              if (diffRes.stdout.length > 0) {
                patchChunks.push(rewriteNoIndexDiffHeaders(diffRes.stdout, filePath));
              }
            }
            handledFormatOnly = true;
          }
        }
        if (!handledFormatOnly) {
          const direct = runGit(repoRoot, [
            "diff",
            "--binary",
            feature.baseSha,
            feature.pinnedSha,
            "--",
            filePath,
          ]);
          if (direct.status !== 0) return null;
          if (direct.stdout.length > 0) {
            patchChunks.push(direct.stdout);
          }
        }
      } else {
        const direct = runGit(repoRoot, [
          "diff",
          "--binary",
          feature.baseSha,
          feature.pinnedSha,
          "--",
          filePath,
        ]);
        if (direct.status !== 0) return null;
        if (direct.stdout.length > 0) {
          patchChunks.push(direct.stdout);
        }
      }
    }
    return patchChunks.join("");
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function resolveVerifiedCompatPatch(feature, options = {}) {
  const compatDir = feature._compatDir || options.compatDir;
  if (!compatDir) {
    return {
      ok: false,
      reason: `機能 "${feature.id}" の compatDir が未解決です`,
    };
  }

  let absPatchPath;
  try {
    absPatchPath = ensureWithinDir(
      compatDir,
      feature.patchFile,
      `compat feature "${feature.id}" patchFile`,
    );
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  let stat;
  try {
    stat = NodeFS.lstatSync(absPatchPath);
  } catch {
    return {
      ok: false,
      reason: `互換パッチファイルが見つかりません: ${feature.patchFile}`,
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      reason: `互換パッチファイルは通常ファイルである必要があります（シンボリックリンク不可）: ${feature.patchFile}`,
    };
  }

  let realCompatDir;
  let realPatchPath;
  try {
    realCompatDir = NodeFS.realpathSync(compatDir);
    realPatchPath = NodeFS.realpathSync(absPatchPath);
  } catch (error) {
    return {
      ok: false,
      reason: `互換パッチパスの実体解決に失敗しました (${feature.patchFile}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const realCompatPrefix = realCompatDir.endsWith(NodePath.sep)
    ? realCompatDir
    : `${realCompatDir}${NodePath.sep}`;
  if (!realPatchPath.startsWith(realCompatPrefix)) {
    return {
      ok: false,
      reason: `互換パッチファイル "${feature.patchFile}" の実体パスが compatDir 外へ脱出しています（シンボリックリンク経由の親ディレクトリ不可）: ${realPatchPath}`,
    };
  }

  return {
    ok: true,
    compatDir,
    absPatchPath,
    realPatchPath,
  };
}

function inspectCompatPatchFeature(feature, options = {}) {
  const verified = resolveVerifiedCompatPatch(feature, options);
  if (!verified.ok) {
    return {
      ok: false,
      status: "failed",
      reason: verified.reason,
      commit: null,
      patchSha256: null,
      branchDrift: false,
    };
  }
  const absPatchPath = verified.absPatchPath;

  const patchBuf = NodeFS.readFileSync(verified.realPatchPath);
  const actualSha256 = sha256Buffer(patchBuf);
  const expectedSha256 = String(feature.patchSha256 || "").toLowerCase();
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      status: "failed",
      reason: `互換パッチ "${feature.patchFile}" の SHA-256 が一致しません（改ざんまたは更新漏れ）: expected ${expectedSha256}, got ${actualSha256}`,
      commit: null,
      compatDir: verified.compatDir,
      patchPath: absPatchPath,
      patchFile: feature.patchFile,
      patchSha256: actualSha256,
      branchDrift: false,
    };
  }

  const patchText = patchBuf.toString("utf8");
  let allChangedFiles;
  try {
    allChangedFiles = parsePatchTouchedPaths(patchText);
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
      commit: null,
      compatDir: verified.compatDir,
      patchPath: absPatchPath,
      patchFile: feature.patchFile,
      patchSha256: actualSha256,
      branchDrift: false,
    };
  }

  if (allChangedFiles.length === 0) {
    return {
      ok: false,
      status: "failed",
      reason: `互換パッチ "${feature.patchFile}" に対象差分ファイルが0件です`,
      commit: null,
      compatDir: verified.compatDir,
      patchPath: absPatchPath,
      patchFile: feature.patchFile,
      patchSha256: actualSha256,
      branchDrift: false,
    };
  }

  const excludePaths = feature.excludePaths ?? [];
  const targetFiles = [];
  const unauthorizedFiles = [];

  for (const file of allChangedFiles) {
    if (matchesAnyPattern(file, excludePaths)) {
      unauthorizedFiles.push(file);
    } else if (matchesAnyPattern(file, feature.allowedPaths)) {
      targetFiles.push(file);
    } else {
      unauthorizedFiles.push(file);
    }
  }

  if (unauthorizedFiles.length > 0) {
    return {
      ok: false,
      status: "failed",
      reason: `互換パッチに許可外ファイルが含まれています（境界ガード）: ${unauthorizedFiles.join(", ")}`,
      unauthorizedFiles,
      commit: null,
      compatDir: verified.compatDir,
      patchPath: absPatchPath,
      patchFile: feature.patchFile,
      patchSha256: actualSha256,
      branchDrift: false,
    };
  }

  return {
    ok: true,
    mode: "compat-patches",
    commit: null,
    compatDir: verified.compatDir,
    patchPath: absPatchPath,
    patchFile: feature.patchFile,
    patchSha256: actualSha256,
    patchContent: patchText,
    branchRef: null,
    branchSha: null,
    branchDrift: false,
    targetFiles,
    excludedFiles: [],
  };
}

export function inspectFeatureDiff(repoRoot, feature, options = {}) {
  if (feature.patchFile) {
    return inspectCompatPatchFeature(feature, options);
  }

  const effectivePin = resolveFeatureCommit(repoRoot, feature, options);
  if (!effectivePin.ok) {
    return effectivePin;
  }

  const baseExists = runGit(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${feature.baseSha}^{commit}`,
  ]);
  if (baseExists.status !== 0) {
    return {
      ok: false,
      status: "failed",
      reason: `ベースコミット ${feature.baseSha} がローカルリポジトリに見つかりません`,
      commit: effectivePin.commit,
      branchDrift: effectivePin.branchDrift,
    };
  }

  const isAncestor = runGit(repoRoot, [
    "merge-base",
    "--is-ancestor",
    feature.baseSha,
    effectivePin.commit,
  ]);
  if (isAncestor.status !== 0) {
    return {
      ok: false,
      status: "failed",
      reason: `baseSha (${feature.baseSha.slice(0, 10)}) が pinnedSha (${effectivePin.commit.slice(0, 10)}) の祖先ではありません（履歴改変または設定不整合）`,
      commit: effectivePin.commit,
      branchDrift: effectivePin.branchDrift,
    };
  }

  const changedRes = runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-only",
    feature.baseSha,
    effectivePin.commit,
  ]);
  if (changedRes.status !== 0) {
    return {
      ok: false,
      status: "failed",
      reason: `差分ファイル一覧の取得に失敗しました: ${(changedRes.stderr || changedRes.stdout).trim()}`,
      commit: effectivePin.commit,
      branchDrift: effectivePin.branchDrift,
    };
  }

  const allChangedFiles = changedRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const excludePaths = feature.excludePaths ?? [];
  const targetFiles = [];
  const excludedFiles = [];
  const unauthorizedFiles = [];

  for (const file of allChangedFiles) {
    if (matchesAnyPattern(file, excludePaths)) {
      excludedFiles.push(file);
    } else if (matchesAnyPattern(file, feature.allowedPaths)) {
      targetFiles.push(file);
    } else {
      unauthorizedFiles.push(file);
    }
  }

  if (unauthorizedFiles.length > 0) {
    return {
      ok: false,
      status: "failed",
      reason: `許可されていないファイルが機能差分に混入しています（履歴混入防止ガード）: ${unauthorizedFiles.join(", ")}`,
      unauthorizedFiles,
      commit: effectivePin.commit,
      branchDrift: effectivePin.branchDrift,
    };
  }

  if (targetFiles.length === 0) {
    return {
      ok: false,
      status: "failed",
      reason: `対象差分ファイルが0件です (${feature.baseSha.slice(0, 10)}..${effectivePin.commit.slice(0, 10)})`,
      commit: effectivePin.commit,
      branchDrift: effectivePin.branchDrift,
    };
  }

  return {
    ok: true,
    mode: "git-commits",
    commit: effectivePin.commit,
    branchRef: effectivePin.branchRef,
    branchSha: effectivePin.branchSha,
    branchDrift: effectivePin.branchDrift,
    targetFiles,
    excludedFiles,
  };
}

function resolveFeatureCommit(repoRoot, feature, options = {}) {
  const useBranchHead =
    options.useBranchHead === "all" ||
    (Array.isArray(options.useBranchHead) && options.useBranchHead.includes(feature.id));

  let branchRef = null;
  let branchSha = null;
  for (const candidate of [
    `refs/heads/${feature.branch}`,
    `refs/remotes/origin/${feature.branch}`,
  ]) {
    const res = runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${candidate}^{commit}`,
    ]);
    if (res.status === 0) {
      branchRef = candidate;
      branchSha = res.stdout.trim();
      break;
    }
  }

  const targetSha = useBranchHead && branchSha ? branchSha : feature.pinnedSha;
  const verify = runGit(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${targetSha}^{commit}`,
  ]);
  if (verify.status !== 0) {
    return {
      ok: false,
      status: "failed",
      reason: `機能 "${feature.id}" の固定SHA ${targetSha} がリポジトリに見つかりません（branch: ${feature.branch}）`,
      commit: targetSha,
      branchDrift: false,
    };
  }

  const commit = verify.stdout.trim();
  const branchDrift = branchSha !== null && branchSha !== commit;
  return {
    ok: true,
    commit,
    branchRef,
    branchSha,
    branchDrift,
  };
}

function parseConflictFilesFromStatus(worktreeDir) {
  const res = runGit(worktreeDir, ["-c", "core.quotePath=false", "status", "--porcelain"]);
  if (res.status !== 0) return [];
  const conflicts = [];
  for (const line of res.stdout.split("\n")) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    if (xy.includes("U") || xy === "AA" || xy === "DD") {
      conflicts.push(line.slice(3).trim());
    }
  }
  return conflicts;
}

function resetWorktreeToCommit(worktreeDir, commitSha) {
  requireGitOk(worktreeDir, ["reset", "--hard", commitSha], "Reset isolated worktree");
  // Preserve worktree-local node_modules installed inside this isolated worktree.
  requireGitOk(
    worktreeDir,
    ["clean", "-fd", "-e", "node_modules", "-e", "**/node_modules"],
    "Clean isolated worktree",
  );
}

export function applyFeatureToWorktree(repoRoot, worktreeDir, feature, inspected) {
  if (feature.patchFile) {
    if (!inspected.patchPath) {
      return {
        ok: false,
        status: "failed",
        reason: `互換パッチの解決済みパスが見つかりません: ${feature.patchFile}`,
        conflictFiles: [],
      };
    }
    const verified = resolveVerifiedCompatPatch(feature, {
      compatDir: feature._compatDir || inspected.compatDir,
    });
    if (!verified.ok) {
      return {
        ok: false,
        status: "failed",
        reason: verified.reason,
        conflictFiles: [],
      };
    }
    const diskBuf = NodeFS.readFileSync(verified.realPatchPath);
    const actualSha256 = sha256Buffer(diskBuf);
    const expectedSha256 = String(feature.patchSha256 || "").toLowerCase();
    if (actualSha256 !== expectedSha256) {
      return {
        ok: false,
        status: "failed",
        reason: `互換パッチ "${feature.patchFile}" の SHA-256 が適用直前に不一致となりました: expected ${expectedSha256}, got ${actualSha256}`,
        conflictFiles: [],
      };
    }

    const applyRes = runGit(worktreeDir, ["apply", "--3way", "--whitespace=nowarn", "-"], {
      input: diskBuf.toString("utf8"),
    });
    if (applyRes.status === 0) {
      return {
        ok: true,
        method: "compat-patch-3way",
        appliedFiles: inspected.targetFiles,
        patchSha256: actualSha256,
      };
    }
    const conflicts = parseConflictFilesFromStatus(worktreeDir);
    const errText = (applyRes.stderr || applyRes.stdout).trim();
    resetWorktreeToCommit(worktreeDir, "HEAD");
    return {
      ok: false,
      status: "failed",
      reason: `互換パッチ適用時に競合が発生しました (${feature.patchFile}): ${errText}`,
      conflictFiles: conflicts,
    };
  }

  const featureWithCommit = { ...feature, pinnedSha: inspected.commit };
  const patchRes = runGit(repoRoot, [
    "diff",
    "--binary",
    feature.baseSha,
    inspected.commit,
    "--",
    ...inspected.targetFiles,
  ]);
  if (patchRes.status !== 0) {
    return {
      ok: false,
      status: "failed",
      reason: `パッチ生成に失敗しました: ${(patchRes.stderr || patchRes.stdout).trim()}`,
      conflictFiles: [],
    };
  }

  const applyRes = runGit(worktreeDir, ["apply", "--3way", "--whitespace=nowarn", "-"], {
    input: patchRes.stdout,
  });
  if (applyRes.status === 0) {
    return {
      ok: true,
      method: "direct-3way",
      appliedFiles: inspected.targetFiles,
    };
  }

  const directConflicts = parseConflictFilesFromStatus(worktreeDir);
  const directError = (applyRes.stderr || applyRes.stdout).trim();

  if (feature.originUpstreamSha && feature.originUpstreamSha !== feature.baseSha) {
    // Full reset + clean removes untracked new files written before a partial conflict.
    resetWorktreeToCommit(worktreeDir, "HEAD");
    const destackedPatch = generateDestackedUnifiedPatch(
      repoRoot,
      featureWithCommit,
      inspected.targetFiles,
      worktreeDir,
    );
    if (destackedPatch !== null && destackedPatch.length > 0) {
      const destackedRes = runGit(worktreeDir, ["apply", "--3way", "--whitespace=nowarn", "-"], {
        input: destackedPatch,
      });
      if (destackedRes.status === 0) {
        return {
          ok: true,
          method: "destacked-3way",
          appliedFiles: inspected.targetFiles,
        };
      }
      const destackedConflicts = parseConflictFilesFromStatus(worktreeDir);
      resetWorktreeToCommit(worktreeDir, "HEAD");
      return {
        ok: false,
        status: "failed",
        reason: `パッチ適用時に競合が発生しました（分離適用でも解消不可）: ${(destackedRes.stderr || destackedRes.stdout || directError).trim()}`,
        conflictFiles: destackedConflicts.length > 0 ? destackedConflicts : directConflicts,
      };
    }
  }

  resetWorktreeToCommit(worktreeDir, "HEAD");
  return {
    ok: false,
    status: "failed",
    reason: `パッチ適用時に競合が発生しました: ${directError}`,
    conflictFiles: directConflicts,
  };
}

export function verifyContamination(worktreeDir, baseCommit, activeFeatures, allFeatures) {
  const allowedPatterns = activeFeatures.flatMap((f) => f.allowedPaths);
  const activeIds = new Set(activeFeatures.map((f) => f.id));
  const inactiveFeatures = allFeatures.filter((f) => !activeIds.has(f.id));

  const changedRes = runGit(worktreeDir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-only",
    baseCommit,
  ]);
  if (changedRes.error || changedRes.status !== 0) {
    return {
      ok: false,
      reason: `差分検証に失敗しました: ${(changedRes.error?.message || changedRes.stderr || changedRes.stdout).trim()}`,
      violations: [],
    };
  }

  const changedFiles = changedRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const violations = [];
  for (const file of changedFiles) {
    if (!matchesAnyPattern(file, allowedPatterns)) {
      violations.push(`許可外ファイル変更: ${file}`);
    }
  }

  const fullDiffRes = runGit(worktreeDir, ["diff", "--unified=0", baseCommit]);
  if (fullDiffRes.error || fullDiffRes.status !== 0) {
    return {
      ok: false,
      reason: `混入検査用 diff 取得に失敗しました: ${(fullDiffRes.error?.message || fullDiffRes.stderr || fullDiffRes.stdout).trim()}`,
      violations: [],
    };
  }

  const addedLines = fullDiffRes.stdout
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
    .join("\n");

  for (const inactive of inactiveFeatures) {
    for (const marker of inactive.exclusiveMarkers ?? []) {
      const markerNorm = normalizeRelPath(marker);
      if (
        changedFiles.some((file) => normalizeRelPath(file).includes(markerNorm)) ||
        addedLines.includes(marker)
      ) {
        violations.push(`未選択機能 "${inactive.id}" の混入を検出: ${marker}`);
      }
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      reason: `差分境界または履歴混入チェックに失敗しました: ${violations.join("; ")}`,
      violations,
    };
  }
  return { ok: true, changedFiles };
}

export function classifyCommandOutcome(result, kind = "test") {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.error) {
    if (result.error.code === "ENOENT" || result.error.code === "EACCES") {
      return {
        status: "unverifiable",
        reason: `検証コマンド "${result.command}" を実行できません (${result.error.code}): ${result.error.message}`,
      };
    }
    return {
      status: "unverifiable",
      reason: `検証環境エラー: ${result.error.message}`,
    };
  }

  if (result.status === 0) {
    if (
      kind === "test" &&
      /\b(?:no tests|0 passed|No test files found)\b/i.test(combined) &&
      !/\b[1-9]\d* passed\b/.test(combined)
    ) {
      return {
        status: "unverifiable",
        reason: "テストが1件も実行されませんでした（検証不能）",
      };
    }
    return { status: "passed", reason: null };
  }

  // Real TypeScript / relative import / assertion / syntax failures are always "failed", never "unverifiable".
  for (const breakPattern of CODE_BREAK_PATTERNS) {
    if (breakPattern.test(combined)) {
      return {
        status: "failed",
        reason: extractFirstErrorLine(combined) || `終了コード ${result.status}`,
      };
    }
  }

  for (const pattern of UNVERIFIABLE_PATTERNS) {
    if (pattern.test(combined)) {
      const snippet = extractFirstErrorLine(combined);
      return {
        status: "unverifiable",
        reason: `検証環境の前提不足により検証不能: ${snippet}`,
      };
    }
  }

  return {
    status: "failed",
    reason: extractFirstErrorLine(combined) || `終了コード ${result.status}`,
  };
}

function extractFirstErrorLine(text) {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/\x1B\[[0-9;]*m/g, "").trim())
    .filter(Boolean);
  const priority = lines.find((line) =>
    /(?:Error:|FAIL\s|AssertionError|TypeError|Executable doesn't exist|error TS\d+|error:|×)/i.test(
      line,
    ),
  );
  return (priority ?? lines.slice(-3).join(" | ") ?? "unknown error").slice(0, 320);
}

/**
 * Installs isolated workspace dependencies strictly inside `worktreeDir` using pnpm's local
 * content-addressable store (hardlinks, ~8s, zero mutation of the main repository's node_modules).
 */
function ensureWorktreeDependencies(_repoRoot, worktreeDir, baseCommit) {
  const installRes = runProcess(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"],
    { cwd: worktreeDir },
  );
  if (installRes.error || installRes.status !== 0) {
    return {
      ok: false,
      status: "unverifiable",
      reason: `分離ワークツリーでの依存インストールに失敗しました (${baseCommit.slice(0, 10)}): ${extractFirstErrorLine(`${installRes.stdout}\n${installRes.stderr}`)}`,
    };
  }
  return { ok: true, mode: "pnpm-isolated" };
}

function commitWorktreeCheckpoint(worktreeDir, message) {
  requireGitOk(worktreeDir, ["add", "-A"], "Stage checkpoint in worktree");
  const status = runGit(worktreeDir, ["status", "--porcelain"]).stdout.trim();
  if (!status) return;
  requireGitOk(
    worktreeDir,
    [
      "-c",
      "user.name=k3-sync",
      "-c",
      "user.email=k3-sync@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-m",
      message,
    ],
    "Commit isolated worktree checkpoint",
  );
}

function buildTestEnv() {
  const env = { ...process.env };
  if (!env.PLAYWRIGHT_BROWSERS_PATH) {
    const userCache = NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
    if (NodeFS.existsSync(userCache)) {
      env.PLAYWRIGHT_BROWSERS_PATH = userCache;
    }
  }
  return env;
}

function defaultRunFeatureTests(worktreeDir, feature, options = {}) {
  const results = [];
  const env = buildTestEnv();

  if (options.skipTests) {
    return {
      status: "unverifiable",
      reason: "--skip-tests が指定されたため動作テストを実行していません（検証不能）",
      runs: [],
    };
  }

  if (!Array.isArray(feature.tests) || feature.tests.length === 0) {
    return {
      status: "unverifiable",
      reason: `機能 "${feature.id}" に動作テストが定義されていないため検証不能です`,
      runs: [],
    };
  }

  for (const testSpec of feature.tests) {
    if (testSpec.requiresBrowser && options.skipBrowserTests) {
      results.push({
        name: testSpec.name,
        status: "unverifiable",
        reason: "--skip-browser-tests によりブラウザテストを未実行（検証不能）",
      });
      continue;
    }
    const cwd = testSpec.cwd
      ? ensureWithinDir(worktreeDir, testSpec.cwd, `test cwd (${testSpec.name})`)
      : worktreeDir;
    const res = runProcess(testSpec.command, testSpec.args, { cwd, env });
    const classified = classifyCommandOutcome(res, "test");
    results.push({
      name: testSpec.name,
      command: `${testSpec.command} ${testSpec.args.join(" ")}`,
      status: classified.status,
      reason: classified.reason,
      exitCode: res.status,
    });
  }

  const failed = results.find((r) => r.status === "failed");
  if (failed) {
    return {
      status: "failed",
      reason: `機能テスト失敗 (${failed.name}): ${failed.reason}`,
      runs: results,
    };
  }
  const unverifiable = results.find((r) => r.status === "unverifiable");
  if (unverifiable) {
    return {
      status: "unverifiable",
      reason: `機能テスト検証不能 (${unverifiable.name}): ${unverifiable.reason}`,
      runs: results,
    };
  }
  return { status: "passed", reason: null, runs: results };
}

function defaultRunCombinedVerification(worktreeDir, survivingFeatures, options = {}) {
  const env = buildTestEnv();
  const checks = [];

  if (options.skipTests) {
    checks.push({
      name: "combined-tests",
      status: "unverifiable",
      reason: "--skip-tests により組合せテスト未実行（検証不能）",
    });
  } else {
    const vitestFiles = [];
    let skippedBrowser = false;
    for (const feature of survivingFeatures) {
      for (const spec of feature.tests) {
        if (spec.requiresBrowser && options.skipBrowserTests) {
          skippedBrowser = true;
          continue;
        }
        if (
          spec.cwd === "apps/web" &&
          spec.command === "pnpm" &&
          spec.args[0] === "exec" &&
          spec.args[1] === "vp" &&
          spec.args[2] === "test" &&
          spec.args[3] === "run" &&
          !spec.args.slice(4).some((arg) => arg.startsWith("-"))
        ) {
          vitestFiles.push(...spec.args.slice(4));
        } else {
          const cwd = spec.cwd
            ? ensureWithinDir(worktreeDir, spec.cwd, `combined test cwd (${spec.name})`)
            : worktreeDir;
          const res = runProcess(spec.command, spec.args, { cwd, env });
          const classified = classifyCommandOutcome(res, "test");
          checks.push({
            name: `combined-test:${spec.name}`,
            status: classified.status,
            reason: classified.reason,
            exitCode: res.status,
          });
        }
      }
    }
    if (vitestFiles.length > 0) {
      const uniqueFiles = [...new Set(vitestFiles)];
      const res = runProcess("pnpm", ["exec", "vp", "test", "run", ...uniqueFiles], {
        cwd: NodePath.join(worktreeDir, "apps", "web"),
        env,
      });
      const classified = classifyCommandOutcome(res, "test");
      checks.push({
        name: "combined-vitest",
        status: classified.status,
        reason: classified.reason,
        exitCode: res.status,
        files: uniqueFiles,
      });
    }
    if (skippedBrowser) {
      checks.push({
        name: "combined-browser-tests",
        status: "unverifiable",
        reason: "--skip-browser-tests により組合せブラウザテスト未実行（検証不能）",
      });
    }
  }

  const typecheckTargets = ["apps/web"];
  const touchedFiles = Array.isArray(options._touchedFiles) ? options._touchedFiles : null;
  const touchesClientRuntime = touchedFiles
    ? touchedFiles.some((p) => normalizeRelPath(p).startsWith("packages/client-runtime/"))
    : survivingFeatures.some((feature) =>
        (feature.allowedPaths ?? []).some((p) =>
          normalizeRelPath(p).startsWith("packages/client-runtime/"),
        ),
      );
  if (touchesClientRuntime) {
    typecheckTargets.push("packages/client-runtime");
  }

  const typecheckRes = runProcess(
    "pnpm",
    [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      ...typecheckTargets,
    ],
    { cwd: worktreeDir, env },
  );
  const typecheckClassified = classifyCommandOutcome(typecheckRes, "typecheck");
  checks.push({
    name: "web-typecheck",
    status: typecheckClassified.status,
    reason: typecheckClassified.reason,
    exitCode: typecheckRes.status,
    targets: typecheckTargets,
  });

  if (typecheckClassified.status === "passed") {
    const buildRes = runProcess("pnpm", ["exec", "vp", "build"], {
      cwd: NodePath.join(worktreeDir, "apps", "web"),
      env,
    });
    const buildClassified = classifyCommandOutcome(buildRes, "build");
    const distDir = NodePath.join(worktreeDir, "apps", "web", "dist");
    const distValid =
      buildClassified.status === "passed" &&
      NodeFS.existsSync(distDir) &&
      NodeFS.readdirSync(distDir).length > 0;
    checks.push({
      name: "web-build",
      status: distValid
        ? "passed"
        : buildClassified.status === "unverifiable"
          ? "unverifiable"
          : "failed",
      reason: distValid ? null : (buildClassified.reason ?? "apps/web/dist が生成されませんでした"),
      exitCode: buildRes.status,
    });
  } else {
    checks.push({
      name: "web-build",
      status: typecheckClassified.status,
      reason: "型チェック未通過のためビルドをスキップしました",
    });
  }

  const failed = checks.find((c) => c.status === "failed");
  if (failed) {
    return { status: "failed", reason: `${failed.name}: ${failed.reason}`, checks };
  }
  const unverifiable = checks.find((c) => c.status === "unverifiable");
  if (unverifiable) {
    return {
      status: "unverifiable",
      reason: `${unverifiable.name}: ${unverifiable.reason}`,
      checks,
    };
  }
  return { status: "passed", reason: null, checks };
}

function resolveDefaultOutDir(repoRoot) {
  const commonDirRes = runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (commonDirRes.status === 0) {
    const raw = commonDirRes.stdout.trim();
    const absCommon = NodePath.isAbsolute(raw) ? raw : NodePath.resolve(repoRoot, raw);
    return NodePath.join(absCommon, "k3-sync", "latest");
  }
  return NodePath.join(NodeOS.tmpdir(), "k3-sync", "latest");
}

function copyDirectoryRecursive(srcDir, destDir) {
  NodeFS.mkdirSync(destDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = NodePath.join(srcDir, entry.name);
    const destPath = NodePath.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside artifact dist directory: ${srcPath}`);
    }
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      NodeFS.copyFileSync(srcPath, destPath);
    }
  }
}

function collectFilesRecursive(rootDir, currentDir = rootDir, out = []) {
  for (const entry of NodeFS.readdirSync(currentDir, { withFileTypes: true })) {
    const absPath = NodePath.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside dist artifact: ${absPath}`);
    }
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, absPath, out);
    } else if (entry.isFile()) {
      const relPosix = NodePath.relative(rootDir, absPath).split(NodePath.sep).join("/");
      out.push({ relPosix, absPath });
    }
  }
  out.sort((a, b) => compareCodepoints(a.relPosix, b.relPosix));
  return out;
}

export const K3_SYNC_ARTIFACT_KIND = "k3-sync-artifact";

function isGenuineK3SyncReportFile(reportPath) {
  let stat;
  try {
    stat = NodeFS.lstatSync(reportPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(reportPath, "utf8"));
    return (
      isPlainObject(parsed) &&
      parsed.artifactKind === K3_SYNC_ARTIFACT_KIND &&
      parsed.schemaVersion === 1 &&
      isPlainObject(parsed.upstreamBase) &&
      typeof parsed.upstreamBase.commit === "string" &&
      SHA40_PATTERN.test(parsed.upstreamBase.commit) &&
      Array.isArray(parsed.includedFeatures)
    );
  } catch {
    return false;
  }
}

export function assertSafeOutDir(outDir, repoRoot) {
  const resolvedOut = NodePath.resolve(outDir);
  const resolvedRepo = NodePath.resolve(repoRoot);
  const resolvedHome = NodePath.resolve(NodeOS.homedir());
  const parsedRoot = NodePath.parse(resolvedOut).root;

  if (resolvedOut === parsedRoot || resolvedOut === resolvedHome) {
    throw new Error(`Refusing unsafe --out-dir "${resolvedOut}" (system root or home directory)`);
  }
  if (resolvedOut === resolvedRepo || resolvedRepo.startsWith(`${resolvedOut}${NodePath.sep}`)) {
    throw new Error(
      `Refusing unsafe --out-dir "${resolvedOut}" (matches or contains repository root "${resolvedRepo}")`,
    );
  }

  let stat = null;
  try {
    stat = NodeFS.lstatSync(resolvedOut);
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
  }

  if (stat === null) {
    return resolvedOut;
  }

  // Reject symlinks (including dangling symlinks), regular files, FIFOs, sockets, etc.
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `Refusing unsafe --out-dir "${resolvedOut}": existing path must be a real directory (not a file or symlink)`,
    );
  }

  const entries = NodeFS.readdirSync(resolvedOut);
  if (entries.length === 0) {
    return resolvedOut;
  }

  // Non-empty directory MUST match an exact k3 sync artifact layout with zero extraneous entries:
  // sync-report.json (genuine k3-sync-artifact regular file) + dist/ (real directory) + combined.patch (regular file),
  // plus optional MANIFEST.sha256 and proof.json (regular files).
  const allowedNames = new Set([
    "dist",
    "sync-report.json",
    "combined.patch",
    "MANIFEST.sha256",
    "proof.json",
  ]);
  const unexpected = entries.filter((name) => !allowedNames.has(name));
  if (unexpected.length > 0) {
    throw new Error(
      `Refusing to overwrite --out-dir "${resolvedOut}": contains unrelated entries (${unexpected.join(", ")})`,
    );
  }
  if (
    !entries.includes("sync-report.json") ||
    !entries.includes("dist") ||
    !entries.includes("combined.patch")
  ) {
    throw new Error(
      `Refusing to overwrite --out-dir "${resolvedOut}": directory does not contain complete k3-sync artifact (sync-report.json, dist, combined.patch)`,
    );
  }

  const reportPath = NodePath.join(resolvedOut, "sync-report.json");
  const distPath = NodePath.join(resolvedOut, "dist");
  const patchPath = NodePath.join(resolvedOut, "combined.patch");

  if (!isGenuineK3SyncReportFile(reportPath)) {
    throw new Error(
      `Refusing to overwrite --out-dir "${resolvedOut}": sync-report.json is not a verified k3-sync artifact manifest`,
    );
  }
  const distStat = NodeFS.lstatSync(distPath);
  if (distStat.isSymbolicLink() || !distStat.isDirectory()) {
    throw new Error(
      `Refusing to overwrite --out-dir "${resolvedOut}": dist must be a real directory (not a symlink or file)`,
    );
  }
  const patchStat = NodeFS.lstatSync(patchPath);
  if (patchStat.isSymbolicLink() || !patchStat.isFile()) {
    throw new Error(
      `Refusing to overwrite --out-dir "${resolvedOut}": combined.patch must be a regular file (not a symlink or directory)`,
    );
  }
  for (const optionalFile of ["MANIFEST.sha256", "proof.json"]) {
    if (entries.includes(optionalFile)) {
      const optStat = NodeFS.lstatSync(NodePath.join(resolvedOut, optionalFile));
      if (optStat.isSymbolicLink() || !optStat.isFile()) {
        throw new Error(
          `Refusing to overwrite --out-dir "${resolvedOut}": ${optionalFile} must be a regular file (not a symlink or directory)`,
        );
      }
    }
  }

  return resolvedOut;
}

export function publishArtifactAtomically(
  outDir,
  repoRoot,
  distSrcDir,
  report,
  combinedPatch,
  hooks = {},
) {
  const renameFn = hooks.renameSync ?? NodeFS.renameSync;
  const resolvedOut = assertSafeOutDir(outDir, repoRoot);
  const parentDir = NodePath.dirname(resolvedOut);
  NodeFS.mkdirSync(parentDir, { recursive: true });
  const stageDir = NodePath.join(
    parentDir,
    `${NodePath.basename(resolvedOut)}.k3-stage-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  const prevBackupDir = NodePath.join(
    parentDir,
    `${NodePath.basename(resolvedOut)}.k3-prev-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );

  try {
    NodeFS.mkdirSync(stageDir, { recursive: true });
    const stageDistDir = NodePath.join(stageDir, "dist");
    copyDirectoryRecursive(distSrcDir, stageDistDir);

    const reportText = `${JSON.stringify(report, null, 2)}\n`;
    const reportBuf = Buffer.from(reportText, "utf8");
    const patchBuf = Buffer.from(combinedPatch, "utf8");
    NodeFS.writeFileSync(NodePath.join(stageDir, "sync-report.json"), reportBuf);
    NodeFS.writeFileSync(NodePath.join(stageDir, "combined.patch"), patchBuf);

    const syncReportSha256 = sha256Buffer(reportBuf);
    const combinedPatchSha256 = sha256Buffer(patchBuf);

    const distFiles = collectFilesRecursive(stageDistDir);
    const manifestEntries = distFiles.map((file) => ({
      relPath: `dist/${file.relPosix}`,
      sha256: sha256FileSync(file.absPath),
    }));
    manifestEntries.push(
      { relPath: "combined.patch", sha256: combinedPatchSha256 },
      { relPath: "sync-report.json", sha256: syncReportSha256 },
    );
    manifestEntries.sort((a, b) => compareCodepoints(a.relPath, b.relPath));

    const manifestText = `${manifestEntries.map((e) => `${e.sha256}  ${e.relPath}`).join("\n")}\n`;
    const manifestBuf = Buffer.from(manifestText, "utf8");
    NodeFS.writeFileSync(NodePath.join(stageDir, "MANIFEST.sha256"), manifestBuf);
    const manifestSha256 = sha256Buffer(manifestBuf);

    const proofMeta = isPlainObject(hooks.proofMetadata) ? hooks.proofMetadata : {};
    const includedFeatureIds = Array.isArray(report.includedFeatures)
      ? report.includedFeatures
          .map((entry) =>
            typeof entry === "string" ? entry : isPlainObject(entry) ? entry.id : null,
          )
          .filter((id) => typeof id === "string" && id.length > 0)
      : [];
    const requiredFeatureIds = Array.isArray(proofMeta.requiredFeatureIds)
      ? [...proofMeta.requiredFeatureIds]
      : [...includedFeatureIds];
    const proof = {
      schemaVersion: 1,
      generatedAt: report.generatedAt ?? new Date().toISOString(),
      target:
        proofMeta.target ??
        report.target ??
        report.upstreamBase?.requestedRef ??
        report.upstreamBase?.commit ??
        null,
      upstreamCommit: report.upstreamBase?.commit ?? null,
      toolCommit:
        proofMeta.toolCommit !== undefined ? proofMeta.toolCommit : tryGetRepoHead(repoRoot),
      manifestSha256,
      distFileCount: distFiles.length,
      requiredFeatureIds,
      includedFeatureIds,
      syncMode: proofMeta.syncMode ?? report.syncMode ?? "git-commits",
      syncReportSha256,
      combinedPatchSha256,
    };
    NodeFS.writeFileSync(
      NodePath.join(stageDir, "proof.json"),
      `${JSON.stringify(proof, null, 2)}\n`,
      "utf8",
    );

    // Re-verify immediately before swapping in case resolvedOut changed during build.
    assertSafeOutDir(resolvedOut, repoRoot);

    let hadExisting = false;
    try {
      NodeFS.lstatSync(resolvedOut);
      hadExisting = true;
    } catch (error) {
      if (error && error.code !== "ENOENT") throw error;
    }

    if (hadExisting) {
      renameFn(resolvedOut, prevBackupDir);
    }
    try {
      renameFn(stageDir, resolvedOut);
    } catch (swapError) {
      if (hadExisting) {
        try {
          renameFn(prevBackupDir, resolvedOut);
        } catch (restoreError) {
          throw new Error(
            `Failed to publish artifact to "${resolvedOut}" (${swapError instanceof Error ? swapError.message : String(swapError)}) ` +
              `and failed to restore previous artifact (${restoreError instanceof Error ? restoreError.message : String(restoreError)}). ` +
              `Previous artifact backup is preserved at: ${prevBackupDir}`,
            { cause: restoreError },
          );
        }
      }
      throw swapError;
    }
    if (hadExisting) {
      NodeFS.rmSync(prevBackupDir, { recursive: true, force: true });
    }
  } catch (error) {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }

  return {
    artifactDir: resolvedOut,
    distDir: NodePath.join(resolvedOut, "dist"),
    reportPath: NodePath.join(resolvedOut, "sync-report.json"),
    patchPath: NodePath.join(resolvedOut, "combined.patch"),
    manifestPath: NodePath.join(resolvedOut, "MANIFEST.sha256"),
    proofPath: NodePath.join(resolvedOut, "proof.json"),
  };
}

function removeWorktreeSafely(repoRoot, worktreeDir, tempParentDir) {
  const rmRes = runGit(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
  if (rmRes.status !== 0) {
    NodeFS.rmSync(worktreeDir, { recursive: true, force: true });
    runGit(repoRoot, ["worktree", "prune"]);
  }
  if (tempParentDir) {
    NodeFS.rmSync(tempParentDir, { recursive: true, force: true });
  }
}

function resolveTargetCompatManifestPath(repoRoot, targetsConfig, compatManifestRel) {
  const repoCandidate = ensureWithinDir(repoRoot, compatManifestRel, "target compatManifest");
  if (NodeFS.existsSync(repoCandidate)) {
    return repoCandidate;
  }
  const targetsDirBase = NodePath.resolve(NodePath.dirname(targetsConfig.targetsPath), "..", "..");
  const fallbackCandidate = ensureWithinDir(
    targetsDirBase,
    compatManifestRel,
    "target compatManifest",
  );
  if (NodeFS.existsSync(fallbackCandidate)) {
    return fallbackCandidate;
  }
  return repoCandidate;
}

function resolveActiveManifestForSync(repoRoot, options = {}) {
  const hasExplicitCustomManifest =
    options.manifestPathExplicit === true ||
    (options.manifestPath !== undefined &&
      NodePath.resolve(options.manifestPath) !== NodePath.resolve(DEFAULT_MANIFEST_PATH));

  const initialManifest = loadFeatureManifest(options.manifestPath || DEFAULT_MANIFEST_PATH);
  const upstreamBase = resolveUpstreamBase(repoRoot, initialManifest, options);

  const targetsConfig = loadTargetsConfig(options.targetsPath || DEFAULT_TARGETS_PATH, {
    required: Boolean(options.targetsPathExplicit || options.targetsPath),
  });
  const matchedTarget = findTargetByCommit(targetsConfig, upstreamBase.commit);

  let activeManifest = initialManifest;
  if (
    !hasExplicitCustomManifest &&
    matchedTarget &&
    matchedTarget.entry.syncMode === "compat-patches"
  ) {
    const compatPath = resolveTargetCompatManifestPath(
      repoRoot,
      targetsConfig,
      matchedTarget.entry.compatManifest,
    );
    activeManifest = loadCompatManifest(compatPath, upstreamBase.commit);
  }

  return {
    manifest: activeManifest,
    upstreamBase,
    targetsConfig,
    matchedTarget,
    syncMode: activeManifest.mode || "git-commits",
    targetKey: matchedTarget?.key ?? activeManifest.target ?? upstreamBase.requestedRef,
  };
}

function formatFeatureDescriptor(feature, inspectedOrResult = null) {
  if (feature.patchFile || inspectedOrResult?.patchFile) {
    const patchFile = inspectedOrResult?.patchFile ?? feature.patchFile;
    const sha = inspectedOrResult?.patchSha256 ?? feature.patchSha256 ?? "";
    return `${patchFile} @ ${sha.slice(0, 10)}`;
  }
  const sha = inspectedOrResult?.pinnedSha ?? inspectedOrResult?.commit ?? feature.pinnedSha ?? "";
  return `${feature.branch} @ ${sha.slice(0, 10)}`;
}

export function runK3Sync(options = {}) {
  const repoRoot = NodePath.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const { manifest, upstreamBase, matchedTarget, syncMode, targetKey } =
    resolveActiveManifestForSync(repoRoot, options);
  const { selected, disabled, orderedAll } = selectRequestedFeatures(manifest, options);
  const outDir = assertSafeOutDir(options.outDir || resolveDefaultOutDir(repoRoot), repoRoot);
  const strict = options.strict ?? true;
  const dryRun = Boolean(options.dryRun);

  const runFeatureTestsFn = options._runFeatureTests ?? defaultRunFeatureTests;
  const runCombinedVerificationFn =
    options._runCombinedVerification ?? defaultRunCombinedVerification;
  const ensureDepsFn = options._ensureWorktreeDependencies ?? ensureWorktreeDependencies;

  if (selected.length === 0) {
    throw new Error(
      "選択された機能が0件です。--features または --enable で1つ以上指定してください。",
    );
  }

  if (dryRun) {
    const selectedIdSet = new Set(selected.map((f) => f.id));
    const preview = selected.map((feature) => {
      const inspected = inspectFeatureDiff(repoRoot, feature, options);
      const missingDependencies = (feature.dependsOn ?? []).filter(
        (depId) => !selectedIdSet.has(depId),
      );
      const valid = inspected.ok && missingDependencies.length === 0;
      const reason = !inspected.ok
        ? inspected.reason
        : missingDependencies.length > 0
          ? `依存機能が選択されていません: ${missingDependencies.join(", ")}`
          : null;
      return {
        id: feature.id,
        name: feature.name,
        branch: feature.branch ?? null,
        pinnedSha: inspected.commit ?? feature.pinnedSha ?? null,
        baseSha: feature.baseSha ?? null,
        patchFile: feature.patchFile ?? null,
        patchSha256: inspected.patchSha256 ?? feature.patchSha256 ?? null,
        dependsOn: feature.dependsOn ?? [],
        missingDependencies,
        valid,
        reason,
        targetFiles: inspected.ok ? inspected.targetFiles : [],
        excludedFiles: inspected.ok ? inspected.excludedFiles : [],
        branchDrift: inspected.branchDrift ?? false,
        fixHint: feature.fixHint ?? null,
      };
    });
    const allValid = preview.every((entry) => entry.valid);
    return {
      dryRun: true,
      overallStatus: allValid ? "dry_run_ok" : "failed",
      reflected: false,
      strict,
      syncMode,
      target: targetKey,
      manifestPath: manifest.manifestPath,
      upstreamBase,
      outDir,
      selectedFeatures: preview,
      disabledFeatures: disabled.map((f) => f.id),
      exitCode: allValid ? 0 : 1,
    };
  }

  // Create a dedicated parent directory via mkdtempSync (no delete-then-recreate TOCTOU)
  // and mount the detached worktree at `<parent>/wt`.
  let tempParentDir = null;
  let worktreeDir;
  if (options.workDir) {
    const baseDir = NodePath.resolve(options.workDir);
    NodeFS.mkdirSync(baseDir, { recursive: true });
    worktreeDir = NodePath.join(
      baseDir,
      `wt-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    );
  } else {
    tempParentDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-sync-wt-"));
    worktreeDir = NodePath.join(tempParentDir, "wt");
  }

  let cleanedUp = false;
  const cleanupOnce = () => {
    if (cleanedUp || options.keepWorkdir) return;
    cleanedUp = true;
    removeWorktreeSafely(repoRoot, worktreeDir, tempParentDir);
  };
  const onSignal = (signal) => {
    cleanupOnce();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    requireGitOk(
      repoRoot,
      ["worktree", "add", "--detach", worktreeDir, upstreamBase.commit],
      "Create isolated temporary worktree",
    );

    const depSetup = ensureDepsFn(repoRoot, worktreeDir, upstreamBase.commit);
    if (!depSetup.ok) {
      return {
        dryRun: false,
        overallStatus: "unverifiable",
        reflected: false,
        strict,
        syncMode,
        target: targetKey,
        reason: depSetup.reason,
        upstreamBase,
        outDir,
        featureResults: selected.map((f) => ({
          id: f.id,
          name: f.name,
          branch: f.branch ?? null,
          pinnedSha: f.pinnedSha ?? null,
          patchFile: f.patchFile ?? null,
          patchSha256: f.patchSha256 ?? null,
          status: "unverifiable",
          reason: depSetup.reason,
          fixHint: f.fixHint ?? null,
        })),
        disabledFeatures: disabled.map((f) => f.id),
        combinedVerification: null,
        artifact: null,
        exitCode: 2,
      };
    }

    const featureResultsById = new Map();
    const inspectedById = new Map();

    // Phase 1: Per-feature isolated apply + contamination guard + individual functional tests.
    for (const feature of selected) {
      const missingOrBadDep = (feature.dependsOn ?? []).find((depId) => {
        const depRes = featureResultsById.get(depId);
        return !depRes || depRes.status !== "passed";
      });

      if (missingOrBadDep) {
        const depRes = featureResultsById.get(missingOrBadDep);
        const depStatus = depRes ? depRes.status : "disabled";
        featureResultsById.set(feature.id, {
          id: feature.id,
          name: feature.name,
          branch: feature.branch ?? null,
          pinnedSha: feature.pinnedSha ?? null,
          patchFile: feature.patchFile ?? null,
          patchSha256: feature.patchSha256 ?? null,
          status: depStatus === "unverifiable" ? "unverifiable" : "dependency_held",
          reason: `依存機能 "${missingOrBadDep}" が利用不可 (${depStatus}) のため保留しました`,
          fixHint: feature.fixHint ?? null,
          conflictFiles: [],
          tests: [],
        });
        continue;
      }

      const inspected = inspectFeatureDiff(repoRoot, feature, options);
      if (!inspected.ok) {
        featureResultsById.set(feature.id, {
          id: feature.id,
          name: feature.name,
          branch: feature.branch ?? null,
          pinnedSha: inspected.commit ?? feature.pinnedSha ?? null,
          patchFile: feature.patchFile ?? null,
          patchSha256: inspected.patchSha256 ?? feature.patchSha256 ?? null,
          status: inspected.status,
          reason: inspected.reason,
          fixHint: feature.fixHint ?? null,
          conflictFiles: inspected.unauthorizedFiles ?? [],
          tests: [],
        });
        continue;
      }
      inspectedById.set(feature.id, inspected);

      resetWorktreeToCommit(worktreeDir, upstreamBase.commit);

      const transitiveDeps = collectTransitiveDeps(feature, orderedAll);
      let depApplyError = null;
      for (const dep of transitiveDeps) {
        const depInspected = inspectedById.get(dep.id);
        const depApply = applyFeatureToWorktree(repoRoot, worktreeDir, dep, depInspected);
        if (!depApply.ok) {
          depApplyError = `依存機能 "${dep.id}" の適用に失敗しました: ${depApply.reason}`;
          break;
        }
        commitWorktreeCheckpoint(worktreeDir, `k3-sync dep checkpoint: ${dep.id}`);
      }

      if (depApplyError) {
        featureResultsById.set(feature.id, {
          id: feature.id,
          name: feature.name,
          branch: feature.branch ?? null,
          pinnedSha: inspected.commit ?? null,
          patchFile: feature.patchFile ?? null,
          patchSha256: inspected.patchSha256 ?? feature.patchSha256 ?? null,
          status: "dependency_held",
          reason: depApplyError,
          fixHint: feature.fixHint ?? null,
          conflictFiles: [],
          tests: [],
        });
        continue;
      }

      const applied = applyFeatureToWorktree(repoRoot, worktreeDir, feature, inspected);
      if (!applied.ok) {
        featureResultsById.set(feature.id, {
          id: feature.id,
          name: feature.name,
          branch: feature.branch ?? null,
          pinnedSha: inspected.commit ?? null,
          patchFile: feature.patchFile ?? null,
          patchSha256: inspected.patchSha256 ?? feature.patchSha256 ?? null,
          status: "failed",
          reason: applied.reason,
          fixHint: feature.fixHint ?? null,
          conflictFiles: applied.conflictFiles ?? [],
          tests: [],
        });
        continue;
      }

      commitWorktreeCheckpoint(worktreeDir, `k3-sync feature checkpoint: ${feature.id}`);

      const contamination = verifyContamination(
        worktreeDir,
        upstreamBase.commit,
        [...transitiveDeps, feature],
        orderedAll,
      );
      if (!contamination.ok) {
        featureResultsById.set(feature.id, {
          id: feature.id,
          name: feature.name,
          branch: feature.branch ?? null,
          pinnedSha: inspected.commit ?? null,
          patchFile: feature.patchFile ?? null,
          patchSha256: inspected.patchSha256 ?? feature.patchSha256 ?? null,
          status: "failed",
          reason: contamination.reason,
          fixHint: feature.fixHint ?? null,
          conflictFiles: contamination.violations,
          tests: [],
        });
        continue;
      }

      const testOutcome = runFeatureTestsFn(worktreeDir, feature, options);
      featureResultsById.set(feature.id, {
        id: feature.id,
        name: feature.name,
        branch: feature.branch ?? null,
        pinnedSha: inspected.commit ?? null,
        patchFile: feature.patchFile ?? null,
        patchSha256: applied.patchSha256 ?? inspected.patchSha256 ?? feature.patchSha256 ?? null,
        applyMethod: applied.method,
        branchDrift: inspected.branchDrift,
        status: testOutcome.status,
        reason: testOutcome.reason,
        fixHint: testOutcome.status === "passed" ? null : (feature.fixHint ?? null),
        conflictFiles: [],
        tests: testOutcome.runs,
      });
    }

    // Phase 2: Compose surviving features, quarantine combination conflicts,
    // then run combined tests + typecheck + production build.
    resetWorktreeToCommit(worktreeDir, upstreamBase.commit);
    const composedFeatures = [];
    const composedIds = new Set();

    for (const feature of selected) {
      const phase1 = featureResultsById.get(feature.id);
      if (!phase1 || phase1.status !== "passed") continue;

      const missingComposedDep = (feature.dependsOn ?? []).find((depId) => !composedIds.has(depId));
      if (missingComposedDep) {
        featureResultsById.set(feature.id, {
          ...phase1,
          status: "dependency_held",
          reason: `組合せ適用時に依存機能 "${missingComposedDep}" が保留されたため除外しました`,
          fixHint: feature.fixHint ?? null,
        });
        continue;
      }

      const preFeatureSha = requireGitOk(
        worktreeDir,
        ["rev-parse", "HEAD"],
        "Read checkpoint SHA before feature composition",
      ).trim();

      const inspected = inspectedById.get(feature.id);
      const applied = applyFeatureToWorktree(repoRoot, worktreeDir, feature, inspected);
      if (!applied.ok) {
        resetWorktreeToCommit(worktreeDir, preFeatureSha);
        featureResultsById.set(feature.id, {
          ...phase1,
          status: "failed",
          reason: `他機能との組合せ適用で競合しました: ${applied.reason}`,
          fixHint: feature.fixHint ?? null,
          conflictFiles: applied.conflictFiles ?? [],
        });
        continue;
      }

      commitWorktreeCheckpoint(worktreeDir, `k3-sync combined checkpoint: ${feature.id}`);
      const contamination = verifyContamination(
        worktreeDir,
        upstreamBase.commit,
        [...composedFeatures, feature],
        orderedAll,
      );
      if (!contamination.ok) {
        resetWorktreeToCommit(worktreeDir, preFeatureSha);
        featureResultsById.set(feature.id, {
          ...phase1,
          status: "failed",
          reason: `組合せ適用後の混入検査に失敗しました: ${contamination.reason}`,
          fixHint: feature.fixHint ?? null,
          conflictFiles: contamination.violations,
        });
        continue;
      }

      composedFeatures.push(feature);
      composedIds.add(feature.id);
    }

    const featureResults = selected.map((f) => featureResultsById.get(f.id));
    const heldFeatures = featureResults.filter(
      (r) => r.status === "failed" || r.status === "dependency_held",
    );
    const unverifiableFeatures = featureResults.filter((r) => r.status === "unverifiable");

    if (composedFeatures.length === 0) {
      const allUnverifiable = unverifiableFeatures.length > 0 && heldFeatures.length === 0;
      return {
        dryRun: false,
        overallStatus: allUnverifiable ? "unverifiable" : "failed",
        reflected: false,
        strict,
        syncMode,
        target: targetKey,
        reason: allUnverifiable
          ? "検証不能のため反映を中止しました（テスト環境を整えて再実行してください）"
          : "有効な機能が0件のため反映を中止しました",
        upstreamBase,
        outDir,
        featureResults,
        disabledFeatures: disabled.map((f) => f.id),
        combinedVerification: null,
        artifact: null,
        exitCode: allUnverifiable ? 2 : 1,
      };
    }

    if (unverifiableFeatures.length > 0) {
      return {
        dryRun: false,
        overallStatus: "unverifiable",
        reflected: false,
        strict,
        syncMode,
        target: targetKey,
        reason: `検証不能な機能があるため反映を中止しました: ${unverifiableFeatures.map((f) => f.id).join(", ")}`,
        upstreamBase,
        outDir,
        featureResults,
        disabledFeatures: disabled.map((f) => f.id),
        combinedVerification: null,
        artifact: null,
        exitCode: 2,
      };
    }

    if (strict && heldFeatures.length > 0) {
      return {
        dryRun: false,
        overallStatus: "failed",
        reflected: false,
        strict,
        syncMode,
        target: targetKey,
        reason: `--strict モード（既定）で保留機能が発生したため反映を中止しました: ${heldFeatures.map((f) => f.id).join(", ")}`,
        upstreamBase,
        outDir,
        featureResults,
        disabledFeatures: disabled.map((f) => f.id),
        combinedVerification: null,
        artifact: null,
        exitCode: 1,
      };
    }

    const touchedFilesRes = runGit(worktreeDir, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      upstreamBase.commit,
    ]);
    const touchedFiles =
      touchedFilesRes.status === 0
        ? touchedFilesRes.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : null;

    const combinedVerification = runCombinedVerificationFn(worktreeDir, composedFeatures, {
      ...options,
      _touchedFiles: touchedFiles,
    });

    if (combinedVerification.status !== "passed") {
      const isUnverifiable = combinedVerification.status === "unverifiable";
      return {
        dryRun: false,
        overallStatus: isUnverifiable ? "unverifiable" : "failed",
        reflected: false,
        strict,
        syncMode,
        target: targetKey,
        reason: isUnverifiable
          ? `組合せ検証が検証不能のため反映しませんでした: ${combinedVerification.reason}`
          : `組合せ検証／ビルドが不合格のため反映しませんでした: ${combinedVerification.reason}`,
        upstreamBase,
        outDir,
        featureResults,
        disabledFeatures: disabled.map((f) => f.id),
        combinedVerification,
        artifact: null,
        exitCode: isUnverifiable ? 2 : 1,
      };
    }

    const combinedPatch = requireGitOk(
      worktreeDir,
      ["diff", "--binary", upstreamBase.commit],
      "Generate combined K3 patch",
    );
    const overallStatus = heldFeatures.length > 0 ? "partial_success" : "passed";
    const generatedAt = new Date().toISOString();

    const quotedOutDir = shellQuote(outDir);
    const quotedDist = shellQuote(NodePath.join(outDir, "dist"));
    const recoverDryRunCmd = `./scripts/k3/k3 recover --bundle ${quotedOutDir} --dry-run`;
    const recoverApplyCmd = `./scripts/k3/k3 recover --bundle ${quotedOutDir}`;
    const patchDryRunCmd = `node scripts/k3/apply-web-patch.mjs --dist ${quotedDist} --base-commit ${upstreamBase.commit} --dry-run`;
    const patchApplyCmd = `node scripts/k3/apply-web-patch.mjs --dist ${quotedDist} --base-commit ${upstreamBase.commit}`;
    const patchRestoreCmd = "node scripts/k3/apply-web-patch.mjs --restore";

    const report = {
      artifactKind: K3_SYNC_ARTIFACT_KIND,
      schemaVersion: 1,
      generatedAt,
      overallStatus,
      strict,
      syncMode,
      target: targetKey,
      upstreamBase,
      includedFeatures: composedFeatures.map((f) => {
        const res = featureResultsById.get(f.id);
        return {
          id: f.id,
          name: f.name,
          branch: f.branch ?? null,
          pinnedSha: res.pinnedSha ?? null,
          patchFile: f.patchFile ?? null,
          patchSha256: res.patchSha256 ?? f.patchSha256 ?? null,
          applyMethod: res.applyMethod,
        };
      }),
      heldFeatures: heldFeatures.map((r) => ({
        id: r.id,
        name: r.name,
        branch: r.branch ?? null,
        pinnedSha: r.pinnedSha ?? null,
        patchFile: r.patchFile ?? null,
        patchSha256: r.patchSha256 ?? null,
        status: r.status,
        reason: r.reason,
        fixHint: r.fixHint,
        conflictFiles: r.conflictFiles,
      })),
      unverifiableFeatures: [],
      disabledFeatures: disabled.map((f) => f.id),
      combinedVerification,
      commands: {
        dryRunRecover: recoverDryRunCmd,
        applyRecover: recoverApplyCmd,
        dryRunPatch: patchDryRunCmd,
        applyPatch: patchApplyCmd,
        restorePatch: patchRestoreCmd,
      },
    };

    const distSrcDir = NodePath.join(worktreeDir, "apps", "web", "dist");
    const includedIds = composedFeatures.map((f) => f.id);
    const artifact = publishArtifactAtomically(
      outDir,
      repoRoot,
      distSrcDir,
      report,
      combinedPatch,
      {
        proofMetadata: {
          target: targetKey,
          toolCommit: tryGetRepoHead(repoRoot),
          requiredFeatureIds:
            matchedTarget &&
            matchedTarget.entry.requiredFeatureIds.every((id) => composedIds.has(id))
              ? matchedTarget.entry.requiredFeatureIds
              : includedIds,
          syncMode,
        },
      },
    );

    return {
      dryRun: false,
      overallStatus,
      reflected: true,
      strict,
      syncMode,
      target: targetKey,
      reason:
        heldFeatures.length > 0
          ? `一部機能 (${heldFeatures.map((f) => f.id).join(", ")}) を保留し、検証済みの ${composedFeatures.length} 機能構成を成果物へ反映しました`
          : `全 ${composedFeatures.length} 機能の検証・ビルドに成功し、成果物へ反映しました`,
      upstreamBase,
      outDir,
      featureResults,
      disabledFeatures: disabled.map((f) => f.id),
      combinedVerification,
      artifact,
      commands: report.commands,
      exitCode: 0,
    };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanupOnce();
  }
}

function collectTransitiveDeps(feature, orderedAll) {
  const byId = new Map(orderedAll.map((f) => [f.id, f]));
  const needed = new Set();
  const visit = (current) => {
    for (const depId of current.dependsOn ?? []) {
      if (needed.has(depId)) continue;
      const dep = byId.get(depId);
      if (dep) {
        visit(dep);
        needed.add(depId);
      }
    }
  };
  visit(feature);
  return orderedAll.filter((f) => needed.has(f.id));
}

export function formatSyncUsage() {
  return [
    "Usage: ./scripts/k3/k3 sync [options]",
    "   or: node scripts/k3/sync.mjs [options]",
    "",
    "公式T3の指定起点に対し、分離した一時ワークツリー上でK3独自機能を個別に適用・テスト・組合せ検証し、",
    "k3 recover / apply-web-patch.mjs で安全に適用可能な検証済みバンドルを生成します（手動実行・自動常駐なし）。",
    "",
    "Options:",
    "  --base <ref-or-sha>       公式T3の起点タグ/SHA（既定: features.json の defaultUpstreamBase。v0.1.18 等は targets.json に従い互換パッチを自動選択）",
    "  --from-app <path>         インストール済み .app から t3codeCommitHash を読み取って起点に指定（読取専用）",
    "  --from-asar <path>        app.asar から t3codeCommitHash を読み取って起点に指定（読取専用）",
    "  --fetch                   起点解決前にリモートからタグ/参照を取得する",
    "  --remote <name>           --fetch 時に使うリモート名（既定: upstream があれば upstream、無ければ origin）",
    "  --features <id1,id2,...>  同期対象とする機能IDを明示指定（個別着脱）",
    "  --enable <id1,id2,...>    既定構成へ機能を追加",
    "  --disable <id1,id2,...>   既定構成から機能を除外（撤去）",
    "  --manifest <path>         機能マニフェスト JSON のパス（既定: scripts/k3/features.json。明示指定時は targets.json の自動切替を抑制）",
    "  --targets-file <path>     ターゲット設定 JSON のパス（既定: scripts/k3/targets.json）",
    "  --out-dir <path>          成果物の出力先（既定: <git-common-dir>/k3-sync/latest）",
    "  --work-dir <path>         一時ワークツリーを作成する親ディレクトリ",
    "  --strict                  1機能でも保留（失敗）があれば全体を不合格とし反映しない（既定）",
    "  --allow-partial           壊れた機能だけを保留し、健全な部分構成の成果物反映を許可する",
    "  --dry-run                 一時ワークツリーを作らず起点・固定SHA/パッチSHA-256・対象差分のみ事前確認",
    "  --skip-browser-tests      ブラウザテストをスキップ（対象は「検証不能」扱いとなり反映されない）",
    "  --skip-tests              全テストをスキップ（対象は「検証不能」扱いとなり反映されない）",
    "  --use-branch-head <ids>   固定SHAではなくブランチ先頭を使用（カンマ区切りまたは all）",
    "  --keep-workdir            終了後に一時ワークツリーを削除せず残す（調査用）",
    "  --list-features           管理対象の機能一覧を表示して終了",
    "  --json                    結果を JSON で出力",
    "  -h, --help                このヘルプを表示",
  ].join("\n");
}

function splitCsv(value) {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseSyncCliArgs(argv) {
  const options = {
    repoRoot: DEFAULT_REPO_ROOT,
    manifestPath: DEFAULT_MANIFEST_PATH,
    manifestPathExplicit: false,
    targetsPath: undefined,
    targetsPathExplicit: false,
    base: undefined,
    fromApp: undefined,
    fromAsar: undefined,
    fetch: false,
    remote: undefined,
    features: [],
    enable: [],
    disable: [],
    outDir: undefined,
    workDir: undefined,
    strict: true,
    dryRun: false,
    skipBrowserTests: false,
    skipTests: false,
    useBranchHead: undefined,
    keepWorkdir: false,
    listFeatures: false,
    json: false,
    help: false,
  };

  const requireValue = (flag, index) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new Error(`Missing value for option ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--fetch":
        options.fetch = true;
        break;
      case "--strict":
        options.strict = true;
        break;
      case "--allow-partial":
        options.strict = false;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--skip-browser-tests":
        options.skipBrowserTests = true;
        break;
      case "--skip-tests":
        options.skipTests = true;
        break;
      case "--keep-workdir":
        options.keepWorkdir = true;
        break;
      case "--list-features":
        options.listFeatures = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--base":
        options.base = requireValue(arg, i);
        i += 1;
        break;
      case "--from-app":
        options.fromApp = requireValue(arg, i);
        i += 1;
        break;
      case "--from-asar":
        options.fromAsar = requireValue(arg, i);
        i += 1;
        break;
      case "--remote":
        options.remote = requireValue(arg, i);
        i += 1;
        break;
      case "--features":
        options.features.push(...splitCsv(requireValue(arg, i)));
        i += 1;
        break;
      case "--enable":
        options.enable.push(...splitCsv(requireValue(arg, i)));
        i += 1;
        break;
      case "--disable":
        options.disable.push(...splitCsv(requireValue(arg, i)));
        i += 1;
        break;
      case "--manifest":
        options.manifestPath = requireValue(arg, i);
        options.manifestPathExplicit = true;
        i += 1;
        break;
      case "--targets-file":
        options.targetsPath = requireValue(arg, i);
        options.targetsPathExplicit = true;
        i += 1;
        break;
      case "--out-dir":
        options.outDir = requireValue(arg, i);
        i += 1;
        break;
      case "--work-dir":
        options.workDir = requireValue(arg, i);
        i += 1;
        break;
      case "--use-branch-head": {
        const val = requireValue(arg, i);
        options.useBranchHead = val === "all" ? "all" : splitCsv(val);
        i += 1;
        break;
      }
      case "--repo-root":
        options.repoRoot = requireValue(arg, i);
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function formatHumanSummary(result) {
  const lines = [];
  lines.push(`=== K3 Sync Result: ${result.overallStatus.toUpperCase()} ===`);
  lines.push(
    `公式起点: ${result.upstreamBase.requestedRef} -> ${result.upstreamBase.commit} (${result.upstreamBase.source})`,
  );
  if (result.syncMode) {
    lines.push(
      `同期方式: ${result.syncMode} (target=${result.target ?? result.upstreamBase.requestedRef}, strict=${result.strict ? "on" : "off"})`,
    );
  }
  if (result.upstreamBase.appVersion) {
    lines.push(`アプリ版: ${result.upstreamBase.appVersion}`);
  }
  lines.push(
    `成果物反映: ${result.reflected ? `反映済み (${result.artifact.artifactDir})` : "未反映"}`,
  );
  if (result.reason) {
    lines.push(`概要: ${result.reason}`);
  }
  lines.push("");

  if (result.dryRun) {
    lines.push("[Dry-Run 機能点検]");
    for (const f of result.selectedFeatures) {
      const mark = f.valid ? "OK" : "NG";
      lines.push(`  - [${mark}] ${f.id} (${formatFeatureDescriptor(f)})`);
      if (f.branchDrift) {
        lines.push(`      注意: ブランチ先頭と固定SHAが異なります（固定SHAを使用）`);
      }
      if (!f.valid) {
        lines.push(`      理由: ${f.reason}`);
        if (f.fixHint) lines.push(`      修正先: ${f.fixHint}`);
      }
    }
    return lines.join("\n");
  }

  const labelByStatus = {
    passed: "成功",
    failed: "失敗（保留）",
    dependency_held: "依存保留",
    unverifiable: "検証不能",
  };

  lines.push("[機能別結果]");
  for (const r of result.featureResults) {
    const label = labelByStatus[r.status] ?? r.status;
    lines.push(`  - [${label}] ${r.id} (${formatFeatureDescriptor(r)})`);
    if (r.reason) lines.push(`      理由: ${r.reason}`);
    if (r.conflictFiles && r.conflictFiles.length > 0) {
      lines.push(`      対象ファイル: ${r.conflictFiles.join(", ")}`);
    }
    if (r.fixHint) lines.push(`      修正先: ${r.fixHint}`);
  }

  if (result.disabledFeatures.length > 0) {
    lines.push("");
    lines.push(`[今回無効化（着脱対象外）] ${result.disabledFeatures.join(", ")}`);
  }

  if (result.combinedVerification) {
    lines.push("");
    lines.push(`[組合せ検証・ビルド] ${result.combinedVerification.status}`);
    for (const check of result.combinedVerification.checks) {
      lines.push(
        `  - [${labelByStatus[check.status] ?? check.status}] ${check.name}${check.reason ? `: ${check.reason}` : ""}`,
      );
    }
  }

  if (result.reflected && result.commands) {
    lines.push("");
    lines.push("[次の手順: ワンコマンド復旧 (k3 recover) / 既存パッチ適用]");
    if (result.commands.dryRunRecover) {
      lines.push(`  1. 事前確認 (recover dry-run): ${result.commands.dryRunRecover}`);
    }
    if (result.commands.applyRecover) {
      lines.push(`  2. 適用 (k3 recover):          ${result.commands.applyRecover}`);
    }
    lines.push(`  3. 既存パッチ確認 (dry-run):   ${result.commands.dryRunPatch}`);
    lines.push(`  4. 既存パッチ適用:             ${result.commands.applyPatch}`);
    lines.push(`  5. 復旧 (rollback):            ${result.commands.restorePatch}`);
  }

  return lines.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  try {
    const options = parseSyncCliArgs(argv);
    if (options.help) {
      console.log(formatSyncUsage());
      return 0;
    }

    if (options.listFeatures) {
      const manifest =
        options.base || options.fromApp || options.fromAsar
          ? resolveActiveManifestForSync(NodePath.resolve(options.repoRoot), options).manifest
          : loadFeatureManifest(options.manifestPath);
      if (options.json) {
        console.log(JSON.stringify(manifest, null, 2));
      } else {
        console.log(`Manifest: ${manifest.manifestPath} (mode=${manifest.mode || "git-commits"})`);
        for (const f of manifest.features) {
          const deps =
            (f.dependsOn ?? []).length > 0 ? ` (dependsOn: ${f.dependsOn.join(", ")})` : "";
          console.log(`  - ${f.id}: ${f.name} | ${formatFeatureDescriptor(f)}${deps}`);
        }
      }
      return 0;
    }

    const result = runK3Sync(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatHumanSummary(result));
    }
    return result.exitCode;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function resolveRealPathOrAbs(filePath) {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolveRealPathOrAbs(process.argv[1]) ===
    resolveRealPathOrAbs(NodeURL.fileURLToPath(import.meta.url));

if (isMainModule) {
  process.exitCode = main();
}
