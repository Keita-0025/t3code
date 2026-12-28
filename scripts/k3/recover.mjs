#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  DEFAULT_APP_PATH,
  DEFAULT_CLIENT_PREFIX,
  commitsMatch,
  ensureOriginalBackup,
  getBackupFilename,
  getHeaderEntry,
  normalizeVirtualPath,
  patchAsarClientFiles,
  readAppMetadata,
  readAsarHeader,
  resolveAsarPath,
  resolveBackupDir,
  restoreAsarFromBackup,
  sha256FileSync,
} from "./apply-web-patch.mjs";

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const DEFAULT_TARGETS_PATH = NodePath.join(SCRIPT_DIR, "targets.json");
export const DEFAULT_K3_APP_PATH = "/Applications/K3 Code.app";
export const DEFAULT_MIN_FREE_MARGIN_BYTES = 128 * 1024 * 1024;
export const K3_SYNC_ARTIFACT_KIND = "k3-sync-artifact";
export const RECOVER_STATE_FILENAME = "k3-recover-state.json";

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const SHA256_LINE_PATTERN = /^([0-9a-f]{64})[ \t]+\*?(.+)$/i;
const SPLIT_PART_PATTERN = /^(.+\.tar\.gz)\.part-([A-Za-z0-9._-]+)$/;
const SINGLE_TARBALL_PATTERN = /^.+\.(?:tar\.gz|tgz)$/;
const TRUSTED_K3_CODE_REMOTE_PATTERN =
  /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)Keita-0025\/k3-code(?:\.git)?$/i;
const COPY_CHUNK_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;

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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return String(bytes);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function resolveRealPathOrAbs(filePath) {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
}

function writeAllSync(fd, buffer, offset = 0, length = buffer.length) {
  let written = 0;
  while (written < length) {
    const count = NodeFS.writeSync(fd, buffer, offset + written, length - written);
    if (count <= 0) {
      throw new Error("Short write while writing file");
    }
    written += count;
  }
}

function atomicCopyFileSync(srcPath, destPath, mode) {
  const destDir = NodePath.dirname(destPath);
  NodeFS.mkdirSync(destDir, { recursive: true });
  const tempPath = NodePath.join(
    destDir,
    `${NodePath.basename(destPath)}.k3-recover-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  let srcFd = -1;
  let outFd = -1;
  try {
    srcFd = NodeFS.openSync(srcPath, "r");
    const targetMode = mode !== undefined ? mode : NodeFS.fstatSync(srcFd).mode & 0o777;
    outFd = NodeFS.openSync(tempPath, "w", 0o600);
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    while (true) {
      const bytesRead = NodeFS.readSync(srcFd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      writeAllSync(outFd, buffer, 0, bytesRead);
    }
    NodeFS.fsyncSync(outFd);
    NodeFS.closeSync(outFd);
    outFd = -1;
    NodeFS.closeSync(srcFd);
    srcFd = -1;
    NodeFS.chmodSync(tempPath, targetMode);
    NodeFS.renameSync(tempPath, destPath);
  } catch (error) {
    if (outFd !== -1) {
      try {
        NodeFS.closeSync(outFd);
      } catch {
        // Ignore close errors.
      }
      outFd = -1;
    }
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  } finally {
    if (srcFd !== -1) {
      try {
        NodeFS.closeSync(srcFd);
      } catch {
        // Ignore close errors.
      }
    }
    if (outFd !== -1) {
      try {
        NodeFS.closeSync(outFd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function atomicWriteJsonSync(destPath, data) {
  const destDir = NodePath.dirname(destPath);
  NodeFS.mkdirSync(destDir, { recursive: true });
  const tempPath = NodePath.join(
    destDir,
    `${NodePath.basename(destPath)}.k3-recover-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  let fd = -1;
  try {
    const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    fd = NodeFS.openSync(tempPath, "w", 0o644);
    writeAllSync(fd, payload);
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = -1;
    NodeFS.renameSync(tempPath, destPath);
  } catch (error) {
    if (fd !== -1) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

function inferAppPathFromAsar(asarPath) {
  const resolved = NodePath.resolve(asarPath);
  const fileName = NodePath.basename(resolved);
  const resourcesDir = NodePath.dirname(resolved);
  const contentsDir = NodePath.dirname(resourcesDir);
  const appDir = NodePath.dirname(contentsDir);
  if (
    fileName === "app.asar" &&
    NodePath.basename(resourcesDir) === "Resources" &&
    NodePath.basename(contentsDir) === "Contents" &&
    appDir.endsWith(".app")
  ) {
    return appDir;
  }
  return null;
}

function unescapeXmlEntities(str) {
  return str
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export function parseInfoPlistStrings(xmlContent) {
  const stripped = String(xmlContent).replace(/<!--[\s\S]*?-->/g, "");
  const entries = Object.create(null);
  const tokenRegex =
    /<key>([\s\S]*?)<\/key>|<string>([\s\S]*?)<\/string>|<string\s*\/>|<dict\s*\/>|<array\s*\/>|<dict\b[^>]*>|<\/dict>|<array\b[^>]*>|<\/array>|<(?:true|false)\s*\/>|<(?:integer|real|date|data)>[\s\S]*?<\/(?:integer|real|date|data)>/gi;

  const containerStack = [];
  let pendingKey = null;
  let match;

  while ((match = tokenRegex.exec(stripped)) !== null) {
    const token = match[0];
    const inTopLevelDict = containerStack.length === 1 && containerStack[0] === "dict";

    if (match[1] !== undefined) {
      if (inTopLevelDict) {
        pendingKey = unescapeXmlEntities(match[1].trim());
      }
      continue;
    }

    if (match[2] !== undefined) {
      if (inTopLevelDict && pendingKey !== null) {
        entries[pendingKey] = unescapeXmlEntities(match[2].trim());
        pendingKey = null;
      }
      continue;
    }

    const lower = token.toLowerCase();
    if (/^<string\s*\/>$/.test(lower)) {
      if (inTopLevelDict && pendingKey !== null) {
        entries[pendingKey] = "";
        pendingKey = null;
      }
      continue;
    }

    if (/^<(?:dict|array)\s*\/>$/.test(lower)) {
      if (inTopLevelDict) {
        pendingKey = null;
      }
      continue;
    }

    if (lower.startsWith("<dict")) {
      if (inTopLevelDict) {
        pendingKey = null;
      }
      containerStack.push("dict");
      continue;
    }

    if (lower === "</dict>") {
      if (containerStack.length > 0 && containerStack[containerStack.length - 1] === "dict") {
        containerStack.pop();
      }
      if (containerStack.length === 1 && containerStack[0] === "dict") {
        pendingKey = null;
      }
      continue;
    }

    if (lower.startsWith("<array")) {
      if (inTopLevelDict) {
        pendingKey = null;
      }
      containerStack.push("array");
      continue;
    }

    if (lower === "</array>") {
      if (containerStack.length > 0 && containerStack[containerStack.length - 1] === "array") {
        containerStack.pop();
      }
      if (containerStack.length === 1 && containerStack[0] === "dict") {
        pendingKey = null;
      }
      continue;
    }

    if (inTopLevelDict) {
      pendingKey = null;
    }
  }

  return {
    CFBundleIdentifier: entries.CFBundleIdentifier ?? null,
    CFBundleShortVersionString: entries.CFBundleShortVersionString ?? null,
    CFBundleVersion: entries.CFBundleVersion ?? null,
    CFBundleExecutable: entries.CFBundleExecutable ?? null,
    CFBundleName: entries.CFBundleName ?? null,
    keys: entries,
  };
}

export function readAppInfoPlist(appPath) {
  if (!appPath) {
    return { exists: false, plistPath: null, parsed: null };
  }
  const plistPath = NodePath.join(NodePath.resolve(appPath), "Contents", "Info.plist");
  if (!NodeFS.existsSync(plistPath)) {
    return { exists: false, plistPath, parsed: null };
  }
  const rawBuf = NodeFS.readFileSync(plistPath);
  let xmlContent;
  if (rawBuf.length >= 8 && rawBuf.subarray(0, 8).toString("ascii") === "bplist00") {
    const converted = NodeChildProcess.spawnSync(
      "plutil",
      ["-convert", "xml1", "-o", "-", plistPath],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (converted.status !== 0) {
      throw new Error(
        `Failed to parse binary Info.plist at "${plistPath}": ${(converted.stderr || "").trim() || "plutil unavailable"}`,
      );
    }
    xmlContent = converted.stdout;
  } else {
    xmlContent = rawBuf.toString("utf8");
  }
  const parsed = parseInfoPlistStrings(xmlContent);
  return { exists: true, plistPath, parsed };
}

export function loadTargetsRegistry(targetsPath = DEFAULT_TARGETS_PATH) {
  const resolvedPath = NodePath.resolve(targetsPath);
  if (!NodeFS.existsSync(resolvedPath)) {
    throw new Error(`Targets registry not found: ${resolvedPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse targets registry "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !isPlainObject(parsed.targets)) {
    throw new Error(
      `Invalid targets registry "${resolvedPath}": expected schemaVersion=1 and targets map`,
    );
  }
  const entries = Object.entries(parsed.targets);
  if (entries.length === 0) {
    throw new Error(`Invalid targets registry "${resolvedPath}": targets map is empty`);
  }
  for (const [key, entry] of entries) {
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid target "${key}" in "${resolvedPath}": expected object`);
    }
    if (typeof entry.version !== "string" || entry.version.trim() === "") {
      throw new Error(`Invalid target "${key}" in "${resolvedPath}": missing version`);
    }
    if (typeof entry.commit !== "string" || !COMMIT_HASH_PATTERN.test(entry.commit.trim())) {
      throw new Error(`Invalid target "${key}" in "${resolvedPath}": invalid commit hash`);
    }
    if (typeof entry.syncMode !== "string" || entry.syncMode.trim() === "") {
      throw new Error(`Invalid target "${key}" in "${resolvedPath}": missing syncMode`);
    }
    if (
      !Array.isArray(entry.requiredFeatureIds) ||
      entry.requiredFeatureIds.length === 0 ||
      entry.requiredFeatureIds.some((id) => typeof id !== "string" || id.trim() === "")
    ) {
      throw new Error(`Invalid target "${key}" in "${resolvedPath}": invalid requiredFeatureIds`);
    }
  }
  return {
    path: resolvedPath,
    schemaVersion: parsed.schemaVersion,
    defaultTarget: typeof parsed.defaultTarget === "string" ? parsed.defaultTarget : null,
    targets: parsed.targets,
  };
}

export function resolveTargetEntry(registry, { targetRef, t3codeCommitHash, version }) {
  const actualCommit =
    typeof t3codeCommitHash === "string" ? t3codeCommitHash.trim().toLowerCase() : "";
  const actualVersion = typeof version === "string" ? version.trim() : "";

  if (!COMMIT_HASH_PATTERN.test(actualCommit)) {
    return {
      ok: false,
      reason: `Installed app.asar has missing or invalid t3codeCommitHash ("${t3codeCommitHash || ""}")`,
    };
  }

  let matchedKey = null;
  let matchedEntry = null;

  if (targetRef !== undefined && targetRef !== null && String(targetRef).trim() !== "") {
    const requested = String(targetRef).trim();
    if (Object.prototype.hasOwnProperty.call(registry.targets, requested)) {
      matchedKey = requested;
      matchedEntry = registry.targets[requested];
    } else if (Object.prototype.hasOwnProperty.call(registry.targets, `v${requested}`)) {
      matchedKey = `v${requested}`;
      matchedEntry = registry.targets[matchedKey];
    } else {
      for (const [key, entry] of Object.entries(registry.targets)) {
        if (entry.version === requested) {
          matchedKey = key;
          matchedEntry = entry;
          break;
        }
      }
    }

    if (!matchedEntry) {
      return {
        ok: false,
        reason: `Unknown --target "${requested}". Supported official targets: ${Object.keys(registry.targets).join(", ")}`,
      };
    }

    if (!commitsMatch(actualCommit, matchedEntry.commit)) {
      return {
        ok: false,
        targetKey: matchedKey,
        target: matchedEntry,
        reason: `Target commit mismatch for ${matchedKey}: installed app.asar has t3codeCommitHash=${actualCommit}, expected official commit ${matchedEntry.commit}`,
      };
    }

    if (actualVersion !== matchedEntry.version) {
      return {
        ok: false,
        targetKey: matchedKey,
        target: matchedEntry,
        reason: `Target version mismatch for ${matchedKey}: installed app.asar has version=${actualVersion || "(missing)"}, expected ${matchedEntry.version}`,
      };
    }

    return {
      ok: true,
      matchMethod: "explicit-target",
      targetKey: matchedKey,
      target: matchedEntry,
    };
  }

  for (const [key, entry] of Object.entries(registry.targets)) {
    if (commitsMatch(actualCommit, entry.commit)) {
      matchedKey = key;
      matchedEntry = entry;
      break;
    }
  }

  if (!matchedEntry) {
    const supported = Object.entries(registry.targets)
      .map(([k, e]) => `${k} (${e.commit.slice(0, 12)})`)
      .join(", ");
    return {
      ok: false,
      reason: `Installed app.asar commit ${actualCommit} (version ${actualVersion || "unknown"}) is not a supported official target in targets.json. Supported: ${supported}`,
    };
  }

  if (actualVersion !== matchedEntry.version) {
    return {
      ok: false,
      targetKey: matchedKey,
      target: matchedEntry,
      reason: `Installed app.asar commit ${actualCommit} matched ${matchedKey}, but package.json version "${actualVersion}" does not match expected "${matchedEntry.version}"`,
    };
  }

  return {
    ok: true,
    matchMethod: "commit-auto-match",
    targetKey: matchedKey,
    target: matchedEntry,
  };
}

function normalizeRelativeChecksumPath(rawPath) {
  if (typeof rawPath !== "string") {
    throw new Error("Checksum path must be a string");
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("Empty path in checksum manifest");
  }
  if (trimmed.includes("\0")) {
    throw new Error(`Forbidden NUL byte in checksum path "${trimmed}"`);
  }
  const slashNorm = trimmed.replaceAll("\\", "/");
  if (slashNorm.startsWith("/") || /^[A-Za-z]:/.test(slashNorm)) {
    throw new Error(`Absolute path forbidden in checksum manifest: "${trimmed}"`);
  }
  const withoutDotPrefix = slashNorm.replace(/^(?:\.\/)+/, "");
  const segments = withoutDotPrefix.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Invalid relative path segment "${seg}" in checksum manifest: "${trimmed}"`);
    }
  }
  return segments.join("/");
}

export function parseSha256SumsFile(content, label = "SHA256SUMS") {
  if (typeof content !== "string") {
    throw new Error(`${label} content must be a string`);
  }
  const entries = new Map();
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (rawLine === "" || rawLine.startsWith("#")) {
      continue;
    }
    const match = SHA256_LINE_PATTERN.exec(rawLine);
    if (!match) {
      throw new Error(`Malformed line ${i + 1} in ${label}: "${rawLine}"`);
    }
    const sha256 = match[1].toLowerCase();
    const relPath = normalizeRelativeChecksumPath(match[2]);
    if (entries.has(relPath)) {
      throw new Error(`Duplicate entry "${relPath}" in ${label}`);
    }
    entries.set(relPath, sha256);
  }
  if (entries.size === 0) {
    throw new Error(`${label} contains no checksum entries`);
  }
  return entries;
}

function validateTarEntryPath(rawEntry) {
  if (typeof rawEntry !== "string" || rawEntry.length === 0) {
    throw new Error("Tar archive contains an empty entry path");
  }
  if (/[\r\n\0]/.test(rawEntry)) {
    throw new Error(`Tar entry contains forbidden control character: ${JSON.stringify(rawEntry)}`);
  }
  const norm = rawEntry.replaceAll("\\", "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`Tar entry uses forbidden absolute path: "${rawEntry}"`);
  }
  const stripped = norm.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (stripped === "") {
    return "";
  }
  for (const seg of stripped.split("/")) {
    if (seg === "..") {
      throw new Error(`Tar entry contains path traversal "..": "${rawEntry}"`);
    }
  }
  return stripped;
}

export function verifyTarEntriesSafe(tarPath, deps = {}) {
  const runTar =
    deps.runTar ||
    ((args) => {
      const res = NodeChildProcess.spawnSync("tar", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        ok: res.status === 0,
        status: res.status,
        stdout: res.stdout ?? "",
        stderr: (res.stderr ?? "").trim(),
      };
    });

  const listRes = runTar(["-tzf", tarPath]);
  if (!listRes.ok) {
    throw new Error(
      `Failed to inspect tar archive "${tarPath}": ${listRes.stderr || `exit ${listRes.status}`}`,
    );
  }
  const rawNames = listRes.stdout.split("\n").filter((line) => line.length > 0);
  if (rawNames.length === 0) {
    throw new Error(`Tar archive "${tarPath}" is empty`);
  }
  for (const rawName of rawNames) {
    validateTarEntryPath(rawName);
  }

  const verboseRes = runTar(["-tvzf", tarPath]);
  if (!verboseRes.ok) {
    throw new Error(
      `Failed to inspect tar archive metadata "${tarPath}": ${verboseRes.stderr || `exit ${verboseRes.status}`}`,
    );
  }
  const verboseLines = verboseRes.stdout.split("\n").filter((line) => line.length > 0);

  if (verboseLines.length !== rawNames.length) {
    throw new Error(
      `Tar archive entry count mismatch between -tzf (${rawNames.length}) and -tvzf (${verboseLines.length}) in "${tarPath}"`,
    );
  }

  for (let i = 0; i < verboseLines.length; i++) {
    const line = verboseLines[i];
    if (/[\r\n\0]/.test(line)) {
      throw new Error(
        `Tar archive metadata contains forbidden control character on entry #${i + 1}`,
      );
    }
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      if (typeChar === "l") {
        throw new Error(`Tar archive contains forbidden symlink entry: "${rawNames[i]}"`);
      }
      if (typeChar === "h") {
        throw new Error(`Tar archive contains forbidden hardlink entry: "${rawNames[i]}"`);
      }
      throw new Error(`Tar archive contains unsupported entry type "${typeChar}": "${line}"`);
    }
  }

  return { entryCount: rawNames.length, entries: rawNames };
}

function concatenateFilesStreaming(inputPaths, outputPath) {
  let outFd = -1;
  try {
    outFd = NodeFS.openSync(outputPath, "w", 0o600);
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    for (const inputPath of inputPaths) {
      const inFd = NodeFS.openSync(inputPath, "r");
      try {
        while (true) {
          const bytesRead = NodeFS.readSync(inFd, buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          writeAllSync(outFd, buf, 0, bytesRead);
        }
      } finally {
        NodeFS.closeSync(inFd);
      }
    }
    NodeFS.fsyncSync(outFd);
  } finally {
    if (outFd !== -1) {
      NodeFS.closeSync(outFd);
    }
  }
}

function verifyExtractedTreeWithinRoot(extractDir) {
  const realRoot = NodeFS.realpathSync(extractDir);
  const realRootPrefix = realRoot.endsWith(NodePath.sep) ? realRoot : `${realRoot}${NodePath.sep}`;
  const isWithin = (p) => p === realRoot || p.startsWith(realRootPrefix);

  function walk(dir) {
    const names = NodeFS.readdirSync(dir);
    for (const name of names) {
      const absPath = NodePath.join(dir, name);
      const lstat = NodeFS.lstatSync(absPath);
      if (lstat.isSymbolicLink()) {
        throw new Error(`Extracted archive contains forbidden symlink "${absPath}"`);
      }
      if (lstat.isDirectory()) {
        const realDir = NodeFS.realpathSync(absPath);
        if (!isWithin(realDir)) {
          throw new Error(`Extracted directory "${absPath}" escapes extraction root "${realRoot}"`);
        }
        walk(absPath);
      } else if (lstat.isFile()) {
        const realFile = NodeFS.realpathSync(absPath);
        if (!isWithin(realFile)) {
          throw new Error(`Extracted file "${absPath}" escapes extraction root "${realRoot}"`);
        }
      } else {
        throw new Error(`Extracted archive contains unsupported non-regular entry "${absPath}"`);
      }
    }
  }
  walk(extractDir);
}

function resolveExtractedBundleRoot(extractDir) {
  const hasDirectBundle =
    NodeFS.existsSync(NodePath.join(extractDir, "dist")) &&
    NodeFS.existsSync(NodePath.join(extractDir, "sync-report.json")) &&
    NodeFS.existsSync(NodePath.join(extractDir, "MANIFEST.sha256"));
  if (hasDirectBundle) {
    return extractDir;
  }
  const topEntries = NodeFS.readdirSync(extractDir, { withFileTypes: true }).filter(
    (entry) => entry.name !== "__MACOSX" && !entry.name.startsWith("._"),
  );
  if (topEntries.length === 1 && topEntries[0].isDirectory()) {
    const nested = NodePath.join(extractDir, topEntries[0].name);
    if (
      NodeFS.existsSync(NodePath.join(nested, "dist")) &&
      NodeFS.existsSync(NodePath.join(nested, "sync-report.json")) &&
      NodeFS.existsSync(NodePath.join(nested, "MANIFEST.sha256"))
    ) {
      return nested;
    }
  }
  throw new Error(
    `Extracted archive in "${extractDir}" does not contain required bundle files (dist/, sync-report.json, MANIFEST.sha256)`,
  );
}

export function prepareBundleSource({
  bundlePath,
  distPath,
  allowUnbundledDist = false,
  deps = {},
}) {
  if (bundlePath && distPath) {
    throw new Error("Options --bundle and --dist are mutually exclusive");
  }

  if (distPath) {
    const resolvedDist = NodePath.resolve(distPath);
    if (!NodeFS.existsSync(resolvedDist) || !NodeFS.statSync(resolvedDist).isDirectory()) {
      throw new Error(`Web dist directory not found or not a directory: ${resolvedDist}`);
    }
    const siblingDir = NodePath.dirname(resolvedDist);
    const hasSiblingBundle =
      NodeFS.existsSync(NodePath.join(siblingDir, "sync-report.json")) &&
      NodeFS.existsSync(NodePath.join(siblingDir, "MANIFEST.sha256"));

    if (hasSiblingBundle) {
      return {
        mode: "dist-with-sibling-bundle",
        sourcePath: resolvedDist,
        bundleDir: siblingDir,
        distDir: resolvedDist,
        unbundledDist: false,
        extractedFromArchive: false,
        cleanup: () => {},
      };
    }

    if (!allowUnbundledDist) {
      throw new Error(
        `Sibling sync-report.json and MANIFEST.sha256 were not found next to "${resolvedDist}". Provide a verified --bundle or pass --allow-unbundled-dist explicitly.`,
      );
    }

    return {
      mode: "unbundled-dist",
      sourcePath: resolvedDist,
      bundleDir: null,
      distDir: resolvedDist,
      unbundledDist: true,
      extractedFromArchive: false,
      cleanup: () => {},
    };
  }

  if (!bundlePath) {
    throw new Error("Missing bundle input: pass --bundle <path> or --dist <path>");
  }

  const resolvedBundle = NodePath.resolve(bundlePath);
  if (!NodeFS.existsSync(resolvedBundle)) {
    throw new Error(`Bundle path not found: ${resolvedBundle}`);
  }
  const bundleStat = NodeFS.statSync(resolvedBundle);
  if (!bundleStat.isDirectory()) {
    throw new Error(
      `Bundle path must be a directory (unpacked bundle or cloud-inbox handoff dir): ${resolvedBundle}`,
    );
  }

  // Case 1: Unpacked bundle directory (dist/ present, or incomplete unpacked dir without SHA256SUMS)
  const hasDist = NodeFS.existsSync(NodePath.join(resolvedBundle, "dist"));
  const hasReport = NodeFS.existsSync(NodePath.join(resolvedBundle, "sync-report.json"));
  const hasManifest = NodeFS.existsSync(NodePath.join(resolvedBundle, "MANIFEST.sha256"));
  const sha256SumsPath = NodePath.join(resolvedBundle, "SHA256SUMS");
  const hasSha256Sums =
    NodeFS.existsSync(sha256SumsPath) && NodeFS.statSync(sha256SumsPath).isFile();

  if (hasDist || ((hasReport || hasManifest) && !hasSha256Sums)) {
    return {
      mode: "unpacked-bundle",
      sourcePath: resolvedBundle,
      bundleDir: resolvedBundle,
      distDir: NodePath.join(resolvedBundle, "dist"),
      unbundledDist: false,
      extractedFromArchive: false,
      cleanup: () => {},
    };
  }

  // Case 2: Cloud-inbox handoff directory (SHA256SUMS + *.tar.gz.part-* or *.tar.gz)
  if (!hasSha256Sums) {
    throw new Error(
      `Bundle directory "${resolvedBundle}" contains neither an unpacked bundle (dist/, sync-report.json, MANIFEST.sha256) nor a cloud-inbox SHA256SUMS handoff archive`,
    );
  }

  const sumsMap = parseSha256SumsFile(NodeFS.readFileSync(sha256SumsPath, "utf8"), "SHA256SUMS");
  const dirFiles = NodeFS.readdirSync(resolvedBundle, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareCodepoints);

  const partMatches = [];
  const singleTarballs = [];
  for (const name of dirFiles) {
    const partMatch = SPLIT_PART_PATTERN.exec(name);
    if (partMatch) {
      partMatches.push({ fileName: name, baseArchive: partMatch[1], partSuffix: partMatch[2] });
    } else if (SINGLE_TARBALL_PATTERN.test(name)) {
      singleTarballs.push(name);
    }
  }

  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-recover-bundle-"));
  const cleanup = () => {
    try {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  };

  try {
    let archivePathToExtract = null;
    let verifiedParts = [];
    let combinedArchiveName = null;
    let combinedArchiveSha256 = null;

    if (partMatches.length > 0) {
      const baseNames = new Set(partMatches.map((p) => p.baseArchive));
      if (baseNames.size !== 1) {
        throw new Error(
          `Ambiguous split archives in "${resolvedBundle}": found multiple base names (${[...baseNames].join(", ")})`,
        );
      }
      combinedArchiveName = partMatches[0].baseArchive;
      partMatches.sort((a, b) => compareCodepoints(a.fileName, b.fileName));

      // Ensure every part listed in SHA256SUMS exists on disk.
      for (const sumName of sumsMap.keys()) {
        const sumPartMatch = SPLIT_PART_PATTERN.exec(sumName);
        if (sumPartMatch && !dirFiles.includes(sumName)) {
          throw new Error(`Missing split archive part listed in SHA256SUMS: "${sumName}"`);
        }
      }

      // Verify every part on disk against SHA256SUMS.
      const partPaths = [];
      for (const part of partMatches) {
        const expectedSha = sumsMap.get(part.fileName);
        if (!expectedSha) {
          throw new Error(`Split archive part "${part.fileName}" is missing from SHA256SUMS`);
        }
        const absPartPath = NodePath.join(resolvedBundle, part.fileName);
        const actualSha = sha256FileSync(absPartPath);
        if (actualSha !== expectedSha) {
          throw new Error(
            `SHA-256 mismatch for split part "${part.fileName}": expected ${expectedSha}, got ${actualSha}`,
          );
        }
        partPaths.push(absPartPath);
        verifiedParts.push({ fileName: part.fileName, sha256: actualSha });
      }

      // Verify any other non-combined files listed in SHA256SUMS.
      for (const [entryName, expectedSha] of sumsMap.entries()) {
        if (entryName === combinedArchiveName || SPLIT_PART_PATTERN.test(entryName)) {
          continue;
        }
        const absPath = NodePath.join(resolvedBundle, entryName);
        if (!NodeFS.existsSync(absPath)) {
          throw new Error(`Missing file listed in SHA256SUMS: "${entryName}"`);
        }
        const actualSha = sha256FileSync(absPath);
        if (actualSha !== expectedSha) {
          throw new Error(
            `SHA-256 mismatch for "${entryName}" in SHA256SUMS: expected ${expectedSha}, got ${actualSha}`,
          );
        }
      }

      const expectedCombinedSha = sumsMap.get(combinedArchiveName);
      if (!expectedCombinedSha) {
        throw new Error(
          `SHA256SUMS must include combined archive checksum for "${combinedArchiveName}" when verifying split parts`,
        );
      }

      archivePathToExtract = NodePath.join(tempDir, combinedArchiveName);
      concatenateFilesStreaming(partPaths, archivePathToExtract);
      combinedArchiveSha256 = sha256FileSync(archivePathToExtract);
      if (combinedArchiveSha256 !== expectedCombinedSha) {
        throw new Error(
          `Combined archive "${combinedArchiveName}" SHA-256 mismatch after concatenation: expected ${expectedCombinedSha}, got ${combinedArchiveSha256}`,
        );
      }
    } else if (singleTarballs.length > 0) {
      if (singleTarballs.length !== 1) {
        throw new Error(
          `Ambiguous archives in "${resolvedBundle}": found multiple tarballs (${singleTarballs.join(", ")})`,
        );
      }
      combinedArchiveName = singleTarballs[0];
      const expectedSha = sumsMap.get(combinedArchiveName);
      if (!expectedSha) {
        throw new Error(`Archive "${combinedArchiveName}" is missing from SHA256SUMS`);
      }
      archivePathToExtract = NodePath.join(resolvedBundle, combinedArchiveName);
      combinedArchiveSha256 = sha256FileSync(archivePathToExtract);
      if (combinedArchiveSha256 !== expectedSha) {
        throw new Error(
          `SHA-256 mismatch for archive "${combinedArchiveName}": expected ${expectedSha}, got ${combinedArchiveSha256}`,
        );
      }
      for (const [entryName, sumExpected] of sumsMap.entries()) {
        if (entryName === combinedArchiveName) continue;
        const absPath = NodePath.join(resolvedBundle, entryName);
        if (!NodeFS.existsSync(absPath)) {
          throw new Error(`Missing file listed in SHA256SUMS: "${entryName}"`);
        }
        const actualSha = sha256FileSync(absPath);
        if (actualSha !== sumExpected) {
          throw new Error(
            `SHA-256 mismatch for "${entryName}" in SHA256SUMS: expected ${sumExpected}, got ${actualSha}`,
          );
        }
      }
    } else {
      throw new Error(
        `No *.tar.gz.part-* or *.tar.gz archive found in cloud-inbox handoff directory "${resolvedBundle}"`,
      );
    }

    // Inspect tar entries BEFORE extraction!
    const tarInspection = verifyTarEntriesSafe(archivePathToExtract, deps);

    const extractDir = NodePath.join(tempDir, "extracted");
    NodeFS.mkdirSync(extractDir, { recursive: true });
    const extractRes = NodeChildProcess.spawnSync(
      "tar",
      ["-xzf", archivePathToExtract, "-C", extractDir],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (extractRes.status !== 0) {
      throw new Error(
        `Failed to extract verified archive "${combinedArchiveName}": ${(extractRes.stderr || "").trim() || `exit ${extractRes.status}`}`,
      );
    }

    verifyExtractedTreeWithinRoot(extractDir);
    const extractedBundleRoot = resolveExtractedBundleRoot(extractDir);

    return {
      mode: partMatches.length > 0 ? "split-archive-bundle" : "archive-bundle",
      sourcePath: resolvedBundle,
      bundleDir: extractedBundleRoot,
      distDir: NodePath.join(extractedBundleRoot, "dist"),
      unbundledDist: false,
      extractedFromArchive: true,
      archiveInfo: {
        archiveName: combinedArchiveName,
        combinedArchiveSha256,
        partCount: verifiedParts.length,
        tarEntryCount: tarInspection.entryCount,
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function collectFilesRecursively(rootDir) {
  const realRoot = NodeFS.realpathSync(rootDir);
  const realRootPrefix = realRoot.endsWith(NodePath.sep) ? realRoot : `${realRoot}${NodePath.sep}`;
  const isWithin = (p) => p === realRoot || p.startsWith(realRootPrefix);
  const visitedDirs = new Set([realRoot]);
  const files = [];

  function walk(currentRel) {
    const currentAbs = currentRel ? NodePath.join(rootDir, ...currentRel.split("/")) : rootDir;
    const entries = NodeFS.readdirSync(currentAbs, { withFileTypes: true });
    entries.sort((a, b) => compareCodepoints(a.name, b.name));

    for (const entry of entries) {
      const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      const absPath = NodePath.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        const realDir = NodeFS.realpathSync(absPath);
        if (!isWithin(realDir)) {
          throw new Error(`Directory "${relPath}" in dist resolves outside "${realRoot}"`);
        }
        if (visitedDirs.has(realDir)) {
          throw new Error(`Circular directory detected in dist: "${relPath}"`);
        }
        visitedDirs.add(realDir);
        walk(relPath);
      } else if (entry.isFile()) {
        const stat = NodeFS.statSync(absPath);
        files.push({ relPath, absPath, size: stat.size });
      } else if (entry.isSymbolicLink()) {
        const realTarget = NodeFS.realpathSync(absPath);
        if (!isWithin(realTarget)) {
          throw new Error(`Symlink "${relPath}" in dist escapes "${realRoot}"`);
        }
        const stat = NodeFS.statSync(realTarget);
        if (stat.isDirectory()) {
          if (visitedDirs.has(realTarget)) {
            throw new Error(`Circular symlink detected in dist: "${relPath}"`);
          }
          visitedDirs.add(realTarget);
          walk(relPath);
        } else if (stat.isFile()) {
          files.push({ relPath, absPath: realTarget, size: stat.size });
        }
      }
    }
  }

  walk("");
  return files;
}

export function verifyBundleIntegrity({
  bundleDir,
  distDir,
  targetEntry,
  appCommit,
  unbundledDist = false,
}) {
  if (!NodeFS.existsSync(distDir) || !NodeFS.statSync(distDir).isDirectory()) {
    throw new Error(`Bundle dist directory not found or not a directory: ${distDir}`);
  }
  const actualDistFiles = collectFilesRecursively(distDir);
  if (actualDistFiles.length === 0) {
    throw new Error(`Bundle dist directory is empty: ${distDir}`);
  }

  let distTotalBytes = 0;
  for (const file of actualDistFiles) {
    distTotalBytes += file.size;
  }

  if (unbundledDist) {
    const distManifestMap = new Map();
    for (const file of actualDistFiles) {
      distManifestMap.set(file.relPath, sha256FileSync(file.absPath));
    }
    return {
      verified: false,
      unbundledDist: true,
      distDir,
      bundleDir: null,
      distFileCount: actualDistFiles.length,
      distTotalBytes,
      distManifestMap,
      manifestSha256: null,
      syncReport: null,
      proof: null,
    };
  }

  // 1. Verify MANIFEST.sha256
  const manifestPath = NodePath.join(bundleDir, "MANIFEST.sha256");
  if (!NodeFS.existsSync(manifestPath) || !NodeFS.statSync(manifestPath).isFile()) {
    throw new Error(`Required MANIFEST.sha256 not found in bundle: ${manifestPath}`);
  }
  const manifestSha256 = sha256FileSync(manifestPath);
  const manifestEntries = parseSha256SumsFile(
    NodeFS.readFileSync(manifestPath, "utf8"),
    "MANIFEST.sha256",
  );

  const hasDistPrefix = [...manifestEntries.keys()].some((entry) => entry.startsWith("dist/"));
  const distManifestMap = new Map();
  let verifiedExtraManifestEntries = 0;

  for (const [entryPath, expectedSha] of manifestEntries.entries()) {
    if (hasDistPrefix) {
      if (entryPath.startsWith("dist/")) {
        const distRel = entryPath.slice("dist/".length);
        if (distRel.length === 0) {
          throw new Error(`Invalid dist entry in MANIFEST.sha256: "${entryPath}"`);
        }
        const diskPath = NodePath.join(distDir, ...distRel.split("/"));
        if (!NodeFS.existsSync(diskPath) || !NodeFS.statSync(diskPath).isFile()) {
          throw new Error(`Missing file listed in MANIFEST.sha256: "${entryPath}"`);
        }
        const actualSha = sha256FileSync(diskPath);
        if (actualSha !== expectedSha) {
          throw new Error(
            `MANIFEST.sha256 checksum mismatch for "${entryPath}": expected ${expectedSha}, got ${actualSha}`,
          );
        }
        distManifestMap.set(distRel, actualSha);
      } else {
        const diskPath = NodePath.join(bundleDir, ...entryPath.split("/"));
        if (!NodeFS.existsSync(diskPath) || !NodeFS.statSync(diskPath).isFile()) {
          throw new Error(`Missing bundle file listed in MANIFEST.sha256: "${entryPath}"`);
        }
        const actualSha = sha256FileSync(diskPath);
        if (actualSha !== expectedSha) {
          throw new Error(
            `MANIFEST.sha256 checksum mismatch for "${entryPath}": expected ${expectedSha}, got ${actualSha}`,
          );
        }
        verifiedExtraManifestEntries += 1;
      }
    } else {
      const diskPath = NodePath.join(distDir, ...entryPath.split("/"));
      if (!NodeFS.existsSync(diskPath) || !NodeFS.statSync(diskPath).isFile()) {
        throw new Error(`Missing dist file listed in MANIFEST.sha256: "${entryPath}"`);
      }
      const actualSha = sha256FileSync(diskPath);
      if (actualSha !== expectedSha) {
        throw new Error(
          `MANIFEST.sha256 checksum mismatch for "${entryPath}": expected ${expectedSha}, got ${actualSha}`,
        );
      }
      distManifestMap.set(entryPath, actualSha);
    }
  }

  if (distManifestMap.size === 0) {
    throw new Error(`MANIFEST.sha256 in "${bundleDir}" lists zero dist files`);
  }

  // Tamper detection: reject ANY unlisted/extra file inside dist/
  const unlistedDistFiles = [];
  for (const file of actualDistFiles) {
    if (!distManifestMap.has(file.relPath)) {
      unlistedDistFiles.push(file.relPath);
    }
  }
  if (unlistedDistFiles.length > 0) {
    throw new Error(
      `Tamper check failed: found ${unlistedDistFiles.length} unlisted extra file(s) in dist/: ${unlistedDistFiles.slice(0, 10).join(", ")}`,
    );
  }

  // 2. Verify sync-report.json
  const syncReportPath = NodePath.join(bundleDir, "sync-report.json");
  if (!NodeFS.existsSync(syncReportPath) || !NodeFS.statSync(syncReportPath).isFile()) {
    throw new Error(`Required sync-report.json not found in bundle: ${syncReportPath}`);
  }
  let syncReport;
  try {
    syncReport = JSON.parse(NodeFS.readFileSync(syncReportPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse sync-report.json: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!isPlainObject(syncReport)) {
    throw new Error("Invalid sync-report.json: expected JSON object");
  }
  if (syncReport.artifactKind !== K3_SYNC_ARTIFACT_KIND) {
    throw new Error(
      `Invalid sync-report.json artifactKind "${syncReport.artifactKind}" (expected "${K3_SYNC_ARTIFACT_KIND}")`,
    );
  }
  if (syncReport.overallStatus !== "passed") {
    throw new Error(
      `Strict bundle gate failed: sync-report.json overallStatus is "${syncReport.overallStatus}" (expected "passed")`,
    );
  }
  if (!Array.isArray(syncReport.heldFeatures) || syncReport.heldFeatures.length > 0) {
    const heldIds = Array.isArray(syncReport.heldFeatures)
      ? syncReport.heldFeatures.map((f) => (isPlainObject(f) ? f.id : String(f))).join(", ")
      : "invalid";
    throw new Error(`Strict bundle gate failed: sync-report.json has heldFeatures (${heldIds})`);
  }
  if (
    !Array.isArray(syncReport.unverifiableFeatures) ||
    syncReport.unverifiableFeatures.length > 0
  ) {
    const unvIds = Array.isArray(syncReport.unverifiableFeatures)
      ? syncReport.unverifiableFeatures.map((f) => (isPlainObject(f) ? f.id : String(f))).join(", ")
      : "invalid";
    throw new Error(
      `Strict bundle gate failed: sync-report.json has unverifiableFeatures (${unvIds})`,
    );
  }
  if (
    !isPlainObject(syncReport.upstreamBase) ||
    typeof syncReport.upstreamBase.commit !== "string"
  ) {
    throw new Error("Invalid sync-report.json: missing upstreamBase.commit");
  }
  if (!commitsMatch(syncReport.upstreamBase.commit, appCommit)) {
    throw new Error(
      `Bundle commit mismatch: sync-report.json upstreamBase.commit (${syncReport.upstreamBase.commit}) does not match installed app.asar (${appCommit})`,
    );
  }
  if (!commitsMatch(syncReport.upstreamBase.commit, targetEntry.commit)) {
    throw new Error(
      `Bundle commit mismatch: sync-report.json upstreamBase.commit (${syncReport.upstreamBase.commit}) does not match target commit (${targetEntry.commit})`,
    );
  }
  if (!Array.isArray(syncReport.includedFeatures)) {
    throw new Error("Invalid sync-report.json: includedFeatures must be an array");
  }
  const includedIds = new Set(
    syncReport.includedFeatures
      .map((entry) => (typeof entry === "string" ? entry : isPlainObject(entry) ? entry.id : null))
      .filter((id) => typeof id === "string" && id.length > 0),
  );
  const missingFeatures = targetEntry.requiredFeatureIds.filter((id) => !includedIds.has(id));
  if (missingFeatures.length > 0) {
    throw new Error(
      `Strict feature completeness gate failed: bundle is missing ${missingFeatures.length} required feature(s): ${missingFeatures.join(", ")}`,
    );
  }

  // 3. Verify optional proof.json if present
  const proofPath = NodePath.join(bundleDir, "proof.json");
  let verifiedProof = null;
  if (NodeFS.existsSync(proofPath)) {
    if (!NodeFS.statSync(proofPath).isFile()) {
      throw new Error(`Invalid proof.json in bundle: not a regular file (${proofPath})`);
    }
    let proof;
    try {
      proof = JSON.parse(NodeFS.readFileSync(proofPath, "utf8"));
    } catch (error) {
      throw new Error(
        `Failed to parse proof.json: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!isPlainObject(proof)) {
      throw new Error("Invalid proof.json: expected JSON object");
    }
    if (
      proof.schemaVersion !== undefined &&
      (!Number.isInteger(proof.schemaVersion) || proof.schemaVersion < 1)
    ) {
      throw new Error(`Invalid proof.json schemaVersion: ${String(proof.schemaVersion)}`);
    }
    if (
      typeof proof.upstreamCommit !== "string" ||
      !commitsMatch(proof.upstreamCommit, appCommit)
    ) {
      throw new Error(
        `proof.json upstreamCommit (${proof.upstreamCommit || "missing"}) does not match installed app.asar (${appCommit})`,
      );
    }
    if (!commitsMatch(proof.upstreamCommit, targetEntry.commit)) {
      throw new Error(
        `proof.json upstreamCommit (${proof.upstreamCommit}) does not match target commit (${targetEntry.commit})`,
      );
    }
    if (
      typeof proof.manifestSha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(proof.manifestSha256.trim()) ||
      proof.manifestSha256.trim().toLowerCase() !== manifestSha256
    ) {
      throw new Error(
        `proof.json manifestSha256 mismatch: expected ${manifestSha256}, got ${proof.manifestSha256 || "missing"}`,
      );
    }
    if (!Array.isArray(proof.requiredFeatureIds)) {
      throw new Error("proof.json missing requiredFeatureIds array");
    }
    const proofFeatureSet = new Set(proof.requiredFeatureIds);
    const missingInProof = targetEntry.requiredFeatureIds.filter((id) => !proofFeatureSet.has(id));
    if (missingInProof.length > 0) {
      throw new Error(
        `proof.json requiredFeatureIds is missing required feature(s): ${missingInProof.join(", ")}`,
      );
    }
    if (typeof proof.distFileCount !== "number" || proof.distFileCount !== distManifestMap.size) {
      throw new Error(
        `proof.json distFileCount mismatch: expected ${distManifestMap.size}, got ${String(proof.distFileCount)}`,
      );
    }
    let verifiedSyncReportSha256 = null;
    if (proof.syncReportSha256 !== undefined && proof.syncReportSha256 !== null) {
      const actualSyncReportSha = sha256FileSync(syncReportPath);
      if (
        typeof proof.syncReportSha256 !== "string" ||
        !SHA256_HEX_PATTERN.test(proof.syncReportSha256.trim()) ||
        proof.syncReportSha256.trim().toLowerCase() !== actualSyncReportSha
      ) {
        throw new Error(
          `proof.json syncReportSha256 mismatch: expected ${actualSyncReportSha}, got ${String(proof.syncReportSha256)}`,
        );
      }
      verifiedSyncReportSha256 = actualSyncReportSha;
    }
    let verifiedCombinedPatchSha256 = null;
    if (proof.combinedPatchSha256 !== undefined && proof.combinedPatchSha256 !== null) {
      const combinedPatchPath = NodePath.join(bundleDir, "combined.patch");
      if (NodeFS.existsSync(combinedPatchPath)) {
        if (!NodeFS.statSync(combinedPatchPath).isFile()) {
          throw new Error(
            `Invalid combined.patch in bundle: not a regular file (${combinedPatchPath})`,
          );
        }
        const actualCombinedPatchSha = sha256FileSync(combinedPatchPath);
        if (
          typeof proof.combinedPatchSha256 !== "string" ||
          !SHA256_HEX_PATTERN.test(proof.combinedPatchSha256.trim()) ||
          proof.combinedPatchSha256.trim().toLowerCase() !== actualCombinedPatchSha
        ) {
          throw new Error(
            `proof.json combinedPatchSha256 mismatch: expected ${actualCombinedPatchSha}, got ${String(proof.combinedPatchSha256)}`,
          );
        }
        verifiedCombinedPatchSha256 = actualCombinedPatchSha;
      }
    }
    verifiedProof = {
      path: proofPath,
      schemaVersion: proof.schemaVersion ?? null,
      upstreamCommit: proof.upstreamCommit,
      manifestSha256: proof.manifestSha256.trim().toLowerCase(),
      syncReportSha256: verifiedSyncReportSha256,
      combinedPatchSha256: verifiedCombinedPatchSha256,
      distFileCount: proof.distFileCount,
      requiredFeatureCount: proof.requiredFeatureIds.length,
    };
  }

  return {
    verified: true,
    unbundledDist: false,
    distDir,
    bundleDir,
    distFileCount: distManifestMap.size,
    distTotalBytes,
    verifiedExtraManifestEntries,
    distManifestMap,
    manifestSha256,
    syncReport: {
      path: syncReportPath,
      overallStatus: syncReport.overallStatus,
      generatedAt: syncReport.generatedAt ?? null,
      upstreamCommit: syncReport.upstreamBase.commit,
      includedFeatureIds: [...includedIds],
      requiredFeatureCount: targetEntry.requiredFeatureIds.length,
    },
    proof: verifiedProof,
  };
}

export function defaultListProcesses() {
  const res = NodeChildProcess.spawnSync("ps", ["-axo", "pid=,ppid=,args="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(
      `Failed to inspect running processes via ps: ${(res.stderr || "").trim() || `exit ${res.status}`}`,
    );
  }
  const allProcs = [];
  const ppidByPid = new Map();
  for (const rawLine of (res.stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    allProcs.push({ pid, ppid, command: match[3] });
    ppidByPid.set(pid, ppid);
  }

  const ancestorPids = new Set();
  const markAncestors = (startPid) => {
    let cursor = startPid;
    while (Number.isInteger(cursor) && cursor > 0 && !ancestorPids.has(cursor)) {
      ancestorPids.add(cursor);
      const parent = ppidByPid.get(cursor);
      if (parent === undefined || parent <= 0 || parent === cursor) {
        break;
      }
      cursor = parent;
    }
  };
  markAncestors(process.pid);
  if (Number.isInteger(process.ppid) && process.ppid > 0) {
    markAncestors(process.ppid);
  }

  const procs = [];
  for (const proc of allProcs) {
    if (ancestorPids.has(proc.pid)) continue;
    procs.push(proc);
  }
  return procs;
}

export function inspectRunningProcesses({ appPath, asarPath }, deps = {}) {
  const listProcesses = deps.listProcesses || defaultListProcesses;
  const processes = listProcesses();
  const needles = new Set();

  if (appPath) {
    const resolvedApp = NodePath.resolve(appPath);
    const realApp = resolveRealPathOrAbs(appPath);
    needles.add(`${resolvedApp}/Contents/`);
    needles.add(`${realApp}/Contents/`);
  } else if (asarPath) {
    const resolvedAsar = NodePath.resolve(asarPath);
    const realAsar = resolveRealPathOrAbs(asarPath);
    needles.add(resolvedAsar);
    needles.add(realAsar);
  }

  const needleList = [...needles];
  const matched = [];
  for (const proc of processes) {
    if (!proc || typeof proc.command !== "string") continue;
    if (needleList.some((needle) => proc.command.includes(needle))) {
      matched.push({ pid: proc.pid, command: proc.command });
    }
  }

  return {
    running: matched.length > 0,
    needles: needleList,
    matches: matched,
  };
}

function findNearestExistingDir(targetPath) {
  let cursor = NodePath.resolve(targetPath);
  while (true) {
    if (NodeFS.existsSync(cursor)) {
      const stat = NodeFS.statSync(cursor);
      return stat.isDirectory() ? cursor : NodePath.dirname(cursor);
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Unable to find an existing ancestor directory for "${targetPath}"`);
    }
    cursor = parent;
  }
}

export function checkDiskSpace({ paths, requiredBytes, deps = {} }) {
  const statfsSync = deps.statfsSync || NodeFS.statfsSync;
  const checkedPaths = [];
  const seenDirs = new Set();

  for (const rawPath of paths) {
    if (!rawPath) continue;
    const existingDir = findNearestExistingDir(rawPath);
    if (seenDirs.has(existingDir)) continue;
    seenDirs.add(existingDir);

    const stats = statfsSync(existingDir);
    const bsize = Number(stats.bsize);
    const bavail = Number(stats.bavail);
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail) || bsize <= 0 || bavail < 0) {
      throw new Error(`Invalid filesystem stats returned for "${existingDir}"`);
    }
    const freeBytes = bsize * bavail;
    checkedPaths.push({
      path: existingDir,
      freeBytes,
      requiredBytes,
      ok: freeBytes >= requiredBytes,
    });
  }

  const failing = checkedPaths.filter((entry) => !entry.ok);
  return {
    ok: failing.length === 0,
    requiredBytes,
    locations: checkedPaths,
    reason:
      failing.length > 0
        ? `Insufficient free disk space at "${failing[0].path}": free ${formatBytes(failing[0].freeBytes)} (${failing[0].freeBytes} B) < required ${formatBytes(requiredBytes)} (${requiredBytes} B)`
        : null,
  };
}

export function defaultInspectSignature(appPath, _asarPath) {
  const osType = NodeOS.type();
  const platform = osType === "Darwin" ? "darwin" : osType.toLowerCase();
  if (platform !== "darwin") {
    return {
      platform,
      checked: false,
      status: "unsupported_platform",
      valid: null,
      identifier: null,
      teamIdentifier: null,
      authorities: [],
      details: "macOS codesign verification is only available on darwin",
    };
  }
  if (!appPath || !NodeFS.existsSync(appPath)) {
    return {
      platform: "darwin",
      checked: false,
      status: "no_app_bundle",
      valid: null,
      identifier: null,
      teamIdentifier: null,
      authorities: [],
      details: "No .app bundle path available for codesign inspection",
    };
  }

  const verifyRes = NodeChildProcess.spawnSync(
    "codesign",
    ["--verify", "--deep", "--strict", appPath],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const displayRes = NodeChildProcess.spawnSync("codesign", ["-dvv", appPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const displayText = `${displayRes.stdout ?? ""}\n${displayRes.stderr ?? ""}`;
  const authorities = [];
  let identifier = null;
  let teamIdentifier = null;
  for (const line of displayText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("Identifier=")) {
      identifier = trimmed.slice("Identifier=".length).trim();
    } else if (trimmed.startsWith("TeamIdentifier=")) {
      teamIdentifier = trimmed.slice("TeamIdentifier=".length).trim();
    } else if (trimmed.startsWith("Authority=")) {
      authorities.push(trimmed.slice("Authority=".length).trim());
    }
  }

  const valid = verifyRes.status === 0;
  return {
    platform: "darwin",
    checked: true,
    status: valid ? "valid" : "invalid",
    valid,
    identifier,
    teamIdentifier,
    authorities,
    details:
      (verifyRes.stderr || verifyRes.stdout || "").trim() ||
      (valid ? "valid on disk" : "verification failed"),
  };
}

export function buildSignatureImpactReport(signatureInfo, { mode = "apply" } = {}) {
  const isRestore = mode === "restore";
  return {
    mode,
    willInvalidateSignature: !isRestore,
    reSignedByTool: false,
    before: signatureInfo,
    impacts: isRestore
      ? [
          "Restoring the original official app.asar from `.k3-backups` returns the archive bytes to the exact official release state.",
          "If no other files inside the `.app` bundle were altered, the original macOS bundle code signature is restored.",
          "Run `codesign --verify --deep --strict <app>` on macOS after restore to verify bundle signature health.",
        ]
      : [
          "Modifying `Contents/Resources/app.asar` invalidates the macOS `.app` bundle code signature (this tool does NOT silently re-sign or suppress signature invalidation).",
          "`codesign --verify --deep --strict` will fail while the K3 Web patch is applied.",
          "In-place auto-updater signature checks may fail until `--restore` is run or an official DMG is reinstalled.",
          "Restricted macOS entitlements (e.g., Touch ID / Passkey Keychain access groups, Gatekeeper/TCC trust prompts) may be affected.",
        ],
    restorationNote:
      "Run `./scripts/k3/k3 recover --restore` to restore the original official `app.asar` byte-for-byte from `.k3-backups`.",
    dbCompatibilityNote:
      "T3 Code v0.1.18 applies forward database schema migrations; do NOT downgrade `~/.t3` data from v0.1.18 back to v0.1.16 without a separate DB backup.",
  };
}

function collectAsarTreeFileEntries(node, currentRel, outMap) {
  if (!isPlainObject(node)) return;
  if ("files" in node && isPlainObject(node.files)) {
    const names = Object.keys(node.files).sort(compareCodepoints);
    for (const name of names) {
      const childRel = currentRel ? `${currentRel}/${name}` : name;
      collectAsarTreeFileEntries(node.files[name], childRel, outMap);
    }
    return;
  }
  if ("link" in node) return;
  outMap.set(currentRel, node);
}

function resolveUnpackedAsarPath(asarPath, virtualPath) {
  const unpackedRoot = NodePath.resolve(`${asarPath}.unpacked`);
  const target = NodePath.resolve(unpackedRoot, ...virtualPath.split("/"));
  if (target !== unpackedRoot && !target.startsWith(`${unpackedRoot}${NodePath.sep}`)) {
    throw new Error(`Unpacked ASAR path "${virtualPath}" escapes "${unpackedRoot}"`);
  }
  return target;
}

function sha256FdSliceSync(fd, position, size, chunkBuf, label) {
  const hash = NodeCrypto.createHash("sha256");
  let remaining = size;
  let cursor = position;
  while (remaining > 0) {
    const toRead = Math.min(remaining, chunkBuf.length);
    let got = 0;
    while (got < toRead) {
      const bytesRead = NodeFS.readSync(fd, chunkBuf, got, toRead - got, cursor + got);
      if (bytesRead === 0) {
        throw new Error(
          `Unexpected EOF while hashing ${label}: expected ${size} bytes, short by ${remaining - got}`,
        );
      }
      got += bytesRead;
    }
    hash.update(got === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, got));
    cursor += got;
    remaining -= got;
  }
  return hash.digest("hex");
}

export function verifyAsarMatchesManifest({ asarPath, clientPrefix, distManifestMap }) {
  const normalizedPrefix = normalizeVirtualPath(clientPrefix);
  const { header, dataOffset, archiveSize } = readAsarHeader(asarPath);
  const clientNode = getHeaderEntry(header, normalizedPrefix);
  if (!isPlainObject(clientNode) || !isPlainObject(clientNode.files)) {
    return {
      matched: false,
      verifiedFileCount: 0,
      expectedFileCount: distManifestMap.size,
      missingFiles: [...distManifestMap.keys()],
      extraFiles: [],
      mismatchedFiles: [],
      summary: `Client prefix "${normalizedPrefix}" missing or not a directory in ASAR`,
    };
  }

  const actualEntryMap = new Map();
  collectAsarTreeFileEntries(clientNode, "", actualEntryMap);

  const missingFiles = [];
  const extraFiles = [];
  const mismatchedFiles = [];

  for (const expectedRel of distManifestMap.keys()) {
    if (!actualEntryMap.has(expectedRel)) {
      missingFiles.push(expectedRel);
    }
  }
  for (const actualRel of actualEntryMap.keys()) {
    if (!distManifestMap.has(actualRel)) {
      extraFiles.push(actualRel);
    }
  }

  if (missingFiles.length === 0 && extraFiles.length === 0) {
    const emptySha256 = sha256Buffer(Buffer.alloc(0));
    const chunkBuf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let fd = -1;
    try {
      fd = NodeFS.openSync(asarPath, "r");
      for (const [relPath, expectedSha] of distManifestMap.entries()) {
        const entry = actualEntryMap.get(relPath);
        const virtualPath = `${normalizedPrefix}/${relPath}`;
        let actualSha;
        if (entry.unpacked === true) {
          const unpackedFilePath = resolveUnpackedAsarPath(asarPath, virtualPath);
          actualSha = sha256FileSync(unpackedFilePath);
        } else if (entry.size === 0) {
          actualSha = emptySha256;
        } else {
          const absOffset = dataOffset + Number(entry.offset);
          if (absOffset + entry.size > archiveSize) {
            throw new Error(
              `ASAR file "${virtualPath}" extends beyond archive size (${absOffset + entry.size} > ${archiveSize})`,
            );
          }
          actualSha = sha256FdSliceSync(
            fd,
            absOffset,
            entry.size,
            chunkBuf,
            `ASAR file "${virtualPath}"`,
          );
        }
        if (actualSha !== expectedSha) {
          mismatchedFiles.push({ path: relPath, expectedSha, actualSha });
        }
      }
    } finally {
      if (fd !== -1) {
        NodeFS.closeSync(fd);
      }
    }
  }

  const matched =
    missingFiles.length === 0 && extraFiles.length === 0 && mismatchedFiles.length === 0;
  let summary = `Verified ${distManifestMap.size} client file(s) in ASAR`;
  if (!matched) {
    const parts = [];
    if (missingFiles.length > 0) parts.push(`${missingFiles.length} missing`);
    if (extraFiles.length > 0) parts.push(`${extraFiles.length} extra`);
    if (mismatchedFiles.length > 0) parts.push(`${mismatchedFiles.length} checksum mismatch(es)`);
    summary = `ASAR client content mismatch (${parts.join(", ")})`;
  }

  return {
    matched,
    verifiedFileCount: matched ? distManifestMap.size : 0,
    expectedFileCount: distManifestMap.size,
    actualFileCount: actualEntryMap.size,
    missingFiles,
    extraFiles,
    mismatchedFiles,
    summary,
  };
}

function listMatchingFilesSafe(dirPath, predicate) {
  try {
    if (!NodeFS.existsSync(dirPath) || !NodeFS.statSync(dirPath).isDirectory()) {
      return [];
    }
    return NodeFS.readdirSync(dirPath)
      .filter((name) => predicate(name))
      .sort(compareCodepoints)
      .map((name) => NodePath.join(dirPath, name));
  } catch {
    return [];
  }
}

function defaultGetGitRemoteOrigin(checkoutPath) {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-C", checkoutPath, "remote", "get-url", "origin"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (res.status !== 0) {
    return {
      ok: false,
      remoteUrl: null,
      error: (res.stderr || "").trim() || `git remote get-url origin failed (exit ${res.status})`,
    };
  }
  return {
    ok: true,
    remoteUrl: (res.stdout || "").trim(),
    error: null,
  };
}

export function validateK3CodeCheckout(
  checkoutPath,
  { allowUnverifiedCheckout = false, deps = {} } = {},
) {
  const resolved = NodePath.resolve(checkoutPath);
  if (!NodeFS.existsSync(resolved) || !NodeFS.statSync(resolved).isDirectory()) {
    return {
      ok: false,
      checkoutPath: resolved,
      reason: `K3 Code checkout directory does not exist or is not a directory: ${resolved}`,
    };
  }

  const realCheckout = NodeFS.realpathSync(resolved);
  const realPrefix = realCheckout.endsWith(NodePath.sep)
    ? realCheckout
    : `${realCheckout}${NodePath.sep}`;

  const gitMarkerPath = NodePath.join(realCheckout, ".git");
  if (!NodeFS.existsSync(gitMarkerPath)) {
    return {
      ok: false,
      checkoutPath: realCheckout,
      reason: `K3 Code checkout "${realCheckout}" is not a git repository (.git missing)`,
    };
  }

  const installScriptPath = NodePath.join(realCheckout, "install.sh");
  if (!NodeFS.existsSync(installScriptPath)) {
    return {
      ok: false,
      checkoutPath: realCheckout,
      reason: `Trusted K3 Code checkout "${realCheckout}" is missing ./install.sh`,
    };
  }

  const realInstallScript = NodeFS.realpathSync(installScriptPath);
  if (realInstallScript !== realCheckout && !realInstallScript.startsWith(realPrefix)) {
    return {
      ok: false,
      checkoutPath: realCheckout,
      reason: `./install.sh inside "${realCheckout}" resolves outside checkout root ("${realInstallScript}")`,
    };
  }

  const installStat = NodeFS.statSync(realInstallScript);
  if (!installStat.isFile()) {
    return {
      ok: false,
      checkoutPath: realCheckout,
      reason: `./install.sh inside "${realCheckout}" is not a regular file`,
    };
  }
  if ((installStat.mode & 0o111) === 0) {
    return {
      ok: false,
      checkoutPath: realCheckout,
      reason: `./install.sh inside "${realCheckout}" is not executable`,
    };
  }

  const getGitRemoteOrigin = deps.getGitRemoteOrigin || defaultGetGitRemoteOrigin;
  const remoteRes = getGitRemoteOrigin(realCheckout);
  if (!allowUnverifiedCheckout) {
    if (!remoteRes.ok || !remoteRes.remoteUrl) {
      return {
        ok: false,
        checkoutPath: realCheckout,
        reason: `Unable to verify git origin remote for K3 Code checkout "${realCheckout}": ${remoteRes.error || "no origin remote"}`,
      };
    }
    if (!TRUSTED_K3_CODE_REMOTE_PATTERN.test(remoteRes.remoteUrl)) {
      return {
        ok: false,
        checkoutPath: realCheckout,
        remoteUrl: remoteRes.remoteUrl,
        reason: `Untrusted K3 Code checkout remote "${remoteRes.remoteUrl}" (expected Keita-0025/k3-code)`,
      };
    }
  }

  return {
    ok: true,
    checkoutPath: realCheckout,
    installScriptPath: realInstallScript,
    remoteUrl: remoteRes.remoteUrl ?? null,
    verifiedRemote: Boolean(
      remoteRes.remoteUrl && TRUSTED_K3_CODE_REMOTE_PATTERN.test(remoteRes.remoteUrl),
    ),
  };
}

export function inspectK3Code({
  k3AppPath = DEFAULT_K3_APP_PATH,
  k3CodeCheckout,
  k3CodeReinstall = false,
  allowUnverifiedCheckout = false,
  skipK3Code = false,
  deps = {},
}) {
  if (skipK3Code) {
    return {
      ok: true,
      skipped: true,
      action: "skipped",
      appPath: NodePath.resolve(k3AppPath),
      installed: null,
      healthy: null,
      running: null,
      resident: null,
      bundleInfo: null,
      configPaths: [],
      launchAgents: [],
      checkout: null,
      reason: "Skipped via --skip-k3-code",
    };
  }

  const resolvedK3App = NodePath.resolve(k3AppPath);
  const homeDir = deps.homeDir || NodeOS.homedir();

  // 1. Inspect K3 Code.app existence, Info.plist & executable
  const installed =
    NodeFS.existsSync(resolvedK3App) && NodeFS.statSync(resolvedK3App).isDirectory();
  let plistInfo = { exists: false, plistPath: null, parsed: null };
  let executablePath = null;
  let executableHealthy = false;
  let healthIssues = [];

  if (!installed) {
    healthIssues.push(`K3 Code.app not found at "${resolvedK3App}"`);
  } else {
    try {
      plistInfo = readAppInfoPlist(resolvedK3App);
    } catch (error) {
      healthIssues.push(
        `Failed to parse K3 Code Info.plist: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!plistInfo.exists || !plistInfo.parsed) {
      healthIssues.push("Contents/Info.plist missing or unreadable");
    } else {
      if (!plistInfo.parsed.CFBundleIdentifier) {
        healthIssues.push("Contents/Info.plist missing CFBundleIdentifier");
      }
      const execName = plistInfo.parsed.CFBundleExecutable;
      if (!execName) {
        healthIssues.push("Contents/Info.plist missing CFBundleExecutable");
      } else if (
        execName.includes("/") ||
        execName.includes("\\") ||
        execName === "." ||
        execName === ".."
      ) {
        healthIssues.push(`Invalid CFBundleExecutable "${execName}"`);
      } else {
        executablePath = NodePath.join(resolvedK3App, "Contents", "MacOS", execName);
        if (!NodeFS.existsSync(executablePath)) {
          healthIssues.push(`Executable missing at "${executablePath}"`);
        } else {
          const stat = NodeFS.statSync(executablePath);
          if (!stat.isFile() || (stat.mode & 0o111) === 0) {
            healthIssues.push(`Executable "${executablePath}" is not an executable regular file`);
          } else {
            executableHealthy = true;
          }
        }
      }
    }
  }

  const healthy = installed && healthIssues.length === 0 && executableHealthy;

  // 2. Inspect theme & config state (read-only)
  const configPaths = [
    ...listMatchingFilesSafe(NodePath.join(homeDir, ".config", "k3-code"), () => true),
    ...listMatchingFilesSafe(
      NodePath.join(homeDir, ".local", "state", "keta", "k3-code"),
      () => true,
    ),
    ...listMatchingFilesSafe(NodePath.join(homeDir, "Library", "Preferences"), (name) =>
      /k3/i.test(name),
    ),
  ];
  let detectedTheme = null;
  for (const cfgPath of configPaths) {
    if (!cfgPath.endsWith(".json")) continue;
    try {
      const stat = NodeFS.statSync(cfgPath);
      if (!stat.isFile() || stat.size > 64 * 1024) continue;
      const parsedCfg = JSON.parse(NodeFS.readFileSync(cfgPath, "utf8"));
      if (
        isPlainObject(parsedCfg) &&
        typeof parsedCfg.theme === "string" &&
        parsedCfg.theme.trim().length > 0 &&
        parsedCfg.theme.length <= 100
      ) {
        detectedTheme = parsedCfg.theme.trim();
        break;
      }
    } catch {
      // Ignore unreadable or non-JSON config files.
    }
  }

  // 3. Inspect resident / running status
  const procCheck = inspectRunningProcesses({ appPath: resolvedK3App }, deps);
  const launchAgents = listMatchingFilesSafe(
    NodePath.join(homeDir, "Library", "LaunchAgents"),
    (name) => /k3/i.test(name) && name.endsWith(".plist"),
  );
  const running = procCheck.running;
  const resident = running || launchAgents.length > 0;

  // 4. Validate --k3-code-checkout strictly in preflight if provided!
  let checkoutValidation = null;
  if (k3CodeCheckout) {
    checkoutValidation = validateK3CodeCheckout(k3CodeCheckout, {
      allowUnverifiedCheckout: Boolean(allowUnverifiedCheckout || deps.allowUnverifiedCheckout),
      deps,
    });
    if (!checkoutValidation.ok) {
      return {
        ok: false,
        failedGate: "k3_code_checkout",
        action: "checkout_invalid",
        appPath: resolvedK3App,
        installed,
        healthy,
        healthIssues,
        running,
        resident,
        runningProcesses: procCheck.matches,
        launchAgents,
        bundleInfo: plistInfo.parsed
          ? {
              bundleIdentifier: plistInfo.parsed.CFBundleIdentifier,
              shortVersion: plistInfo.parsed.CFBundleShortVersionString,
              bundleVersion: plistInfo.parsed.CFBundleVersion,
              executable: plistInfo.parsed.CFBundleExecutable,
              executablePath,
            }
          : null,
        configPaths,
        theme: detectedTheme,
        checkout: checkoutValidation,
        reason: checkoutValidation.reason,
      };
    }
  }

  // 5. Decide K3 Code action (NEVER disrupt a running K3 Code!)
  let ok = true;
  let failedGate = null;
  let action = "already_installed";
  let reason = "";

  if (k3CodeReinstall && running) {
    ok = false;
    failedGate = "k3_code_running";
    action = "refused_running";
    reason = `Refusing --k3-code-reinstall while K3 Code is running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}). Quit K3 Code manually first.`;
  } else if (healthy && running) {
    action = "skipped_running";
    reason = `K3 Code is installed, healthy, and currently running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}); skipping reinstall to avoid disrupting resident app.`;
  } else if (healthy && !k3CodeReinstall) {
    action = "already_installed";
    reason = `K3 Code is already installed and healthy at "${resolvedK3App}"; skipping unnecessary reinstall.`;
  } else if (running) {
    ok = false;
    failedGate = "k3_code_running";
    action = "refused_running";
    reason = `K3 Code appears unhealthy while running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}); quit K3 Code manually before reinstalling.`;
  } else if (k3CodeCheckout) {
    action = "would_install";
    reason = k3CodeReinstall
      ? `Will reinstall K3 Code using trusted checkout "${checkoutValidation.checkoutPath}" (--k3-code-reinstall).`
      : `K3 Code is missing or unhealthy; will install using trusted checkout "${checkoutValidation.checkoutPath}".`;
  } else if (k3CodeReinstall) {
    ok = false;
    failedGate = "k3_code_checkout_required";
    action = "needs_k3_checkout";
    reason =
      "--k3-code-reinstall requires --k3-code-checkout <path> pointing to a trusted Keita-0025/k3-code checkout.";
  } else {
    action = "needs_k3_checkout";
    reason = `K3 Code is missing or unhealthy at "${resolvedK3App}" and no --k3-code-checkout was provided (T3 Web recovery is unaffected).`;
  }

  return {
    ok,
    failedGate,
    skipped: false,
    action,
    appPath: resolvedK3App,
    installed,
    healthy,
    healthIssues,
    running,
    resident,
    runningProcesses: procCheck.matches,
    launchAgents,
    bundleInfo: plistInfo.parsed
      ? {
          bundleIdentifier: plistInfo.parsed.CFBundleIdentifier,
          shortVersion: plistInfo.parsed.CFBundleShortVersionString,
          bundleVersion: plistInfo.parsed.CFBundleVersion,
          executable: plistInfo.parsed.CFBundleExecutable,
          executablePath,
        }
      : null,
    configPaths,
    theme: detectedTheme,
    checkout: checkoutValidation,
    reason,
  };
}

export function runK3CodeInstall(checkoutPath, deps = {}) {
  const execInstall =
    deps.runK3Install ||
    ((cwd) => {
      const res = NodeChildProcess.spawnSync("./install.sh", [], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        ok: res.status === 0,
        status: res.status,
        stdout: (res.stdout ?? "").trim(),
        stderr: (res.stderr ?? "").trim(),
      };
    });

  return execInstall(checkoutPath);
}

function inspectRestoreBackupCandidate({ asarPath, backupDir, backupFile }) {
  const resolvedAsarPath = NodePath.resolve(asarPath);
  const resolvedBackupDir = resolveBackupDir(resolvedAsarPath, backupDir);
  const latestJsonPath = NodePath.join(resolvedBackupDir, "latest.json");

  let selectedBackupPath = null;
  let selectionMethod = null;
  let currentMeta = null;

  if (backupFile) {
    selectedBackupPath = NodePath.isAbsolute(backupFile)
      ? backupFile
      : NodePath.resolve(backupFile);
    if (!NodeFS.existsSync(selectedBackupPath)) {
      const insideBackupDir = NodePath.join(resolvedBackupDir, backupFile);
      if (NodeFS.existsSync(insideBackupDir)) {
        selectedBackupPath = insideBackupDir;
      }
    }
    selectionMethod = "explicit-backup-file";
  }

  if (!selectedBackupPath && NodeFS.existsSync(resolvedAsarPath)) {
    try {
      const parsedMeta = readAppMetadata(resolvedAsarPath);
      if (
        typeof parsedMeta?.version === "string" &&
        parsedMeta.version.trim().length > 0 &&
        typeof parsedMeta?.t3codeCommitHash === "string" &&
        parsedMeta.t3codeCommitHash.trim().length > 0
      ) {
        currentMeta = parsedMeta;
      }
    } catch {
      // Current app.asar is corrupted or unreadable; allow fallback to latest.json below.
      currentMeta = null;
    }

    if (currentMeta) {
      const matchingFilename = getBackupFilename(currentMeta.version, currentMeta.t3codeCommitHash);
      const matchingPath = NodePath.join(resolvedBackupDir, matchingFilename);
      if (!NodeFS.existsSync(matchingPath)) {
        throw new Error(
          `No matching original backup "${matchingFilename}" found in "${resolvedBackupDir}" for installed app.asar (${currentMeta.version}@${currentMeta.t3codeCommitHash}); refusing to fall back to latest.json to prevent cross-version overwrite. Pass --backup-file explicitly to override.`,
        );
      }
      selectedBackupPath = matchingPath;
      selectionMethod = "version-commit-match";
    }
  }

  if (!selectedBackupPath && NodeFS.existsSync(latestJsonPath)) {
    const latest = JSON.parse(NodeFS.readFileSync(latestJsonPath, "utf8"));
    if (typeof latest.backupFile === "string" && latest.backupFile.length > 0) {
      const candidateName = latest.backupFile;
      if (
        NodePath.isAbsolute(candidateName) ||
        candidateName.includes("/") ||
        candidateName.includes("\\") ||
        candidateName === "." ||
        candidateName === ".." ||
        NodePath.basename(candidateName) !== candidateName
      ) {
        throw new Error(`Invalid backupFile "${candidateName}" in "${latestJsonPath}"`);
      }
      const candidatePath = NodePath.resolve(resolvedBackupDir, candidateName);
      if (NodeFS.existsSync(candidatePath)) {
        const realBackupDir = NodeFS.realpathSync(resolvedBackupDir);
        const realBackupPrefix = realBackupDir.endsWith(NodePath.sep)
          ? realBackupDir
          : `${realBackupDir}${NodePath.sep}`;
        const realCandidate = NodeFS.realpathSync(candidatePath);
        if (!realCandidate.startsWith(realBackupPrefix)) {
          throw new Error(
            `Invalid backupFile "${candidateName}" in "${latestJsonPath}": symlink resolves outside "${realBackupDir}"`,
          );
        }
      }
      selectedBackupPath = candidatePath;
      selectionMethod = "latest-json";
    }
  }

  if (!selectedBackupPath || !NodeFS.existsSync(selectedBackupPath)) {
    throw new Error(
      `No matching original backup found to restore "${resolvedAsarPath}" (checked "${resolvedBackupDir}")`,
    );
  }

  const headerInfo = readAsarHeader(selectedBackupPath);
  const meta = readAppMetadata(selectedBackupPath);
  if (
    selectionMethod === "version-commit-match" &&
    currentMeta &&
    (meta.version !== currentMeta.version ||
      !commitsMatch(meta.t3codeCommitHash, currentMeta.t3codeCommitHash))
  ) {
    throw new Error(
      `Matching backup "${selectedBackupPath}" metadata mismatch: expected ${currentMeta.version}@${currentMeta.t3codeCommitHash}, got ${meta.version || "(missing)"}@${meta.t3codeCommitHash || "(missing)"}`,
    );
  }
  const sha256 = sha256FileSync(selectedBackupPath);

  return {
    backupPath: selectedBackupPath,
    backupDir: resolvedBackupDir,
    selectionMethod,
    version: meta.version,
    t3codeCommitHash: meta.t3codeCommitHash,
    archiveBytes: headerInfo.archiveSize,
    sha256,
  };
}

export function runRecoverCommand(rawOptions = {}, _deps = {}) {
  const options = {
    appPath: rawOptions.appPath ?? DEFAULT_APP_PATH,
    appPathExplicit: Boolean(rawOptions.appPathExplicit),
    asarPath: rawOptions.asarPath,
    bundlePath: rawOptions.bundlePath,
    distPath: rawOptions.distPath,
    allowUnbundledDist: Boolean(rawOptions.allowUnbundledDist),
    targetRef: rawOptions.targetRef,
    targetsPath: rawOptions.targetsPath ?? DEFAULT_TARGETS_PATH,
    backupDir: rawOptions.backupDir,
    backupFile: rawOptions.backupFile,
    clientPrefix: rawOptions.clientPrefix ?? DEFAULT_CLIENT_PREFIX,
    dryRun: Boolean(rawOptions.dryRun),
    restore: Boolean(rawOptions.restore),
    preflightOnly: Boolean(rawOptions.preflightOnly),
    k3AppPath: rawOptions.k3AppPath ?? DEFAULT_K3_APP_PATH,
    k3CodeCheckout: rawOptions.k3CodeCheckout,
    k3CodeReinstall: Boolean(rawOptions.k3CodeReinstall),
    allowUnverifiedK3Checkout: Boolean(rawOptions.allowUnverifiedK3Checkout),
    skipK3Code: Boolean(rawOptions.skipK3Code),
    json: Boolean(rawOptions.json),
  };

  const minFreeMarginBytes =
    typeof _deps.minFreeMarginBytes === "number"
      ? _deps.minFreeMarginBytes
      : DEFAULT_MIN_FREE_MARGIN_BYTES;

  const inspectSignature = _deps.inspectSignature || defaultInspectSignature;
  const asarPath = resolveAsarPath({
    appPath: options.appPath,
    asarPath: options.asarPath,
  });
  const effectiveAppPath = options.asarPath
    ? options.appPathExplicit
      ? NodePath.resolve(options.appPath)
      : inferAppPathFromAsar(asarPath)
    : NodePath.resolve(options.appPath || DEFAULT_APP_PATH);
  const resolvedBackupDir = resolveBackupDir(asarPath, options.backupDir);

  if (options.restore) {
    const signatureBefore = inspectSignature(effectiveAppPath, asarPath);
    const signatureImpact = buildSignatureImpactReport(signatureBefore, { mode: "restore" });
    let asarChanged = false;

    try {
      if (options.bundlePath || options.distPath) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "cli_options",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          signatureImpact,
          error: "--restore cannot be combined with --bundle or --dist",
        };
      }

      let procCheck;
      try {
        procCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, _deps);
      } catch (procErr) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "running_process",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          signatureImpact,
          error: procErr instanceof Error ? procErr.message : String(procErr),
        };
      }
      if (procCheck.running) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "running_process",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          runningProcesses: procCheck.matches,
          signatureImpact,
          error: `Target T3 Code app is currently running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}). Quit the app manually before running --restore.`,
        };
      }

      let writable = true;
      try {
        const asarDir = NodePath.dirname(asarPath);
        const dirToCheck = NodeFS.existsSync(asarDir) ? asarDir : findNearestExistingDir(asarDir);
        NodeFS.accessSync(dirToCheck, NodeFS.constants.W_OK);
      } catch {
        writable = false;
      }
      if (!writable && !options.preflightOnly) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "app_asar_validation",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          signatureImpact,
          error: `Target directory for app.asar is not writable: "${NodePath.dirname(asarPath)}"`,
        };
      }

      const candidate = inspectRestoreBackupCandidate({
        asarPath,
        backupDir: resolvedBackupDir,
        backupFile: options.backupFile,
      });

      let diskCheck;
      try {
        diskCheck = checkDiskSpace({
          paths: [NodePath.dirname(asarPath)],
          requiredBytes: candidate.archiveBytes + minFreeMarginBytes,
          deps: _deps,
        });
      } catch (diskErr) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "disk_space",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          backup: candidate,
          signatureImpact,
          error: diskErr instanceof Error ? diskErr.message : String(diskErr),
        };
      }
      if (!diskCheck.ok) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "disk_space",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          diskSpace: diskCheck,
          signatureImpact,
          error: diskCheck.reason,
        };
      }

      const currentMatchesBackup =
        NodeFS.existsSync(asarPath) && sha256FileSync(asarPath) === candidate.sha256;

      if (options.dryRun || options.preflightOnly) {
        return {
          ok: true,
          mode: "restore",
          status: currentMatchesBackup
            ? "already_restored"
            : options.preflightOnly
              ? "preflight_ok"
              : "dry_run_ok",
          changed: false,
          asarChanged: false,
          exitCode: 0,
          asarPath,
          appPath: effectiveAppPath,
          writable,
          backup: candidate,
          diskSpace: diskCheck,
          signatureImpact,
        };
      }

      if (currentMatchesBackup) {
        return {
          ok: true,
          mode: "restore",
          status: "already_restored",
          changed: false,
          asarChanged: false,
          exitCode: 0,
          asarPath,
          appPath: effectiveAppPath,
          backup: candidate,
          diskSpace: diskCheck,
          signatureImpact,
        };
      }

      // Re-check running processes immediately before modifying app.asar
      let preRestoreProcCheck;
      try {
        preRestoreProcCheck = inspectRunningProcesses(
          { appPath: effectiveAppPath, asarPath },
          _deps,
        );
      } catch (procErr) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "running_process",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          signatureImpact,
          error: procErr instanceof Error ? procErr.message : String(procErr),
        };
      }
      if (preRestoreProcCheck.running) {
        return {
          ok: false,
          mode: "restore",
          status: "preflight_failed",
          failedGate: "running_process",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          runningProcesses: preRestoreProcCheck.matches,
          signatureImpact,
          error: `Target T3 Code app started running before restore (PIDs: ${preRestoreProcCheck.matches.map((m) => m.pid).join(", ")}). Quit the app manually before running --restore.`,
        };
      }

      const restored = restoreAsarFromBackup({
        asarPath,
        backupDir: resolvedBackupDir,
        backupFile: candidate.backupPath,
        dryRun: false,
      });
      asarChanged = true;

      const postRestoreSha256 = sha256FileSync(asarPath);
      if (postRestoreSha256 !== candidate.sha256) {
        throw new Error(
          `Post-restore verification failed: expected SHA-256 ${candidate.sha256}, got ${postRestoreSha256}`,
        );
      }

      const statePath = NodePath.join(resolvedBackupDir, RECOVER_STATE_FILENAME);
      let stateWriteWarning = null;
      let writtenStatePath = statePath;
      try {
        atomicWriteJsonSync(statePath, {
          schemaVersion: 1,
          status: "restored",
          updatedAt: new Date().toISOString(),
          asarPath,
          restoredFrom: restored.backupPath,
          restoredSha256: postRestoreSha256,
          version: restored.version,
          t3codeCommitHash: restored.t3codeCommitHash,
        });
      } catch (stateErr) {
        writtenStatePath = null;
        stateWriteWarning = `Restored app.asar successfully, but failed to write state file "${statePath}": ${stateErr instanceof Error ? stateErr.message : String(stateErr)}`;
      }

      return {
        ok: true,
        mode: "restore",
        status: "restored",
        changed: true,
        asarChanged: true,
        exitCode: 0,
        asarPath,
        appPath: effectiveAppPath,
        backup: candidate,
        restore: {
          ...restored,
          verifiedSha256: postRestoreSha256,
        },
        statePath: writtenStatePath,
        ...(stateWriteWarning ? { stateWriteWarning } : {}),
        diskSpace: diskCheck,
        signatureImpact,
      };
    } catch (error) {
      return {
        ok: false,
        mode: "restore",
        status: "failed",
        failedGate: "restore",
        changed: asarChanged,
        asarChanged,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const mode = options.preflightOnly ? "preflight" : options.dryRun ? "dry-run" : "apply";
  const signatureBefore = inspectSignature(effectiveAppPath, asarPath);
  const signatureImpact = buildSignatureImpactReport(signatureBefore, { mode });

  let preparedBundle = null;
  try {
    // Gate 1: App & ASAR validation
    if (!NodeFS.existsSync(asarPath)) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `app.asar not found at "${asarPath}"`,
      };
    }
    const asarStat = NodeFS.statSync(asarPath);
    if (!asarStat.isFile()) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `ASAR path is not a regular file: "${asarPath}"`,
      };
    }
    try {
      NodeFS.accessSync(asarPath, NodeFS.constants.R_OK);
    } catch (error) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `app.asar is not readable ("${asarPath}"): ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    let writable = true;
    try {
      NodeFS.accessSync(NodePath.dirname(asarPath), NodeFS.constants.W_OK);
      NodeFS.accessSync(findNearestExistingDir(resolvedBackupDir), NodeFS.constants.W_OK);
    } catch {
      writable = false;
    }
    if (!writable && !options.preflightOnly) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `Target directory for app.asar or backup directory is not writable: "${asarPath}"`,
      };
    }

    let asarHeaderInfo;
    let appMetadata;
    try {
      asarHeaderInfo = readAsarHeader(asarPath);
      appMetadata = readAppMetadata(asarPath);
    } catch (error) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `Invalid app.asar archive: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (!appMetadata.version) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `package.json inside "${asarPath}" is missing "version"`,
      };
    }
    if (!COMMIT_HASH_PATTERN.test(appMetadata.t3codeCommitHash)) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `package.json inside "${asarPath}" has missing or invalid "t3codeCommitHash" ("${appMetadata.t3codeCommitHash}")`,
      };
    }

    const normalizedPrefix = normalizeVirtualPath(options.clientPrefix);
    const clientNode = getHeaderEntry(asarHeaderInfo.header, normalizedPrefix);
    if (!isPlainObject(clientNode) || !isPlainObject(clientNode.files)) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `Client prefix "${normalizedPrefix}" not found as a directory in "${asarPath}"`,
      };
    }

    // Check Info.plist if .app/Contents/Info.plist exists
    let infoPlistCheck = { exists: false, plistPath: null, shortVersion: null };
    try {
      const plist = readAppInfoPlist(effectiveAppPath);
      if (plist.exists) {
        const shortVersion = plist.parsed?.CFBundleShortVersionString ?? null;
        infoPlistCheck = {
          exists: true,
          plistPath: plist.plistPath,
          shortVersion,
          bundleVersion: plist.parsed?.CFBundleVersion ?? null,
          bundleIdentifier: plist.parsed?.CFBundleIdentifier ?? null,
        };
        if (!shortVersion || shortVersion !== appMetadata.version) {
          return {
            ok: false,
            mode,
            status: "preflight_failed",
            failedGate: "info_plist_version_mismatch",
            changed: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            appMetadata: {
              version: appMetadata.version,
              t3codeCommitHash: appMetadata.t3codeCommitHash,
            },
            infoPlist: infoPlistCheck,
            signatureImpact,
            error: `Info.plist CFBundleShortVersionString ("${shortVersion || "missing"}") does not match app.asar package.json version ("${appMetadata.version}")`,
          };
        }
      }
    } catch (error) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "info_plist_version_mismatch",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: `Failed to validate Info.plist: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Gate 2: Target & Official Commit Alignment
    let registry;
    try {
      registry = loadTargetsRegistry(options.targetsPath);
    } catch (error) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "targets_registry",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        signatureImpact,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const targetMatch = resolveTargetEntry(registry, {
      targetRef: options.targetRef,
      t3codeCommitHash: appMetadata.t3codeCommitHash,
      version: appMetadata.version,
    });
    if (!targetMatch.ok) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "target_alignment",
        changed: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        appMetadata: {
          version: appMetadata.version,
          t3codeCommitHash: appMetadata.t3codeCommitHash,
        },
        infoPlist: infoPlistCheck,
        signatureImpact,
        error: targetMatch.reason,
      };
    }

    // Gate 3: Running Process Guard (T3 Code app)
    let procCheck;
    try {
      procCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, _deps);
    } catch (procErr) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "running_process",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        signatureImpact,
        error: procErr instanceof Error ? procErr.message : String(procErr),
      };
    }
    if (procCheck.running) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "running_process",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        runningProcesses: procCheck.matches,
        signatureImpact,
        error: `Target T3 Code app is currently running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}). Quit the app manually first before running recover.`,
      };
    }

    // Gate 4: Bundle Cryptographic Integrity & Strict Feature Completeness
    let bundleVerification = null;
    const needsBundle = Boolean(options.bundlePath || options.distPath) || !options.preflightOnly;
    if (needsBundle) {
      try {
        preparedBundle = prepareBundleSource({
          bundlePath: options.bundlePath,
          distPath: options.distPath,
          allowUnbundledDist: options.allowUnbundledDist,
          deps: _deps,
        });
        bundleVerification = verifyBundleIntegrity({
          bundleDir: preparedBundle.bundleDir,
          distDir: preparedBundle.distDir,
          targetEntry: targetMatch.target,
          appCommit: appMetadata.t3codeCommitHash,
          unbundledDist: preparedBundle.unbundledDist,
        });
      } catch (error) {
        return {
          ok: false,
          mode,
          status: "preflight_failed",
          failedGate: "bundle_integrity",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          target: { key: targetMatch.targetKey, ...targetMatch.target },
          signatureImpact,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // Gate 5: Separate App K3 Code Preflight & Checkout Trust Validation (BEFORE touching app.asar!)
    let k3Code;
    try {
      k3Code = inspectK3Code({
        k3AppPath: options.k3AppPath,
        k3CodeCheckout: options.k3CodeCheckout,
        k3CodeReinstall: options.k3CodeReinstall,
        allowUnverifiedCheckout: options.allowUnverifiedK3Checkout,
        skipK3Code: options.skipK3Code,
        deps: _deps,
      });
    } catch (k3Err) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "k3_code_preflight",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        signatureImpact,
        error: k3Err instanceof Error ? k3Err.message : String(k3Err),
      };
    }
    if (!k3Code.ok) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: k3Code.failedGate || "k3_code_preflight",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        k3Code,
        signatureImpact,
        error: k3Code.reason,
      };
    }

    // Gate 5b: Original backup integrity & idempotency check (fail-closed BEFORE dry-run/preflight return!)
    const expectedBackupFile = getBackupFilename(appMetadata.version, appMetadata.t3codeCommitHash);
    const expectedBackupPath = NodePath.join(resolvedBackupDir, expectedBackupFile);
    const existingOriginalBackupExists = NodeFS.existsSync(expectedBackupPath);
    let existingOriginalBackupValid = false;
    if (existingOriginalBackupExists) {
      try {
        readAsarHeader(expectedBackupPath);
        const backupMeta = readAppMetadata(expectedBackupPath);
        if (
          backupMeta.version !== appMetadata.version ||
          !commitsMatch(backupMeta.t3codeCommitHash, appMetadata.t3codeCommitHash)
        ) {
          return {
            ok: false,
            mode,
            status: "preflight_failed",
            failedGate: "backup_integrity",
            changed: false,
            asarChanged: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            target: { key: targetMatch.targetKey, ...targetMatch.target },
            k3Code,
            signatureImpact,
            error: `Existing original backup "${expectedBackupPath}" metadata mismatch: expected ${appMetadata.version}@${appMetadata.t3codeCommitHash}, got ${backupMeta.version || "(missing)"}@${backupMeta.t3codeCommitHash || "(missing)"}`,
          };
        }
        existingOriginalBackupValid = true;
      } catch (backupErr) {
        return {
          ok: false,
          mode,
          status: "preflight_failed",
          failedGate: "backup_integrity",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          target: { key: targetMatch.targetKey, ...targetMatch.target },
          k3Code,
          signatureImpact,
          error: `Existing original backup "${expectedBackupPath}" is corrupted or unreadable: ${backupErr instanceof Error ? backupErr.message : String(backupErr)}`,
        };
      }
    }

    let asarAlreadyMatches = false;
    let idempotencyCheck = null;
    if (bundleVerification) {
      try {
        idempotencyCheck = verifyAsarMatchesManifest({
          asarPath,
          clientPrefix: normalizedPrefix,
          distManifestMap: bundleVerification.distManifestMap,
        });
      } catch (verifyErr) {
        return {
          ok: false,
          mode,
          status: "preflight_failed",
          failedGate: "app_asar_validation",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          target: { key: targetMatch.targetKey, ...targetMatch.target },
          k3Code,
          signatureImpact,
          error: `Failed to inspect current ASAR client files: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
        };
      }
      if (idempotencyCheck.matched && !existingOriginalBackupExists) {
        return {
          ok: false,
          mode,
          status: "preflight_failed",
          failedGate: "backup_integrity",
          changed: false,
          asarChanged: false,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          target: { key: targetMatch.targetKey, ...targetMatch.target },
          idempotency: idempotencyCheck,
          k3Code,
          signatureImpact,
          error: `Installed app.asar already matches the target K3 bundle, but original backup "${expectedBackupPath}" is missing; refusing to save an already-patched app.asar as original backup`,
        };
      }
      asarAlreadyMatches = idempotencyCheck.matched && existingOriginalBackupValid;
    }

    // Gate 6: Disk Space Guard
    const origAsarSize = asarHeaderInfo.archiveSize;
    const estimatedPatchedAsarSize = bundleVerification
      ? origAsarSize + bundleVerification.distTotalBytes
      : origAsarSize;
    const requiredBytes = existingOriginalBackupValid
      ? origAsarSize + estimatedPatchedAsarSize + minFreeMarginBytes
      : 2 * origAsarSize + estimatedPatchedAsarSize + minFreeMarginBytes;
    let diskCheck;
    try {
      diskCheck = checkDiskSpace({
        paths: [NodePath.dirname(asarPath), resolvedBackupDir],
        requiredBytes,
        deps: _deps,
      });
    } catch (diskErr) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "disk_space",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        k3Code,
        signatureImpact,
        error: diskErr instanceof Error ? diskErr.message : String(diskErr),
      };
    }
    if (!diskCheck.ok) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "disk_space",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        target: { key: targetMatch.targetKey, ...targetMatch.target },
        diskSpace: diskCheck,
        k3Code,
        signatureImpact,
        error: diskCheck.reason,
      };
    }

    const bundleSummary = bundleVerification
      ? {
          mode: preparedBundle.mode,
          sourcePath: preparedBundle.sourcePath,
          verified: bundleVerification.verified,
          unbundledDist: bundleVerification.unbundledDist,
          distFileCount: bundleVerification.distFileCount,
          distTotalBytes: bundleVerification.distTotalBytes,
          manifestSha256: bundleVerification.manifestSha256,
          archiveInfo: preparedBundle.archiveInfo ?? null,
          syncReport: bundleVerification.syncReport,
          proof: bundleVerification.proof,
        }
      : null;

    const preflightSummary = {
      ok: true,
      writable,
      appMetadata: {
        version: appMetadata.version,
        t3codeCommitHash: appMetadata.t3codeCommitHash,
        archiveBytes: origAsarSize,
      },
      infoPlist: infoPlistCheck,
      target: {
        key: targetMatch.targetKey,
        matchMethod: targetMatch.matchMethod,
        version: targetMatch.target.version,
        commit: targetMatch.target.commit,
        syncMode: targetMatch.target.syncMode,
        requiredFeatureCount: targetMatch.target.requiredFeatureIds.length,
      },
      runningProcesses: procCheck.matches,
      diskSpace: diskCheck,
      existingOriginalBackup: {
        backupPath: expectedBackupPath,
        exists: existingOriginalBackupExists,
        valid: existingOriginalBackupValid,
      },
    };

    // Preflight-only or Dry-run returns now with ZERO filesystem writes
    if (options.preflightOnly || options.dryRun) {
      return {
        ok: true,
        mode,
        status: asarAlreadyMatches
          ? "already_applied"
          : options.preflightOnly
            ? "preflight_ok"
            : "dry_run_ok",
        changed: false,
        asarChanged: false,
        exitCode: 0,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        idempotency: idempotencyCheck,
        k3Code,
        signatureImpact,
      };
    }

    // Idempotent re-run: app.asar already matches target manifest AND original backup is pristine
    if (asarAlreadyMatches) {
      let k3Changed = false;
      const finalK3Code = { ...k3Code };
      if (k3Code.action === "would_install" && k3Code.checkout?.checkoutPath) {
        let k3ProcRecheck;
        try {
          k3ProcRecheck = inspectRunningProcesses({ appPath: k3Code.appPath }, _deps);
        } catch (procErr) {
          finalK3Code.action = "refused_running";
          return {
            ok: false,
            mode,
            status: "k3_code_running",
            failedGate: "k3_code_running",
            changed: false,
            asarChanged: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            preflight: preflightSummary,
            bundle: bundleSummary,
            idempotency: idempotencyCheck,
            k3Code: finalK3Code,
            signatureImpact,
            error: procErr instanceof Error ? procErr.message : String(procErr),
          };
        }
        if (k3ProcRecheck.running) {
          finalK3Code.action = "refused_running";
          finalK3Code.running = true;
          finalK3Code.runningProcesses = k3ProcRecheck.matches;
          return {
            ok: false,
            mode,
            status: "k3_code_running",
            failedGate: "k3_code_running",
            changed: false,
            asarChanged: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            preflight: preflightSummary,
            bundle: bundleSummary,
            idempotency: idempotencyCheck,
            k3Code: finalK3Code,
            signatureImpact,
            error: `K3 Code started running before ./install.sh (PIDs: ${k3ProcRecheck.matches.map((m) => m.pid).join(", ")}); refusing install to avoid disrupting resident app.`,
          };
        }

        const installRes = runK3CodeInstall(k3Code.checkout.checkoutPath, _deps);
        finalK3Code.installResult = installRes;
        if (!installRes.ok) {
          finalK3Code.action = "install_failed";
          return {
            ok: false,
            mode,
            status: "k3_code_install_failed",
            failedGate: "k3_code_install",
            changed: false,
            asarChanged: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            preflight: preflightSummary,
            bundle: bundleSummary,
            idempotency: idempotencyCheck,
            k3Code: finalK3Code,
            signatureImpact,
            error: `K3 Code ./install.sh failed (exit ${installRes.status}): ${installRes.stderr || installRes.stdout || "unknown error"}`,
          };
        }
        finalK3Code.action = "installed";
        k3Changed = true;
      }

      return {
        ok: true,
        mode,
        status: "already_applied",
        changed: k3Changed,
        asarChanged: false,
        exitCode: 0,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        idempotency: idempotencyCheck,
        backup: {
          backupDir: resolvedBackupDir,
          backupFile: expectedBackupFile,
          backupPath: expectedBackupPath,
          alreadyExists: true,
          created: false,
        },
        k3Code: finalK3Code,
        signatureImpact,
      };
    }

    let preApplyAsarSha256;
    let origAsarMode;
    try {
      preApplyAsarSha256 = sha256FileSync(asarPath);
      origAsarMode = NodeFS.statSync(asarPath).mode & 0o777;
    } catch (statErr) {
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "app_asar_validation",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        k3Code,
        signatureImpact,
        error: `Failed to read app.asar before backup: ${statErr instanceof Error ? statErr.message : String(statErr)}`,
      };
    }

    // 1. Ensure pristine original backup (NEVER overwrites an existing original backup)
    let backup;
    try {
      backup = ensureOriginalBackup({
        asarPath,
        backupDir: resolvedBackupDir,
        version: appMetadata.version,
        t3codeCommitHash: appMetadata.t3codeCommitHash,
        dryRun: false,
      });

      if (backup.created) {
        const backupSha = sha256FileSync(backup.backupPath);
        if (backupSha !== preApplyAsarSha256) {
          try {
            NodeFS.rmSync(backup.backupPath, { force: true });
          } catch {
            // Ignore cleanup errors.
          }
          return {
            ok: false,
            mode,
            status: "backup_verification_failed",
            failedGate: "backup_integrity",
            changed: false,
            asarChanged: false,
            exitCode: 1,
            asarPath,
            appPath: effectiveAppPath,
            preflight: preflightSummary,
            bundle: bundleSummary,
            k3Code,
            signatureImpact,
            error: `Newly created original backup SHA-256 mismatch (expected ${preApplyAsarSha256}, got ${backupSha}); aborted before modifying app.asar`,
          };
        }
      } else {
        // Confirm existing original backup is intact before modifying app.asar
        readAsarHeader(backup.backupPath);
        const existingBackupMeta = readAppMetadata(backup.backupPath);
        if (
          existingBackupMeta.version !== appMetadata.version ||
          !commitsMatch(existingBackupMeta.t3codeCommitHash, appMetadata.t3codeCommitHash)
        ) {
          throw new Error(
            `Existing original backup metadata mismatch: expected ${appMetadata.version}@${appMetadata.t3codeCommitHash}, got ${existingBackupMeta.version || "(missing)"}@${existingBackupMeta.t3codeCommitHash || "(missing)"}`,
          );
        }
      }
    } catch (backupErr) {
      return {
        ok: false,
        mode,
        status: "backup_verification_failed",
        failedGate: "backup_integrity",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        k3Code,
        signatureImpact,
        error: `Original backup step failed before modifying app.asar: ${backupErr instanceof Error ? backupErr.message : String(backupErr)}`,
      };
    }

    // 2. Save temporary pre-apply snapshot for guaranteed rollback
    const preApplySnapshotPath = NodePath.join(
      resolvedBackupDir,
      `app.asar.k3-preapply-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    try {
      atomicCopyFileSync(asarPath, preApplySnapshotPath, origAsarMode);
      const snapshotSha = sha256FileSync(preApplySnapshotPath);
      if (snapshotSha !== preApplyAsarSha256) {
        throw new Error("Pre-apply snapshot SHA-256 mismatch; aborted before modifying app.asar");
      }
    } catch (snapErr) {
      try {
        NodeFS.rmSync(preApplySnapshotPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      return {
        ok: false,
        mode,
        status: "backup_verification_failed",
        failedGate: "backup_integrity",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        backup,
        k3Code,
        signatureImpact,
        error: snapErr instanceof Error ? snapErr.message : String(snapErr),
      };
    }

    // Re-check running T3 Code processes immediately before mutating app.asar (shrink TOCTOU window)
    let prePatchProcCheck;
    try {
      prePatchProcCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, _deps);
    } catch (procErr) {
      try {
        NodeFS.rmSync(preApplySnapshotPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "running_process",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        backup,
        k3Code,
        signatureImpact,
        error: procErr instanceof Error ? procErr.message : String(procErr),
      };
    }
    if (prePatchProcCheck.running) {
      try {
        NodeFS.rmSync(preApplySnapshotPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      return {
        ok: false,
        mode,
        status: "preflight_failed",
        failedGate: "running_process",
        changed: false,
        asarChanged: false,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        backup,
        runningProcesses: prePatchProcCheck.matches,
        k3Code,
        signatureImpact,
        error: `Target T3 Code app started running before patch apply (PIDs: ${prePatchProcCheck.matches.map((m) => m.pid).join(", ")}). Quit the app manually first before running recover.`,
      };
    }

    // 3. Apply + Post-Verify with Automatic Rollback on ANY failure
    const patchFn = _deps.patchAsarClientFiles || patchAsarClientFiles;
    let patchResult;
    let postVerify;
    let postAsarSha256;
    const statePath = NodePath.join(resolvedBackupDir, RECOVER_STATE_FILENAME);

    try {
      patchResult = patchFn({
        asarPath,
        distDir: preparedBundle.distDir,
        clientPrefix: normalizedPrefix,
        dryRun: false,
        force: false,
      });

      // Re-read patched app.asar header & metadata
      readAsarHeader(asarPath);
      const postMeta = readAppMetadata(asarPath);
      if (
        postMeta.version !== appMetadata.version ||
        !commitsMatch(postMeta.t3codeCommitHash, appMetadata.t3codeCommitHash)
      ) {
        throw new Error(
          `Post-apply metadata mismatch: expected ${appMetadata.version}@${appMetadata.t3codeCommitHash}, got ${postMeta.version}@${postMeta.t3codeCommitHash}`,
        );
      }

      // Verify EVERY file in MANIFEST.sha256 under clientPrefix
      postVerify = verifyAsarMatchesManifest({
        asarPath,
        clientPrefix: normalizedPrefix,
        distManifestMap: bundleVerification.distManifestMap,
      });
      if (!postVerify.matched) {
        throw new Error(`Post-apply ASAR verification failed: ${postVerify.summary}`);
      }

      if (typeof _deps.afterPatchVerify === "function") {
        _deps.afterPatchVerify({ asarPath, patchResult, postVerify });
      }

      postAsarSha256 = sha256FileSync(asarPath);

      atomicWriteJsonSync(statePath, {
        schemaVersion: 1,
        status: "applied",
        updatedAt: new Date().toISOString(),
        asarPath,
        appPath: effectiveAppPath,
        targetKey: targetMatch.targetKey,
        version: appMetadata.version,
        t3codeCommitHash: appMetadata.t3codeCommitHash,
        originalBackupPath: backup.backupPath,
        preApplyAsarSha256,
        patchedAsarSha256: postAsarSha256,
        bundleMode: preparedBundle.mode,
        manifestSha256: bundleVerification.manifestSha256,
        distFileCount: bundleVerification.distFileCount,
      });
    } catch (applyError) {
      let rolledBack = false;
      let rollbackVerified = false;
      let rolledBackSha256 = null;
      let rollbackError = null;
      try {
        atomicCopyFileSync(preApplySnapshotPath, asarPath, origAsarMode);
        rolledBack = true;
        rolledBackSha256 = sha256FileSync(asarPath);
        rollbackVerified = rolledBackSha256 === preApplyAsarSha256;
      } catch (rbErr) {
        rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr);
      } finally {
        if (rollbackVerified) {
          try {
            NodeFS.rmSync(preApplySnapshotPath, { force: true });
          } catch {
            // Ignore cleanup errors.
          }
        }
      }

      return {
        ok: false,
        mode,
        status: rollbackVerified ? "rolled_back" : "rollback_failed",
        failedGate: "apply_and_verify",
        changed: !rollbackVerified,
        asarChanged: !rollbackVerified,
        rolledBack,
        rollbackVerified,
        preApplyAsarSha256,
        rolledBackSha256,
        rollbackError,
        exitCode: 1,
        asarPath,
        appPath: effectiveAppPath,
        preflight: preflightSummary,
        bundle: bundleSummary,
        backup,
        k3Code,
        signatureImpact,
        error: applyError instanceof Error ? applyError.message : String(applyError),
      };
    }

    // Apply & post-verify succeeded; remove temporary pre-apply snapshot
    try {
      NodeFS.rmSync(preApplySnapshotPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }

    // 4. Separate K3 Code optional install (ONLY if missing/unhealthy or --k3-code-reinstall, trusted checkout provided, and NOT running)
    const finalK3Code = { ...k3Code };
    if (k3Code.action === "would_install" && k3Code.checkout?.checkoutPath) {
      // Re-check K3 Code running processes immediately before invoking ./install.sh
      let k3ProcRecheck;
      try {
        k3ProcRecheck = inspectRunningProcesses({ appPath: k3Code.appPath }, _deps);
      } catch (procErr) {
        finalK3Code.action = "refused_running";
        return {
          ok: false,
          mode,
          status: "k3_code_running",
          failedGate: "k3_code_running",
          changed: true,
          asarChanged: true,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          preflight: preflightSummary,
          bundle: bundleSummary,
          backup,
          patch: patchResult,
          postVerify,
          patchedAsarSha256: postAsarSha256,
          statePath,
          k3Code: finalK3Code,
          signatureImpact,
          error: `T3 Web app.asar recovery succeeded, but K3 Code process re-check failed before ./install.sh: ${procErr instanceof Error ? procErr.message : String(procErr)}`,
        };
      }
      if (k3ProcRecheck.running) {
        finalK3Code.action = "refused_running";
        finalK3Code.running = true;
        finalK3Code.runningProcesses = k3ProcRecheck.matches;
        return {
          ok: false,
          mode,
          status: "k3_code_running",
          failedGate: "k3_code_running",
          changed: true,
          asarChanged: true,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          preflight: preflightSummary,
          bundle: bundleSummary,
          backup,
          patch: patchResult,
          postVerify,
          patchedAsarSha256: postAsarSha256,
          statePath,
          k3Code: finalK3Code,
          signatureImpact,
          error: `T3 Web app.asar recovery succeeded, but K3 Code started running before ./install.sh (PIDs: ${k3ProcRecheck.matches.map((m) => m.pid).join(", ")}); refusing install to avoid disrupting resident app.`,
        };
      }

      const installRes = runK3CodeInstall(k3Code.checkout.checkoutPath, _deps);
      finalK3Code.installResult = installRes;
      if (!installRes.ok) {
        finalK3Code.action = "install_failed";
        return {
          ok: false,
          mode,
          status: "k3_code_install_failed",
          failedGate: "k3_code_install",
          changed: true,
          asarChanged: true,
          exitCode: 1,
          asarPath,
          appPath: effectiveAppPath,
          preflight: preflightSummary,
          bundle: bundleSummary,
          backup,
          patch: patchResult,
          postVerify,
          patchedAsarSha256: postAsarSha256,
          statePath,
          k3Code: finalK3Code,
          signatureImpact,
          error: `T3 Web app.asar recovery succeeded, but K3 Code ./install.sh failed (exit ${installRes.status}): ${installRes.stderr || installRes.stdout || "unknown error"}`,
        };
      }
      finalK3Code.action = "installed";
    }

    return {
      ok: true,
      mode,
      status: "applied",
      changed: true,
      asarChanged: true,
      exitCode: 0,
      asarPath,
      appPath: effectiveAppPath,
      preflight: preflightSummary,
      bundle: bundleSummary,
      backup,
      patch: patchResult,
      postVerify,
      preApplyAsarSha256,
      patchedAsarSha256: postAsarSha256,
      statePath,
      k3Code: finalK3Code,
      signatureImpact,
    };
  } finally {
    if (preparedBundle && typeof preparedBundle.cleanup === "function") {
      preparedBundle.cleanup();
    }
  }
}

export function formatUsage() {
  return [
    "Usage: ./scripts/k3/k3 recover [options]",
    "       node scripts/k3/recover.mjs [options]",
    "",
    "Safely preflight, apply, verify, idempotently re-run, or restore verified K3 Web",
    "recovery bundles against an official T3 Code (Beta).app installation, with optional",
    "read-only K3 Code.app inspection and trusted ./install.sh integration.",
    "",
    "Options:",
    `  --app <path>                     Path to T3 Code .app bundle (default: "${DEFAULT_APP_PATH}")`,
    "  --asar <path>                    Direct path to app.asar (overrides --app)",
    "  --bundle <path>                  Verified bundle dir (unpacked or cloud-inbox SHA256SUMS + tar.gz[.part-*])",
    "  --dist <path>                    Path to dist dir (auto-verifies sibling bundle unless --allow-unbundled-dist)",
    "  --allow-unbundled-dist           Explicitly allow raw --dist without sync-report.json / MANIFEST.sha256",
    "  --target <ref>                   Official target key from targets.json (e.g. v0.1.18, v0.1.16)",
    "  --targets-file <path>            Override path to targets.json",
    "  --backup-dir <path>              Backup directory (default: <resourcesDir>/.k3-backups)",
    "  --backup-file <path>             Explicit backup file path for --restore",
    `  --client-prefix <dir>            Virtual client prefix inside ASAR (default: "${DEFAULT_CLIENT_PREFIX}")`,
    "  --dry-run                        Run all preflight gates and report impact without modifying files",
    "  --preflight-only                 Read-only preflight inspection without modifying files",
    "  --restore                        Safely restore original app.asar from backup",
    `  --k3-app <path>                  Path to K3 Code.app (default: "${DEFAULT_K3_APP_PATH}")`,
    "  --k3-code-checkout <path>        Trusted local Keita-0025/k3-code checkout for ./install.sh if needed",
    "  --k3-code-reinstall              Reinstall K3 Code via trusted checkout (refused if K3 Code is running)",
    "  --allow-unverified-k3-checkout   Skip git remote origin check for --k3-code-checkout",
    "  --skip-k3-code                   Skip K3 Code inspection and integration",
    "  --json                           Output structured JSON report",
    "  -h, --help                       Show this help message",
  ].join("\n");
}

export function parseCliArgs(argv) {
  const options = {
    appPath: DEFAULT_APP_PATH,
    appPathExplicit: false,
    asarPath: undefined,
    bundlePath: undefined,
    distPath: undefined,
    allowUnbundledDist: false,
    targetRef: undefined,
    targetsPath: DEFAULT_TARGETS_PATH,
    backupDir: undefined,
    backupFile: undefined,
    clientPrefix: DEFAULT_CLIENT_PREFIX,
    dryRun: false,
    restore: false,
    preflightOnly: false,
    k3AppPath: DEFAULT_K3_APP_PATH,
    k3CodeCheckout: undefined,
    k3CodeReinstall: false,
    allowUnverifiedK3Checkout: false,
    skipK3Code: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    let flag = rawArg;
    let inlineValue = undefined;
    const eqIndex = rawArg.indexOf("=");
    if (rawArg.startsWith("--") && eqIndex !== -1) {
      flag = rawArg.slice(0, eqIndex);
      inlineValue = rawArg.slice(eqIndex + 1);
    }

    const consumeValue = () => {
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) {
          throw new Error(`Missing value for option ${flag}`);
        }
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Missing value for option ${flag}`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--app":
        options.appPath = consumeValue();
        options.appPathExplicit = true;
        break;
      case "--asar":
        options.asarPath = consumeValue();
        break;
      case "--bundle":
        options.bundlePath = consumeValue();
        break;
      case "--dist":
        options.distPath = consumeValue();
        break;
      case "--allow-unbundled-dist":
        options.allowUnbundledDist = true;
        break;
      case "--target":
        options.targetRef = consumeValue();
        break;
      case "--targets-file":
        options.targetsPath = consumeValue();
        break;
      case "--backup-dir":
        options.backupDir = consumeValue();
        break;
      case "--backup-file":
        options.backupFile = consumeValue();
        break;
      case "--client-prefix":
        options.clientPrefix = consumeValue();
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--restore":
        options.restore = true;
        break;
      case "--preflight-only":
        options.preflightOnly = true;
        break;
      case "--k3-app":
        options.k3AppPath = consumeValue();
        break;
      case "--k3-code-checkout":
        options.k3CodeCheckout = consumeValue();
        break;
      case "--k3-code-reinstall":
        options.k3CodeReinstall = true;
        break;
      case "--allow-unverified-k3-checkout":
        options.allowUnverifiedK3Checkout = true;
        break;
      case "--skip-k3-code":
        options.skipK3Code = true;
        break;
      case "--json":
        options.json = true;
        break;
      default:
        throw new Error(`Unknown option: ${rawArg}`);
    }
  }

  return options;
}

export function formatHumanSummary(result) {
  const lines = [];
  const headerStatus = String(result.status || (result.ok ? "ok" : "failed")).toUpperCase();
  lines.push(`=== K3 Recover (${result.mode || "apply"}): ${headerStatus} ===`);
  if (result.asarPath) lines.push(`  ASAR target: ${result.asarPath}`);
  if (result.appPath) lines.push(`  App bundle:  ${result.appPath}`);

  if (result.preflight?.target) {
    lines.push(
      `  Target:      ${result.preflight.target.key} (commit ${result.preflight.target.commit.slice(0, 12)}, mode=${result.preflight.target.syncMode}, ${result.preflight.target.requiredFeatureCount} required features)`,
    );
  }
  if (result.bundle) {
    lines.push(
      `  Bundle:      ${result.bundle.mode} (${result.bundle.distFileCount} dist files, ${formatBytes(result.bundle.distTotalBytes)})`,
    );
  }
  if (result.backup) {
    const backupNote = result.backup.alreadyExists
      ? "existing original preserved"
      : result.backup.created
        ? "created"
        : "ready";
    lines.push(`  Backup:      ${result.backup.backupPath} (${backupNote})`);
  }
  if (result.postVerify) {
    lines.push(`  Post-verify: ${result.postVerify.summary}`);
  }
  if (result.rolledBack) {
    lines.push(
      `  Rollback:    ${result.rollbackVerified ? "AUTOMATIC ROLLBACK VERIFIED (exact pre-apply SHA-256 restored)" : "ROLLBACK FAILED"}`,
    );
  }
  if (result.k3Code) {
    lines.push(`  K3 Code:     action=${result.k3Code.action} (${result.k3Code.reason || ""})`);
  }
  if (result.stateWriteWarning) {
    lines.push(`  Warning:     ${result.stateWriteWarning}`);
  }
  if (result.error) {
    lines.push(`  Error [${result.failedGate || "error"}]: ${result.error}`);
  }

  if (result.signatureImpact) {
    lines.push("");
    lines.push("[CODE SIGNATURE IMPACT]");
    const sigBefore = result.signatureImpact.before;
    if (sigBefore) {
      lines.push(
        `  Current signature (${sigBefore.platform}): ${sigBefore.status}${sigBefore.identifier ? ` [${sigBefore.identifier}]` : ""}`,
      );
    }
    for (const impact of result.signatureImpact.impacts) {
      lines.push(`  - ${impact}`);
    }
    lines.push(`  - Restoration: ${result.signatureImpact.restorationNote}`);
    lines.push(`  - DB note:     ${result.signatureImpact.dbCompatibilityNote}`);
  }

  return lines.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  let wantsJson = argv.includes("--json");
  try {
    const options = parseCliArgs(argv);
    wantsJson = options.json;
    if (options.help) {
      console.log(formatUsage());
      return 0;
    }

    const result = runRecoverCommand(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(formatHumanSummary(result));
    } else {
      console.error(formatHumanSummary(result));
    }
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            status: "cli_error",
            changed: false,
            exitCode: 1,
            error: message,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`Error: ${message}`);
    }
    return 1;
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolveRealPathOrAbs(process.argv[1]) ===
    resolveRealPathOrAbs(NodeURL.fileURLToPath(import.meta.url));

if (isMainModule) {
  process.exitCode = main();
}
