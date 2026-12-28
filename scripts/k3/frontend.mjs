#!/usr/bin/env node

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  DEFAULT_APP_PATH,
  commitsMatch,
  readAppMetadata,
  readAsarHeader,
  resolveAsarPath,
  sha256FileSync,
} from "./apply-web-patch.mjs";
import {
  DEFAULT_TARGETS_PATH,
  K3_SYNC_ARTIFACT_KIND,
  checkDiskSpace,
  inspectRunningProcesses,
  loadTargetsRegistry,
  parseSha256SumsFile,
  prepareBundleSource,
  readAppInfoPlist,
  resolveTargetEntry,
  verifyBundleIntegrity,
} from "./recover.mjs";

export const STATE_FILENAME = "state.json";
export const RELEASES_DIRNAME = "releases";
export const RELEASE_META_FILENAME = "release-meta.json";
export const STATE_KIND = "k3-custom-frontend-state";
export const DEFAULT_MIN_FREE_MARGIN_BYTES = 64 * 1024 * 1024;

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const RELEASE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const COPY_CHUNK_BYTES = 256 * 1024;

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

function assertNonEmptyPathString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty path string`);
  }
  if (value.includes("\0")) {
    throw new Error(`Invalid ${label}: NUL byte is forbidden`);
  }
  return value;
}

function lstatIfExists(targetPath) {
  try {
    return NodeFS.lstatSync(targetPath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function canonicalizePath(targetPath) {
  const resolved = NodePath.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = NodeFS.realpathSync(cursor);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.reverse());
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw error;
      }
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tail.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function resolveRealPathOrAbs(filePath) {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
}

function isStrictlyWithinDir(rootDir, targetPath) {
  const prefix = rootDir.endsWith(NodePath.sep) ? rootDir : `${rootDir}${NodePath.sep}`;
  return targetPath.startsWith(prefix);
}

function isWithinOrEqualDir(rootDir, targetPath) {
  return targetPath === rootDir || isStrictlyWithinDir(rootDir, targetPath);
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

function checkOwnedByCurrentUser(stat, label, targetPath) {
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(
      `Unsafe ${label} "${targetPath}": owned by uid ${stat.uid}, expected current uid ${process.getuid()}`,
    );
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

function bestEffortFsyncDirSync(dirPath) {
  let fd = -1;
  try {
    fd = NodeFS.openSync(dirPath, "r");
    NodeFS.fsyncSync(fd);
  } catch {
    // Some filesystems or platforms do not support fsync on directory fds.
  } finally {
    if (fd !== -1) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function atomicWriteBufferSync(destPath, buffer, mode = 0o600) {
  const destDir = NodePath.dirname(destPath);
  const tempPath = NodePath.join(
    destDir,
    `.${NodePath.basename(destPath)}.k3-frontend-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  let fd = -1;
  try {
    fd = NodeFS.openSync(tempPath, "w", 0o600);
    writeAllSync(fd, buffer);
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = -1;
    NodeFS.chmodSync(tempPath, mode);
    NodeFS.renameSync(tempPath, destPath);
    bestEffortFsyncDirSync(destDir);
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

function atomicWriteJsonSync(destPath, data, mode = 0o600) {
  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
  atomicWriteBufferSync(destPath, payload, mode);
}

function copyRegularFileFsyncSync(srcPath, destPath, mode = 0o600) {
  const srcStat = NodeFS.lstatSync(srcPath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error(`Refusing to copy non-regular file "${srcPath}"`);
  }
  let srcFd = -1;
  let outFd = -1;
  try {
    srcFd = NodeFS.openSync(srcPath, "r");
    outFd = NodeFS.openSync(destPath, "w", mode);
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    while (true) {
      const bytesRead = NodeFS.readSync(srcFd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      writeAllSync(outFd, chunk, 0, bytesRead);
    }
    NodeFS.fsyncSync(outFd);
    NodeFS.closeSync(outFd);
    outFd = -1;
    NodeFS.chmodSync(destPath, mode);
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

function verifyNoSymlinksOrSpecialsRecursive(rootDir, label) {
  const rootStat = lstatIfExists(rootDir);
  if (!rootStat) {
    throw new Error(`${label} not found: "${rootDir}"`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Forbidden symlink at ${label}: "${rootDir}"`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`${label} is not a directory: "${rootDir}"`);
  }

  const realRoot = NodeFS.realpathSync(rootDir);
  const walk = (currentDir, currentRel) => {
    const names = NodeFS.readdirSync(currentDir).sort(compareCodepoints);
    for (const name of names) {
      const absPath = NodePath.join(currentDir, name);
      const relPath = currentRel ? `${currentRel}/${name}` : name;
      const stat = NodeFS.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Forbidden symlink inside ${label}: "${relPath}"`);
      }
      if (stat.isDirectory()) {
        const realChild = NodeFS.realpathSync(absPath);
        if (!isStrictlyWithinDir(realRoot, realChild)) {
          throw new Error(`Directory "${relPath}" inside ${label} escapes "${realRoot}"`);
        }
        walk(absPath, relPath);
      } else if (stat.isFile()) {
        const realChild = NodeFS.realpathSync(absPath);
        if (!isStrictlyWithinDir(realRoot, realChild)) {
          throw new Error(`File "${relPath}" inside ${label} escapes "${realRoot}"`);
        }
      } else {
        throw new Error(`Forbidden non-regular entry inside ${label}: "${relPath}"`);
      }
    }
  };
  walk(rootDir, "");
  return realRoot;
}

export function resolveDefaultStoreDir(homeDir = NodeOS.homedir()) {
  return NodePath.join(homeDir, ".local", "share", "t3code-k3-frontend");
}

export function resolveSettingsPath({
  settingsPath,
  t3Home,
  homeDir = NodeOS.homedir(),
  env = process.env,
} = {}) {
  if (settingsPath !== undefined) {
    assertNonEmptyPathString(settingsPath, "--settings");
    return NodePath.resolve(settingsPath);
  }
  let baseDir;
  if (t3Home !== undefined) {
    assertNonEmptyPathString(t3Home, "--t3-home");
    baseDir = NodePath.resolve(t3Home);
  } else if (typeof env?.T3CODE_HOME === "string" && env.T3CODE_HOME.trim().length > 0) {
    assertNonEmptyPathString(env.T3CODE_HOME, "T3CODE_HOME");
    baseDir = NodePath.resolve(env.T3CODE_HOME.trim());
  } else {
    baseDir = NodePath.join(homeDir, ".t3");
  }
  return NodePath.join(baseDir, "userdata", "desktop-settings.json");
}

function resolveT3HomeDir({ settingsPath, t3Home, homeDir = NodeOS.homedir(), env = process.env }) {
  if (t3Home !== undefined) {
    assertNonEmptyPathString(t3Home, "--t3-home");
    return NodePath.resolve(t3Home);
  }
  if (settingsPath === undefined) {
    if (typeof env?.T3CODE_HOME === "string" && env.T3CODE_HOME.trim().length > 0) {
      assertNonEmptyPathString(env.T3CODE_HOME, "T3CODE_HOME");
      return NodePath.resolve(env.T3CODE_HOME.trim());
    }
    return NodePath.join(homeDir, ".t3");
  }
  return null;
}

export function validateCustomFrontendValue(value, label = "customFrontend") {
  if (value === null) {
    return null;
  }
  if (!isPlainObject(value)) {
    throw new Error(`Invalid ${label}: expected null or plain object`);
  }
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "directory") {
    if (
      typeof value.directory !== "string" ||
      value.directory.trim().length === 0 ||
      value.directory.includes("\0")
    ) {
      throw new Error(`Invalid ${label}.directory: expected non-empty string without NUL bytes`);
    }
    return { directory: value.directory };
  }
  if (
    keys.length === 2 &&
    Object.prototype.hasOwnProperty.call(value, "server") &&
    Object.prototype.hasOwnProperty.call(value, "publicKey")
  ) {
    if (
      typeof value.server !== "string" ||
      value.server.trim().length === 0 ||
      value.server.includes("\0")
    ) {
      throw new Error(`Invalid ${label}.server: expected non-empty string without NUL bytes`);
    }
    if (
      typeof value.publicKey !== "string" ||
      value.publicKey.trim().length === 0 ||
      value.publicKey.includes("\0")
    ) {
      throw new Error(`Invalid ${label}.publicKey: expected non-empty string without NUL bytes`);
    }
    return { server: value.server, publicKey: value.publicKey };
  }
  throw new Error(
    `Invalid ${label}: expected null, { directory }, or { server, publicKey } (got keys: ${keys.join(", ") || "(empty)"})`,
  );
}

export function customFrontendEquals(a, b) {
  if (a === undefined && b === undefined) return true;
  if (a === null && b === null) return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  if ("directory" in a && "directory" in b && aKeys.length === 1) {
    return a.directory === b.directory;
  }
  if (
    "server" in a &&
    "publicKey" in a &&
    "server" in b &&
    "publicKey" in b &&
    aKeys.length === 2
  ) {
    return a.server === b.server && a.publicKey === b.publicKey;
  }
  return false;
}

function settingsMatchesPrevious(settingsRead, previousCustomFrontend) {
  const prevIsUnset = !previousCustomFrontend.hadKey || previousCustomFrontend.value === null;
  const curIsUnset = !settingsRead.hadCustomFrontendKey || settingsRead.customFrontend === null;
  if (prevIsUnset) {
    return curIsUnset;
  }
  return (
    settingsRead.hadCustomFrontendKey &&
    customFrontendEquals(settingsRead.customFrontend, previousCustomFrontend.value)
  );
}

function validateStoreDirSafety({ storeDir, settingsPath, t3HomeDir = null, homeDir }) {
  assertNonEmptyPathString(storeDir, "--store-dir");
  const resolvedStore = NodePath.resolve(storeDir);
  const storeRoot = NodePath.parse(resolvedStore).root;
  if (resolvedStore === storeRoot) {
    throw new Error(`Refusing unsafe --store-dir "${resolvedStore}": filesystem root is forbidden`);
  }

  const isMacOsSystemRootSymlink = (dirPath) => {
    if (dirPath !== "/tmp" && dirPath !== "/var" && dirPath !== "/etc") {
      return false;
    }
    try {
      return NodeFS.realpathSync(dirPath) === `/private${dirPath}`;
    } catch {
      return false;
    }
  };

  const storeParentDir = NodePath.dirname(resolvedStore);
  if (storeParentDir !== storeRoot && storeParentDir !== resolvedStore) {
    const storeParentStat = lstatIfExists(storeParentDir);
    if (storeParentStat) {
      if (storeParentStat.isSymbolicLink()) {
        if (!isMacOsSystemRootSymlink(storeParentDir)) {
          throw new Error(
            `Refusing unsafe --store-dir "${resolvedStore}": parent directory "${storeParentDir}" is a symlink`,
          );
        }
      } else if (!storeParentStat.isDirectory()) {
        throw new Error(
          `Refusing unsafe --store-dir "${resolvedStore}": parent path "${storeParentDir}" is not a directory`,
        );
      }
    }
  }

  const storeStat = lstatIfExists(resolvedStore);
  if (storeStat) {
    if (storeStat.isSymbolicLink()) {
      throw new Error(`Refusing unsafe --store-dir "${resolvedStore}": symlinks are forbidden`);
    }
    if (!storeStat.isDirectory()) {
      throw new Error(`Refusing unsafe --store-dir "${resolvedStore}": path is not a directory`);
    }
    checkOwnedByCurrentUser(storeStat, "--store-dir", resolvedStore);
    if ((storeStat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing unsafe --store-dir "${resolvedStore}": directory must be user-only 0o700 (found 0o${(storeStat.mode & 0o777).toString(8)})`,
      );
    }
  }

  const canonicalStore = canonicalizePath(resolvedStore);
  if (canonicalStore === NodePath.parse(canonicalStore).root) {
    throw new Error(`Refusing unsafe --store-dir "${resolvedStore}": resolves to filesystem root`);
  }

  const resolvedHome = NodePath.resolve(homeDir);
  const canonicalHome = canonicalizePath(resolvedHome);
  if (resolvedStore === resolvedHome || canonicalStore === canonicalHome) {
    throw new Error(
      `Refusing unsafe --store-dir "${resolvedStore}": cannot use home directory directly`,
    );
  }

  const resolvedSettingsDir = NodePath.dirname(NodePath.resolve(settingsPath));
  const canonicalSettingsDir = canonicalizePath(resolvedSettingsDir);
  if (
    isWithinOrEqualDir(resolvedSettingsDir, resolvedStore) ||
    isWithinOrEqualDir(resolvedStore, resolvedSettingsDir) ||
    isWithinOrEqualDir(canonicalSettingsDir, canonicalStore) ||
    isWithinOrEqualDir(canonicalStore, canonicalSettingsDir)
  ) {
    throw new Error(
      `Refusing unsafe --store-dir "${resolvedStore}": store directory cannot overlap T3 userdata directory "${resolvedSettingsDir}"`,
    );
  }

  let effectiveT3HomeDir = t3HomeDir ? NodePath.resolve(t3HomeDir) : null;
  if (!effectiveT3HomeDir && NodePath.basename(resolvedSettingsDir) === "userdata") {
    const settingsGrandParent = NodePath.dirname(resolvedSettingsDir);
    const grandParentRoot = NodePath.parse(settingsGrandParent).root;
    if (
      settingsGrandParent !== grandParentRoot &&
      settingsGrandParent !== resolvedHome &&
      canonicalizePath(settingsGrandParent) !== canonicalHome
    ) {
      effectiveT3HomeDir = settingsGrandParent;
    }
  }
  if (effectiveT3HomeDir) {
    const canonicalT3Home = canonicalizePath(effectiveT3HomeDir);
    if (
      isWithinOrEqualDir(effectiveT3HomeDir, resolvedStore) ||
      isWithinOrEqualDir(resolvedStore, effectiveT3HomeDir) ||
      isWithinOrEqualDir(canonicalT3Home, canonicalStore) ||
      isWithinOrEqualDir(canonicalStore, canonicalT3Home)
    ) {
      throw new Error(
        `Refusing unsafe --store-dir "${resolvedStore}": store directory cannot overlap T3 home directory "${effectiveT3HomeDir}"`,
      );
    }
  }

  const releasesDir = NodePath.join(resolvedStore, RELEASES_DIRNAME);
  const releasesStat = lstatIfExists(releasesDir);
  if (releasesStat) {
    if (releasesStat.isSymbolicLink()) {
      throw new Error(
        `Refusing unsafe releases directory "${releasesDir}": symlinks are forbidden`,
      );
    }
    if (!releasesStat.isDirectory()) {
      throw new Error(`Refusing unsafe releases directory "${releasesDir}": not a directory`);
    }
    checkOwnedByCurrentUser(releasesStat, "releases directory", releasesDir);
    if ((releasesStat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing unsafe releases directory "${releasesDir}": must be user-only 0o700 (found 0o${(releasesStat.mode & 0o777).toString(8)})`,
      );
    }
  }

  const statePath = NodePath.join(resolvedStore, STATE_FILENAME);
  const stateStat = lstatIfExists(statePath);
  if (stateStat) {
    if (stateStat.isSymbolicLink()) {
      throw new Error(`Refusing unsafe state file "${statePath}": symlinks are forbidden`);
    }
    if (!stateStat.isFile()) {
      throw new Error(`Refusing unsafe state file "${statePath}": not a regular file`);
    }
    checkOwnedByCurrentUser(stateStat, "state file", statePath);
    if ((stateStat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing unsafe state file "${statePath}": must be user-only 0o600 (found 0o${(stateStat.mode & 0o777).toString(8)})`,
      );
    }
  }

  return {
    storeDir: resolvedStore,
    canonicalStoreDir: canonicalStore,
    releasesDir,
    canonicalReleasesDir: canonicalizePath(releasesDir),
    statePath,
  };
}

function findNearestExistingDir(targetPath) {
  let cursor = NodePath.resolve(targetPath);
  while (true) {
    let stat = null;
    try {
      stat = NodeFS.statSync(cursor);
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw error;
      }
    }
    if (stat !== null) {
      if (!stat.isDirectory()) {
        throw new Error(`Path "${cursor}" is not a directory`);
      }
      return cursor;
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) {
      return cursor;
    }
    cursor = parent;
  }
}

function assertWritableDir(targetPath, label) {
  const nearestDir = findNearestExistingDir(targetPath);
  try {
    NodeFS.accessSync(nearestDir, NodeFS.constants.W_OK);
  } catch (error) {
    throw new Error(
      `Directory for ${label} is not writable ("${nearestDir}"): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return nearestDir;
}

function ensureManagedStoreDirs(storeLayout) {
  NodeFS.mkdirSync(storeLayout.storeDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(storeLayout.storeDir, 0o700);
  const storeStat = NodeFS.lstatSync(storeLayout.storeDir);
  if (storeStat.isSymbolicLink() || !storeStat.isDirectory()) {
    throw new Error(`Store directory "${storeLayout.storeDir}" is not a real directory`);
  }
  checkOwnedByCurrentUser(storeStat, "--store-dir", storeLayout.storeDir);

  NodeFS.mkdirSync(storeLayout.releasesDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(storeLayout.releasesDir, 0o700);
  const relStat = NodeFS.lstatSync(storeLayout.releasesDir);
  if (relStat.isSymbolicLink() || !relStat.isDirectory()) {
    throw new Error(`Releases directory "${storeLayout.releasesDir}" is not a real directory`);
  }
  checkOwnedByCurrentUser(relStat, "releases directory", storeLayout.releasesDir);

  return {
    realStoreDir: NodeFS.realpathSync(storeLayout.storeDir),
    realReleasesDir: NodeFS.realpathSync(storeLayout.releasesDir),
  };
}

function validateSettingsPathNotSymlink(settingsPath, { t3HomeDir = null } = {}) {
  assertNonEmptyPathString(settingsPath, "desktop-settings.json path");
  const resolved = NodePath.resolve(settingsPath);
  const dirPath = NodePath.dirname(resolved);
  if (t3HomeDir) {
    const resolvedT3Home = NodePath.resolve(t3HomeDir);
    const t3HomeRoot = NodePath.parse(resolvedT3Home).root;
    if (resolvedT3Home !== t3HomeRoot) {
      const t3HomeStat = lstatIfExists(resolvedT3Home);
      if (t3HomeStat) {
        if (t3HomeStat.isSymbolicLink()) {
          throw new Error(`Refusing symlink T3 home directory "${resolvedT3Home}"`);
        }
        if (!t3HomeStat.isDirectory()) {
          throw new Error(`T3 home path is not a directory: "${resolvedT3Home}"`);
        }
      }
    }
  }
  const dirStat = lstatIfExists(dirPath);
  if (dirStat) {
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink userdata directory "${dirPath}"`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`Settings parent path is not a directory: "${dirPath}"`);
    }
  }
  const fileStat = lstatIfExists(resolved);
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink desktop-settings.json "${resolved}"`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`desktop-settings.json is not a regular file: "${resolved}"`);
    }
  }
  return { resolved, dirPath, dirStat, fileStat };
}

function readDesktopSettings(settingsPath, { t3HomeDir = null } = {}) {
  const { resolved, fileStat } = validateSettingsPathNotSymlink(settingsPath, { t3HomeDir });
  const canonicalPath = canonicalizePath(resolved);

  if (!fileStat) {
    return {
      exists: false,
      path: resolved,
      canonicalPath,
      t3HomeDir,
      mode: null,
      rawBytes: null,
      rawSha256: null,
      doc: {},
      hadCustomFrontendKey: false,
      customFrontend: undefined,
    };
  }

  const rawBytes = NodeFS.readFileSync(resolved);
  const rawSha256 = sha256Buffer(rawBytes);
  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `Corrupted desktop-settings.json at "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Corrupted desktop-settings.json at "${resolved}": root must be a JSON object`);
  }

  const hadCustomFrontendKey = Object.prototype.hasOwnProperty.call(parsed, "customFrontend");
  let customFrontend = undefined;
  if (hadCustomFrontendKey) {
    customFrontend = validateCustomFrontendValue(
      parsed.customFrontend,
      "desktop-settings.json customFrontend",
    );
  }

  return {
    exists: true,
    path: resolved,
    canonicalPath,
    t3HomeDir,
    mode: fileStat.mode & 0o777,
    rawBytes,
    rawSha256,
    doc: parsed,
    hadCustomFrontendKey,
    customFrontend,
  };
}

function readManagedState({ storeLayout, canonicalSettingsPath }) {
  const { statePath, canonicalReleasesDir } = storeLayout;
  const stat = lstatIfExists(statePath);
  if (!stat) {
    return { exists: false, statePath, rawSha256: null, state: null };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Invalid state.json at "${statePath}": must be a regular non-symlink file`);
  }
  checkOwnedByCurrentUser(stat, "state.json", statePath);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      `Unsafe permissions on state.json "${statePath}": 0o${(stat.mode & 0o777).toString(8)} (must be 0o600)`,
    );
  }

  const rawBytes = NodeFS.readFileSync(statePath);
  const rawSha256 = sha256Buffer(rawBytes);
  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `Corrupted state.json at "${statePath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid state.json at "${statePath}": expected JSON object`);
  }
  if (parsed.schemaVersion !== 1 || parsed.kind !== STATE_KIND) {
    throw new Error(
      `Invalid state.json at "${statePath}": expected schemaVersion=1 and kind="${STATE_KIND}"`,
    );
  }
  if (parsed.status !== "active" && parsed.status !== "restored") {
    throw new Error(`Invalid state.json status "${String(parsed.status)}"`);
  }
  if (typeof parsed.updatedAt !== "string" || parsed.updatedAt.trim().length === 0) {
    throw new Error(`Invalid state.json: missing updatedAt`);
  }
  if (
    typeof parsed.settingsPath !== "string" ||
    parsed.settingsPath.trim().length === 0 ||
    parsed.settingsPath.includes("\0")
  ) {
    throw new Error(`Invalid state.json: invalid settingsPath`);
  }
  const stateCanonicalSettings = canonicalizePath(parsed.settingsPath);
  if (stateCanonicalSettings !== canonicalSettingsPath) {
    throw new Error(
      `state.json settingsPath mismatch: state manages "${stateCanonicalSettings}", but requested settings file is "${canonicalSettingsPath}"`,
    );
  }

  if (!isPlainObject(parsed.previousCustomFrontend)) {
    throw new Error(`Invalid state.json: missing previousCustomFrontend object`);
  }
  const prev = parsed.previousCustomFrontend;
  if (typeof prev.settingsFileExisted !== "boolean" || typeof prev.hadKey !== "boolean") {
    throw new Error(`Invalid state.json: previousCustomFrontend booleans missing`);
  }
  if (!prev.hadKey) {
    if (prev.value !== null) {
      throw new Error(
        `Invalid state.json: previousCustomFrontend.value must be null when hadKey=false`,
      );
    }
  } else {
    validateCustomFrontendValue(prev.value, "state.json previousCustomFrontend.value");
  }

  if (parsed.lastRestoredAt !== null && typeof parsed.lastRestoredAt !== "string") {
    throw new Error(`Invalid state.json: lastRestoredAt must be string or null`);
  }
  if (
    parsed.lastRestoredFromReleaseId !== null &&
    (typeof parsed.lastRestoredFromReleaseId !== "string" ||
      !RELEASE_ID_PATTERN.test(parsed.lastRestoredFromReleaseId))
  ) {
    throw new Error(`Invalid state.json: invalid lastRestoredFromReleaseId`);
  }

  if (parsed.status === "restored") {
    if (parsed.active !== null) {
      throw new Error(`Invalid state.json: active must be null when status="restored"`);
    }
  } else {
    if (!isPlainObject(parsed.active)) {
      throw new Error(`Invalid state.json: active object is required when status="active"`);
    }
    const act = parsed.active;
    if (
      typeof act.releaseId !== "string" ||
      !RELEASE_ID_PATTERN.test(act.releaseId) ||
      act.releaseId === "." ||
      act.releaseId === ".."
    ) {
      throw new Error(`Invalid state.json: invalid active.releaseId "${String(act.releaseId)}"`);
    }
    if (
      typeof act.releaseDir !== "string" ||
      !NodePath.isAbsolute(act.releaseDir) ||
      act.releaseDir.includes("\0") ||
      typeof act.distDir !== "string" ||
      !NodePath.isAbsolute(act.distDir) ||
      act.distDir.includes("\0")
    ) {
      throw new Error(`Invalid state.json: invalid active.releaseDir or active.distDir`);
    }

    const expectedReleaseDir = NodePath.join(canonicalReleasesDir, act.releaseId);
    const expectedDistDir = NodePath.join(expectedReleaseDir, "dist");

    if (
      act.releaseDir !== NodePath.resolve(act.releaseDir) ||
      act.distDir !== NodePath.resolve(act.distDir) ||
      !isStrictlyWithinDir(canonicalReleasesDir, act.releaseDir) ||
      !isStrictlyWithinDir(canonicalReleasesDir, act.distDir) ||
      act.releaseDir !== expectedReleaseDir ||
      act.distDir !== expectedDistDir
    ) {
      throw new Error(
        `Invalid state.json: active release paths escape managed releases directory "${canonicalReleasesDir}"`,
      );
    }

    if (typeof act.targetKey !== "string" || act.targetKey.trim().length === 0) {
      throw new Error(`Invalid state.json: missing active.targetKey`);
    }
    if (typeof act.version !== "string" || act.version.trim().length === 0) {
      throw new Error(`Invalid state.json: missing active.version`);
    }
    if (typeof act.upstreamCommit !== "string" || !COMMIT_HASH_PATTERN.test(act.upstreamCommit)) {
      throw new Error(`Invalid state.json: invalid active.upstreamCommit`);
    }
    if (typeof act.toolCommit !== "string" || !COMMIT_HASH_PATTERN.test(act.toolCommit)) {
      throw new Error(`Invalid state.json: invalid active.toolCommit`);
    }
    for (const hashField of ["manifestSha256", "syncReportSha256", "proofSha256"]) {
      if (typeof act[hashField] !== "string" || !SHA256_HEX_PATTERN.test(act[hashField])) {
        throw new Error(`Invalid state.json: invalid active.${hashField}`);
      }
    }
    if (!Number.isInteger(act.distFileCount) || act.distFileCount <= 0) {
      throw new Error(`Invalid state.json: invalid active.distFileCount`);
    }
    if (
      !Array.isArray(act.requiredFeatureIds) ||
      act.requiredFeatureIds.length === 0 ||
      act.requiredFeatureIds.some((id) => typeof id !== "string" || id.trim().length === 0)
    ) {
      throw new Error(`Invalid state.json: invalid active.requiredFeatureIds`);
    }
    if (typeof act.appliedAt !== "string" || act.appliedAt.trim().length === 0) {
      throw new Error(`Invalid state.json: missing active.appliedAt`);
    }
  }

  return { exists: true, statePath, rawSha256, state: parsed };
}

function inspectInstalledAppReadOnly({ appPath, asarPath, targetRef, targetsPath }) {
  const result = {
    appPath: appPath ?? null,
    asarPath,
    exists: false,
    valid: false,
    version: null,
    t3codeCommitHash: null,
    plistPath: null,
    plistVersion: null,
    plistMatchesAsar: null,
    targetKey: null,
    target: null,
    targetMatchOk: false,
    matchMethod: null,
    failedGate: null,
    error: null,
  };

  try {
    let resolvedAppPath = null;
    let plistPath = null;
    if (appPath) {
      resolvedAppPath = NodePath.resolve(appPath);
      const appStat = lstatIfExists(resolvedAppPath);
      if (!appStat) {
        result.failedGate = "app_verification";
        result.error = `Installed official .app bundle not found at "${resolvedAppPath}"`;
        return result;
      }
      if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
        result.failedGate = "app_verification";
        result.error = `Refusing symlink or non-directory .app bundle at "${resolvedAppPath}"`;
        return result;
      }

      const contentsDir = NodePath.join(resolvedAppPath, "Contents");
      const contentsStat = lstatIfExists(contentsDir);
      if (!contentsStat) {
        result.failedGate = "app_verification";
        result.error = `Missing Contents directory inside .app bundle at "${contentsDir}"`;
        return result;
      }
      if (contentsStat.isSymbolicLink() || !contentsStat.isDirectory()) {
        result.failedGate = "app_verification";
        result.error = `Refusing symlink or non-directory Contents path at "${contentsDir}"`;
        return result;
      }

      const resourcesDir = NodePath.join(contentsDir, "Resources");
      const resourcesStat = lstatIfExists(resourcesDir);
      if (!resourcesStat) {
        result.failedGate = "app_verification";
        result.error = `Missing Resources directory inside .app bundle at "${resourcesDir}"`;
        return result;
      }
      if (resourcesStat.isSymbolicLink() || !resourcesStat.isDirectory()) {
        result.failedGate = "app_verification";
        result.error = `Refusing symlink or non-directory Resources path at "${resourcesDir}"`;
        return result;
      }

      plistPath = NodePath.join(contentsDir, "Info.plist");
      result.plistPath = plistPath;
      const plistStat = lstatIfExists(plistPath);
      if (!plistStat) {
        const probeAsar = lstatIfExists(asarPath);
        if (probeAsar && !probeAsar.isSymbolicLink() && probeAsar.isFile()) {
          result.exists = true;
        }
        result.failedGate = "app_verification";
        result.error = `Required Info.plist not found at "${plistPath}"`;
        return result;
      }
      if (plistStat.isSymbolicLink() || !plistStat.isFile()) {
        const probeAsar = lstatIfExists(asarPath);
        if (probeAsar && !probeAsar.isSymbolicLink() && probeAsar.isFile()) {
          result.exists = true;
        }
        result.failedGate = "app_verification";
        result.error = `Refusing symlink or non-regular Info.plist at "${plistPath}"`;
        return result;
      }
    }

    const asarStat = lstatIfExists(asarPath);
    if (!asarStat) {
      result.failedGate = "app_verification";
      result.error = `Installed official app.asar not found at "${asarPath}"`;
      return result;
    }
    if (asarStat.isSymbolicLink()) {
      result.failedGate = "app_verification";
      result.error = `Refusing symlink app.asar at "${asarPath}"`;
      return result;
    }
    if (!asarStat.isFile()) {
      result.failedGate = "app_verification";
      result.error = `Installed app.asar is not a regular file: "${asarPath}"`;
      return result;
    }
    result.exists = true;

    readAsarHeader(asarPath);
    const meta = readAppMetadata(asarPath);
    result.version = meta.version || null;
    result.t3codeCommitHash = meta.t3codeCommitHash || null;

    if (resolvedAppPath) {
      const plist = readAppInfoPlist(resolvedAppPath);
      const rawPlistVersion = plist.parsed?.CFBundleShortVersionString;
      const plistVersion =
        typeof rawPlistVersion === "string" && rawPlistVersion.trim().length > 0
          ? rawPlistVersion.trim()
          : null;
      result.plistVersion = plistVersion;
      if (plistVersion === null) {
        result.plistMatchesAsar = false;
        result.failedGate = "app_verification";
        result.error = `Info.plist at "${plistPath}" is missing a valid non-empty CFBundleShortVersionString`;
        return result;
      }
      result.plistMatchesAsar = plistVersion === meta.version;
      if (!result.plistMatchesAsar) {
        result.failedGate = "app_verification";
        result.error = `Info.plist CFBundleShortVersionString ("${plistVersion}") does not match app.asar package.json version ("${meta.version}")`;
        return result;
      }
    }

    const registry = loadTargetsRegistry(targetsPath);
    const targetMatch = resolveTargetEntry(registry, {
      targetRef,
      t3codeCommitHash: meta.t3codeCommitHash,
      version: meta.version,
    });
    if (!targetMatch.ok) {
      result.failedGate = "target_mismatch";
      result.targetKey = targetMatch.targetKey ?? null;
      result.target = targetMatch.target ?? null;
      result.error = targetMatch.reason;
      return result;
    }

    result.valid = true;
    result.targetKey = targetMatch.targetKey;
    result.target = targetMatch.target;
    result.targetMatchOk = true;
    result.matchMethod = targetMatch.matchMethod;
    return result;
  } catch (error) {
    result.failedGate = result.failedGate || "app_verification";
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  }
}

function verifyStrictBundleGates({
  bundleDir,
  distDir,
  bundleVerification,
  targetKey,
  targetEntry,
  appCommit,
}) {
  // 1. Strict sync-report.json gates
  const syncReportPath = NodePath.join(bundleDir, "sync-report.json");
  const syncReportStat = lstatIfExists(syncReportPath);
  if (!syncReportStat || syncReportStat.isSymbolicLink() || !syncReportStat.isFile()) {
    throw new Error(
      `Required sync-report.json must be a regular non-symlink file: "${syncReportPath}"`,
    );
  }
  const syncReportSha256 = sha256FileSync(syncReportPath);
  const syncReport = JSON.parse(NodeFS.readFileSync(syncReportPath, "utf8"));

  if (!isPlainObject(syncReport)) {
    throw new Error("Invalid sync-report.json: expected JSON object");
  }
  if (syncReport.artifactKind !== K3_SYNC_ARTIFACT_KIND) {
    throw new Error(`Invalid sync-report.json artifactKind "${String(syncReport.artifactKind)}"`);
  }
  if (syncReport.schemaVersion !== 1) {
    throw new Error(
      `Strict gate failed: sync-report.json schemaVersion must be 1 (got ${String(syncReport.schemaVersion)})`,
    );
  }
  if (syncReport.strict !== true) {
    throw new Error(
      `Strict gate failed: sync-report.json strict must be true (got ${String(syncReport.strict)})`,
    );
  }
  if (syncReport.overallStatus !== "passed") {
    throw new Error(
      `Strict gate failed: sync-report.json overallStatus must be "passed" (got "${String(syncReport.overallStatus)}")`,
    );
  }
  if (!Array.isArray(syncReport.heldFeatures) || syncReport.heldFeatures.length > 0) {
    throw new Error("Strict gate failed: sync-report.json heldFeatures must be empty");
  }
  if (
    !Array.isArray(syncReport.unverifiableFeatures) ||
    syncReport.unverifiableFeatures.length > 0
  ) {
    throw new Error("Strict gate failed: sync-report.json unverifiableFeatures must be empty");
  }
  if (
    syncReport.disabledFeatures !== undefined &&
    (!Array.isArray(syncReport.disabledFeatures) || syncReport.disabledFeatures.length > 0)
  ) {
    throw new Error(
      "Strict gate failed: sync-report.json disabledFeatures must be empty when present",
    );
  }
  if (
    !isPlainObject(syncReport.combinedVerification) ||
    syncReport.combinedVerification.status !== "passed"
  ) {
    throw new Error(
      `Strict gate failed: sync-report.json combinedVerification.status must be "passed" (got ${String(syncReport.combinedVerification?.status)})`,
    );
  }
  if (
    typeof syncReport.target !== "string" ||
    (syncReport.target !== targetKey && syncReport.target !== targetEntry.version)
  ) {
    throw new Error(
      `Strict gate failed: sync-report.json target ("${String(syncReport.target)}") must match "${targetKey}" or "${targetEntry.version}"`,
    );
  }
  if (typeof syncReport.syncMode !== "string" || syncReport.syncMode !== targetEntry.syncMode) {
    throw new Error(
      `Strict gate failed: sync-report.json syncMode ("${String(syncReport.syncMode)}") must match target syncMode ("${targetEntry.syncMode}")`,
    );
  }

  // 2. Mandatory proof.json gates
  const proofPath = NodePath.join(bundleDir, "proof.json");
  const proofStat = lstatIfExists(proofPath);
  if (!proofStat || proofStat.isSymbolicLink() || !proofStat.isFile()) {
    throw new Error(`Required proof.json must exist as a regular non-symlink file: "${proofPath}"`);
  }
  const proofSha256 = sha256FileSync(proofPath);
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
  if (proof.schemaVersion !== 1) {
    throw new Error(
      `Invalid proof.json: schemaVersion must be 1 (got ${String(proof.schemaVersion)})`,
    );
  }
  if (
    typeof proof.upstreamCommit !== "string" ||
    !commitsMatch(proof.upstreamCommit, appCommit) ||
    !commitsMatch(proof.upstreamCommit, targetEntry.commit)
  ) {
    throw new Error(
      `proof.json upstreamCommit ("${String(proof.upstreamCommit)}") does not match app/target commit ("${targetEntry.commit}")`,
    );
  }
  if (typeof proof.toolCommit !== "string" || !COMMIT_HASH_PATTERN.test(proof.toolCommit.trim())) {
    throw new Error(
      `Invalid proof.json toolCommit ("${String(proof.toolCommit)}"): expected 7-40 hex characters`,
    );
  }
  if (
    typeof proof.target !== "string" ||
    (proof.target !== targetKey && proof.target !== targetEntry.version)
  ) {
    throw new Error(
      `proof.json target ("${String(proof.target)}") must match "${targetKey}" or "${targetEntry.version}"`,
    );
  }
  if (typeof proof.syncMode !== "string" || proof.syncMode !== targetEntry.syncMode) {
    throw new Error(
      `proof.json syncMode ("${String(proof.syncMode)}") must match target syncMode ("${targetEntry.syncMode}")`,
    );
  }
  if (
    typeof proof.manifestSha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(proof.manifestSha256.trim()) ||
    proof.manifestSha256.trim().toLowerCase() !== bundleVerification.manifestSha256
  ) {
    throw new Error(
      `proof.json manifestSha256 mismatch: expected ${bundleVerification.manifestSha256}, got ${String(proof.manifestSha256)}`,
    );
  }
  if (
    typeof proof.syncReportSha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(proof.syncReportSha256.trim()) ||
    proof.syncReportSha256.trim().toLowerCase() !== syncReportSha256
  ) {
    throw new Error(
      `proof.json syncReportSha256 is required and must match sync-report.json (${syncReportSha256}), got ${String(proof.syncReportSha256)}`,
    );
  }
  if (proof.combinedPatchSha256 !== undefined && proof.combinedPatchSha256 !== null) {
    if (
      typeof proof.combinedPatchSha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(proof.combinedPatchSha256.trim())
    ) {
      throw new Error(
        `Invalid proof.json combinedPatchSha256: "${String(proof.combinedPatchSha256)}"`,
      );
    }
    const combinedPatchPath = NodePath.join(bundleDir, "combined.patch");
    const patchStat = lstatIfExists(combinedPatchPath);
    if (!patchStat || patchStat.isSymbolicLink() || !patchStat.isFile()) {
      throw new Error(
        `proof.json specifies combinedPatchSha256, but combined.patch is missing or not a regular non-symlink file`,
      );
    }
    const actualPatchSha = sha256FileSync(combinedPatchPath);
    if (actualPatchSha !== proof.combinedPatchSha256.trim().toLowerCase()) {
      throw new Error(
        `proof.json combinedPatchSha256 mismatch: expected ${proof.combinedPatchSha256.trim().toLowerCase()}, got ${actualPatchSha}`,
      );
    }
  }

  if (!Array.isArray(proof.requiredFeatureIds)) {
    throw new Error("proof.json missing requiredFeatureIds array");
  }
  const reqSet = new Set(proof.requiredFeatureIds);
  const missingReq = targetEntry.requiredFeatureIds.filter((id) => !reqSet.has(id));
  if (missingReq.length > 0) {
    throw new Error(
      `proof.json requiredFeatureIds missing required feature(s): ${missingReq.join(", ")}`,
    );
  }
  if (!Array.isArray(proof.includedFeatureIds)) {
    throw new Error("proof.json missing includedFeatureIds array");
  }
  const incSet = new Set(proof.includedFeatureIds);
  const missingInc = targetEntry.requiredFeatureIds.filter((id) => !incSet.has(id));
  if (missingInc.length > 0) {
    throw new Error(
      `proof.json includedFeatureIds missing required feature(s): ${missingInc.join(", ")}`,
    );
  }
  if (proof.distFileCount !== bundleVerification.distManifestMap.size) {
    throw new Error(
      `proof.json distFileCount (${String(proof.distFileCount)}) does not match dist manifest count (${bundleVerification.distManifestMap.size})`,
    );
  }

  // 3. DesktopCustomFrontend.ts contract: dist/index.html must be listed, regular, non-symlink, non-empty, and inside realDistDir
  if (!bundleVerification.distManifestMap.has("index.html")) {
    throw new Error('Bundle dist/ is missing required "index.html" entry in MANIFEST.sha256');
  }
  const indexPath = NodePath.join(distDir, "index.html");
  const indexStat = lstatIfExists(indexPath);
  if (!indexStat || indexStat.isSymbolicLink() || !indexStat.isFile()) {
    throw new Error(`Bundle dist/index.html must be a regular non-symlink file: "${indexPath}"`);
  }
  if (indexStat.size <= 0) {
    throw new Error(`Bundle dist/index.html must not be empty: "${indexPath}"`);
  }
  const realDistDir = NodeFS.realpathSync(distDir);
  const realIndexPath = NodeFS.realpathSync(indexPath);
  if (!isStrictlyWithinDir(realDistDir, realIndexPath)) {
    throw new Error(`Bundle dist/index.html resolves outside dist directory ("${realIndexPath}")`);
  }

  return {
    toolCommit: proof.toolCommit.trim().toLowerCase(),
    upstreamCommit: proof.upstreamCommit.trim().toLowerCase(),
    syncReportSha256,
    proofSha256,
    manifestSha256: bundleVerification.manifestSha256,
    distFileCount: bundleVerification.distManifestMap.size,
    requiredFeatureIds: [...targetEntry.requiredFeatureIds],
  };
}

function extractDistManifestFromFile(manifestPath) {
  const entries = parseSha256SumsFile(NodeFS.readFileSync(manifestPath, "utf8"), "MANIFEST.sha256");
  const hasDistPrefix = [...entries.keys()].some((entry) => entry.startsWith("dist/"));
  const distMap = new Map();
  let syncReportExpectedSha = null;

  for (const [entryPath, expectedSha] of entries.entries()) {
    if (hasDistPrefix) {
      if (entryPath.startsWith("dist/")) {
        const distRel = entryPath.slice("dist/".length);
        if (distRel.length === 0) {
          throw new Error(`Invalid dist entry in MANIFEST.sha256: "${entryPath}"`);
        }
        distMap.set(distRel, expectedSha);
      } else if (entryPath === "sync-report.json") {
        syncReportExpectedSha = expectedSha;
      }
    } else {
      distMap.set(entryPath, expectedSha);
    }
  }
  return { distMap, syncReportExpectedSha };
}

function collectRegularFilesNoSymlinks(rootDir) {
  const realRoot = verifyNoSymlinksOrSpecialsRecursive(rootDir, "release dist");
  const files = [];
  const walk = (currentDir, currentRel) => {
    const names = NodeFS.readdirSync(currentDir).sort(compareCodepoints);
    for (const name of names) {
      const absPath = NodePath.join(currentDir, name);
      const relPath = currentRel ? `${currentRel}/${name}` : name;
      const stat = NodeFS.lstatSync(absPath);
      if (stat.isDirectory()) {
        walk(absPath, relPath);
      } else if (stat.isFile()) {
        files.push({ relPath, absPath, size: stat.size });
      }
    }
  };
  walk(rootDir, "");
  return { realRoot, files };
}

export function verifyManagedReleaseIntegrity({
  releaseDir,
  expectedDistManifestMap = null,
  expectedManifestSha256 = null,
  expectedProofSha256 = null,
  expectedSyncReportSha256 = null,
  expectedDistFileCount = null,
}) {
  try {
    const relStat = lstatIfExists(releaseDir);
    if (!relStat) {
      return {
        intact: false,
        releaseDir,
        distDir: NodePath.join(releaseDir, "dist"),
        verifiedFileCount: 0,
        reason: `Release directory missing: "${releaseDir}"`,
      };
    }
    if (relStat.isSymbolicLink() || !relStat.isDirectory()) {
      return {
        intact: false,
        releaseDir,
        distDir: NodePath.join(releaseDir, "dist"),
        verifiedFileCount: 0,
        reason: `Release directory is not a regular directory: "${releaseDir}"`,
      };
    }
    checkOwnedByCurrentUser(relStat, "release directory", releaseDir);
    if ((relStat.mode & 0o077) !== 0) {
      return {
        intact: false,
        releaseDir,
        distDir: NodePath.join(releaseDir, "dist"),
        verifiedFileCount: 0,
        reason: `Release directory has unsafe permissions 0o${(relStat.mode & 0o777).toString(8)}`,
      };
    }

    const realReleaseDir = verifyNoSymlinksOrSpecialsRecursive(releaseDir, "managed release");
    const manifestPath = NodePath.join(realReleaseDir, "MANIFEST.sha256");
    const syncReportPath = NodePath.join(realReleaseDir, "sync-report.json");
    const proofPath = NodePath.join(realReleaseDir, "proof.json");
    const distDir = NodePath.join(realReleaseDir, "dist");

    for (const [name, p] of [
      ["MANIFEST.sha256", manifestPath],
      ["sync-report.json", syncReportPath],
      ["proof.json", proofPath],
    ]) {
      const st = lstatIfExists(p);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        return {
          intact: false,
          releaseDir: realReleaseDir,
          distDir,
          verifiedFileCount: 0,
          reason: `Missing or invalid ${name} in managed release`,
        };
      }
    }

    const actualManifestSha = sha256FileSync(manifestPath);
    if (expectedManifestSha256 && actualManifestSha !== expectedManifestSha256) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `MANIFEST.sha256 mismatch in managed release (expected ${expectedManifestSha256}, got ${actualManifestSha})`,
      };
    }

    const actualSyncReportSha = sha256FileSync(syncReportPath);
    if (expectedSyncReportSha256 && actualSyncReportSha !== expectedSyncReportSha256) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `sync-report.json mismatch in managed release`,
      };
    }

    const actualProofSha = sha256FileSync(proofPath);
    if (expectedProofSha256 && actualProofSha !== expectedProofSha256) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `proof.json mismatch in managed release`,
      };
    }

    const proof = JSON.parse(NodeFS.readFileSync(proofPath, "utf8"));
    if (
      !isPlainObject(proof) ||
      typeof proof.manifestSha256 !== "string" ||
      proof.manifestSha256.trim().toLowerCase() !== actualManifestSha
    ) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `proof.json manifestSha256 does not match MANIFEST.sha256 in managed release`,
      };
    }

    const { distMap, syncReportExpectedSha } = extractDistManifestFromFile(manifestPath);
    if (syncReportExpectedSha && syncReportExpectedSha !== actualSyncReportSha) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `sync-report.json does not match MANIFEST.sha256 in managed release`,
      };
    }

    const mapToVerify = expectedDistManifestMap || distMap;
    if (expectedDistManifestMap) {
      if (distMap.size !== expectedDistManifestMap.size) {
        return {
          intact: false,
          releaseDir: realReleaseDir,
          distDir,
          verifiedFileCount: 0,
          reason: `Managed release MANIFEST.sha256 entry count mismatch`,
        };
      }
      for (const [k, v] of expectedDistManifestMap.entries()) {
        if (distMap.get(k) !== v) {
          return {
            intact: false,
            releaseDir: realReleaseDir,
            distDir,
            verifiedFileCount: 0,
            reason: `Managed release MANIFEST.sha256 differs for "${k}"`,
          };
        }
      }
    }
    if (expectedDistFileCount !== null && mapToVerify.size !== expectedDistFileCount) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `Managed release dist file count (${mapToVerify.size}) does not match expected (${expectedDistFileCount})`,
      };
    }
    if (!mapToVerify.has("index.html")) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `Managed release MANIFEST.sha256 missing index.html`,
      };
    }

    const distStat = lstatIfExists(distDir);
    if (!distStat || distStat.isSymbolicLink() || !distStat.isDirectory()) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir,
        verifiedFileCount: 0,
        reason: `Managed release dist/ is missing or not a directory`,
      };
    }
    const { realRoot: realDistDir, files: actualFiles } = collectRegularFilesNoSymlinks(distDir);
    const actualByRel = new Map(actualFiles.map((f) => [f.relPath, f]));

    for (const actualFile of actualFiles) {
      if (!mapToVerify.has(actualFile.relPath)) {
        return {
          intact: false,
          releaseDir: realReleaseDir,
          distDir: realDistDir,
          verifiedFileCount: 0,
          reason: `Managed release dist/ contains extra unlisted file "${actualFile.relPath}"`,
        };
      }
    }

    for (const [relPath, expectedSha] of mapToVerify.entries()) {
      const file = actualByRel.get(relPath);
      if (!file) {
        return {
          intact: false,
          releaseDir: realReleaseDir,
          distDir: realDistDir,
          verifiedFileCount: 0,
          reason: `Managed release dist/ missing file "${relPath}"`,
        };
      }
      const actualSha = sha256FileSync(file.absPath);
      if (actualSha !== expectedSha) {
        return {
          intact: false,
          releaseDir: realReleaseDir,
          distDir: realDistDir,
          verifiedFileCount: 0,
          reason: `Managed release dist/${relPath} checksum mismatch (expected ${expectedSha}, got ${actualSha})`,
        };
      }
    }

    const indexFile = actualByRel.get("index.html");
    if (!indexFile || indexFile.size <= 0) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir: realDistDir,
        verifiedFileCount: 0,
        reason: `Managed release dist/index.html is missing or empty`,
      };
    }
    const realIndex = NodeFS.realpathSync(indexFile.absPath);
    if (!isStrictlyWithinDir(realDistDir, realIndex)) {
      return {
        intact: false,
        releaseDir: realReleaseDir,
        distDir: realDistDir,
        verifiedFileCount: 0,
        reason: `Managed release dist/index.html escapes dist directory`,
      };
    }

    return {
      intact: true,
      releaseDir: realReleaseDir,
      distDir: realDistDir,
      verifiedFileCount: mapToVerify.size,
      manifestSha256: actualManifestSha,
      syncReportSha256: actualSyncReportSha,
      proofSha256: actualProofSha,
      reason: null,
    };
  } catch (error) {
    return {
      intact: false,
      releaseDir,
      distDir: NodePath.join(releaseDir, "dist"),
      verifiedFileCount: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function deployStagedRelease({
  realReleasesDir,
  releaseId,
  releaseDir,
  bundleDir,
  distDir,
  distManifestMap,
  strictMeta,
  targetKey,
  version,
  deployedAt,
}) {
  const stageName = `.stage-${releaseId}-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const stageDir = NodePath.join(realReleasesDir, stageName);
  const stageDistDir = NodePath.join(stageDir, "dist");

  try {
    NodeFS.mkdirSync(stageDir, { mode: 0o700 });
    NodeFS.chmodSync(stageDir, 0o700);
    NodeFS.mkdirSync(stageDistDir, { mode: 0o700 });
    NodeFS.chmodSync(stageDistDir, 0o700);

    const sortedRelPaths = [...distManifestMap.keys()].sort(compareCodepoints);
    for (const relPath of sortedRelPaths) {
      const segments = relPath.split("/");
      let dirCursor = stageDistDir;
      for (let i = 0; i < segments.length - 1; i++) {
        dirCursor = NodePath.join(dirCursor, segments[i]);
        if (!NodeFS.existsSync(dirCursor)) {
          NodeFS.mkdirSync(dirCursor, { mode: 0o700 });
        }
        NodeFS.chmodSync(dirCursor, 0o700);
      }
      const srcFile = NodePath.join(distDir, ...segments);
      const destFile = NodePath.join(stageDistDir, ...segments);
      copyRegularFileFsyncSync(srcFile, destFile, 0o600);
    }

    for (const metaFile of ["MANIFEST.sha256", "sync-report.json", "proof.json"]) {
      copyRegularFileFsyncSync(
        NodePath.join(bundleDir, metaFile),
        NodePath.join(stageDir, metaFile),
        0o600,
      );
    }

    const releaseMeta = {
      schemaVersion: 1,
      releaseId,
      targetKey,
      version,
      upstreamCommit: strictMeta.upstreamCommit,
      toolCommit: strictMeta.toolCommit,
      manifestSha256: strictMeta.manifestSha256,
      syncReportSha256: strictMeta.syncReportSha256,
      proofSha256: strictMeta.proofSha256,
      distFileCount: strictMeta.distFileCount,
      requiredFeatureIds: strictMeta.requiredFeatureIds,
      deployedAt,
    };
    atomicWriteJsonSync(NodePath.join(stageDir, RELEASE_META_FILENAME), releaseMeta, 0o600);

    const stageCheck = verifyManagedReleaseIntegrity({
      releaseDir: stageDir,
      expectedDistManifestMap: distManifestMap,
      expectedManifestSha256: strictMeta.manifestSha256,
      expectedProofSha256: strictMeta.proofSha256,
      expectedSyncReportSha256: strictMeta.syncReportSha256,
      expectedDistFileCount: strictMeta.distFileCount,
    });
    if (!stageCheck.intact) {
      throw new Error(`Staged release integrity verification failed: ${stageCheck.reason}`);
    }

    bestEffortFsyncDirSync(stageDistDir);
    bestEffortFsyncDirSync(stageDir);
    NodeFS.renameSync(stageDir, releaseDir);
    bestEffortFsyncDirSync(realReleasesDir);

    const realReleaseDir = NodeFS.realpathSync(releaseDir);
    const realDistDir = NodeFS.realpathSync(NodePath.join(realReleaseDir, "dist"));
    if (
      !isStrictlyWithinDir(realReleasesDir, realReleaseDir) ||
      !isStrictlyWithinDir(realReleaseDir, realDistDir)
    ) {
      throw new Error(`Deployed release path escaped managed store "${realReleasesDir}"`);
    }
    return { realReleaseDir, realDistDir };
  } catch (error) {
    try {
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

function verifySettingsUnchangedBeforeWrite(settingsRead) {
  const { resolved, fileStat } = validateSettingsPathNotSymlink(settingsRead.path, {
    t3HomeDir: settingsRead.t3HomeDir ?? null,
  });
  if (!settingsRead.exists) {
    if (fileStat !== null) {
      throw new Error(
        `TOCTOU conflict: desktop-settings.json "${resolved}" was created concurrently after preflight`,
      );
    }
    return;
  }
  if (!fileStat) {
    throw new Error(
      `TOCTOU conflict: desktop-settings.json "${resolved}" was deleted concurrently after preflight`,
    );
  }
  const currentSha = sha256FileSync(resolved);
  if (currentSha !== settingsRead.rawSha256) {
    throw new Error(
      `TOCTOU conflict: desktop-settings.json "${resolved}" changed concurrently after preflight (expected ${settingsRead.rawSha256}, got ${currentSha})`,
    );
  }
}

function verifyStateUnchangedBeforeWrite(managedState) {
  const stat = lstatIfExists(managedState.statePath);
  if (!managedState.exists) {
    if (stat !== null) {
      throw new Error(
        `TOCTOU conflict: state.json "${managedState.statePath}" was created concurrently after preflight`,
      );
    }
    return;
  }
  if (!stat) {
    throw new Error(
      `TOCTOU conflict: state.json "${managedState.statePath}" was deleted concurrently after preflight`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `TOCTOU conflict: state.json "${managedState.statePath}" is no longer a regular non-symlink file`,
    );
  }
  const currentSha = sha256FileSync(managedState.statePath);
  if (currentSha !== managedState.rawSha256) {
    throw new Error(
      `TOCTOU conflict: state.json "${managedState.statePath}" changed concurrently after preflight (expected ${managedState.rawSha256}, got ${currentSha})`,
    );
  }
}

function rollbackSettingsFile(settingsRead) {
  let rolledBack = false;
  let rollbackVerified = false;
  let rollbackError = null;
  try {
    if (settingsRead.exists) {
      atomicWriteBufferSync(settingsRead.path, settingsRead.rawBytes, settingsRead.mode ?? 0o600);
      rolledBack = true;
      const restoredSha = sha256FileSync(settingsRead.path);
      rollbackVerified = restoredSha === settingsRead.rawSha256;
    } else {
      NodeFS.rmSync(settingsRead.path, { force: true });
      rolledBack = true;
      rollbackVerified = lstatIfExists(settingsRead.path) === null;
    }
  } catch (error) {
    rollbackError = error instanceof Error ? error.message : String(error);
  }
  return { rolledBack, rollbackVerified, rollbackError };
}

function getIsoTimestamp(deps) {
  if (typeof deps?.now === "function") {
    const val = deps.now();
    return val instanceof Date ? val.toISOString() : String(val);
  }
  return new Date().toISOString();
}

function runStatusMode({
  options,
  effectiveAppPath,
  asarPath,
  settingsPath,
  t3HomeDir,
  storeDir,
  homeDir,
  deps,
}) {
  let storeLayout;
  try {
    storeLayout = validateStoreDirSafety({ storeDir, settingsPath, t3HomeDir, homeDir });
  } catch (error) {
    return {
      ok: false,
      mode: "status",
      status: "invalid_store_dir",
      failedGate: "store_dir",
      changed: false,
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let desktopRunning = false;
  let runningProcesses = [];
  let processInspectionError = null;
  try {
    const procCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, deps);
    desktopRunning = procCheck.running;
    runningProcesses = procCheck.matches;
  } catch (error) {
    processInspectionError = error instanceof Error ? error.message : String(error);
  }

  const installedApp = inspectInstalledAppReadOnly({
    appPath: effectiveAppPath,
    asarPath,
    targetRef: options.targetRef,
    targetsPath: options.targetsPath,
  });

  let settingsInfo;
  let settingsRead = null;
  try {
    settingsRead = readDesktopSettings(settingsPath, { t3HomeDir });
    settingsInfo = {
      path: settingsRead.path,
      canonicalPath: settingsRead.canonicalPath,
      exists: settingsRead.exists,
      valid: true,
      hadCustomFrontendKey: settingsRead.hadCustomFrontendKey,
      customFrontend: settingsRead.hadCustomFrontendKey ? settingsRead.customFrontend : null,
      error: null,
    };
  } catch (error) {
    const resolvedSettings = NodePath.resolve(settingsPath);
    let safeCanonical = resolvedSettings;
    try {
      safeCanonical = canonicalizePath(resolvedSettings);
    } catch {
      safeCanonical = resolvedSettings;
    }
    let safeExists = false;
    try {
      safeExists = lstatIfExists(resolvedSettings) !== null;
    } catch {
      safeExists = false;
    }
    settingsInfo = {
      path: resolvedSettings,
      canonicalPath: safeCanonical,
      exists: safeExists,
      valid: false,
      hadCustomFrontendKey: false,
      customFrontend: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let stateInfo;
  let managedState = null;
  try {
    managedState = readManagedState({
      storeLayout,
      canonicalSettingsPath: settingsInfo.canonicalPath,
    });
    const st = managedState.state;
    stateInfo = {
      path: storeLayout.statePath,
      exists: managedState.exists,
      valid: true,
      status: st ? st.status : "unmanaged",
      active: st ? st.active : null,
      previousCustomFrontend: st ? st.previousCustomFrontend : null,
      updatedAt: st ? st.updatedAt : null,
      lastRestoredAt: st ? st.lastRestoredAt : null,
      lastRestoredFromReleaseId: st ? st.lastRestoredFromReleaseId : null,
      error: null,
    };
  } catch (error) {
    let safeStateExists = false;
    try {
      safeStateExists = lstatIfExists(storeLayout.statePath) !== null;
    } catch {
      safeStateExists = false;
    }
    stateInfo = {
      path: storeLayout.statePath,
      exists: safeStateExists,
      valid: false,
      status: "corrupted",
      active: null,
      previousCustomFrontend: null,
      updatedAt: null,
      lastRestoredAt: null,
      lastRestoredFromReleaseId: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let activeReleaseIntegrity = null;
  let appVersionMismatch = false;
  let externalSettingsModification = false;
  const driftReasons = [];

  if (!settingsInfo.valid) {
    driftReasons.push(`settings_corrupted: ${settingsInfo.error}`);
  }
  if (!stateInfo.valid) {
    driftReasons.push(`state_corrupted: ${stateInfo.error}`);
  }

  if (stateInfo.valid && stateInfo.status === "active" && stateInfo.active) {
    const act = stateInfo.active;
    activeReleaseIntegrity = verifyManagedReleaseIntegrity({
      releaseDir: act.releaseDir,
      expectedManifestSha256: act.manifestSha256,
      expectedProofSha256: act.proofSha256,
      expectedSyncReportSha256: act.syncReportSha256,
      expectedDistFileCount: act.distFileCount,
    });
    if (!activeReleaseIntegrity.intact) {
      driftReasons.push(`active_release_corrupted: ${activeReleaseIntegrity.reason}`);
    }

    if (settingsRead) {
      const expected = { directory: act.distDir };
      if (
        !settingsRead.hadCustomFrontendKey ||
        !customFrontendEquals(settingsRead.customFrontend, expected)
      ) {
        externalSettingsModification = true;
        driftReasons.push(
          `external_settings_modification: desktop-settings.json customFrontend does not match active release "${act.distDir}"`,
        );
      }
    }

    if (!installedApp.valid) {
      appVersionMismatch = true;
      if (
        installedApp.exists &&
        installedApp.version &&
        installedApp.t3codeCommitHash &&
        (installedApp.version !== act.version ||
          !commitsMatch(installedApp.t3codeCommitHash, act.upstreamCommit))
      ) {
        driftReasons.push(
          `app_version_mismatch: active release targets ${act.version}@${act.upstreamCommit.slice(0, 12)}, installed app is ${installedApp.version}@${installedApp.t3codeCommitHash.slice(0, 12)}`,
        );
      } else {
        driftReasons.push(
          `app_invalid: ${installedApp.error || "installed app failed verification"}`,
        );
      }
    } else if (
      installedApp.version !== act.version ||
      !commitsMatch(installedApp.t3codeCommitHash, act.upstreamCommit) ||
      installedApp.plistMatchesAsar === false
    ) {
      appVersionMismatch = true;
      driftReasons.push(
        `app_version_mismatch: active release targets ${act.version}@${act.upstreamCommit.slice(0, 12)}, installed app is ${installedApp.version || "missing"}@${installedApp.t3codeCommitHash ? installedApp.t3codeCommitHash.slice(0, 12) : "missing"}`,
      );
    }
  } else if (stateInfo.valid && stateInfo.status === "restored" && settingsRead) {
    if (!settingsMatchesPrevious(settingsRead, stateInfo.previousCustomFrontend)) {
      externalSettingsModification = true;
      driftReasons.push(
        "external_settings_modification: desktop-settings.json customFrontend was changed after restore",
      );
    }
  }

  const activeReleaseCorrupted = Boolean(activeReleaseIntegrity && !activeReleaseIntegrity.intact);
  const drift = {
    hasDrift: driftReasons.length > 0,
    reasons: driftReasons,
    externalSettingsModification,
    activeReleaseCorrupted,
    appVersionMismatch,
    settingsCorrupted: !settingsInfo.valid,
    stateCorrupted: !stateInfo.valid,
  };

  let overallStatus = stateInfo.status;
  if (!settingsInfo.valid) {
    overallStatus = "corrupted_settings";
  } else if (!stateInfo.valid) {
    overallStatus = "corrupted_state";
  } else if (stateInfo.status === "active" && drift.hasDrift) {
    overallStatus = "active_with_drift";
  } else if (stateInfo.status === "restored" && drift.hasDrift) {
    overallStatus = "restored_with_drift";
  }

  return {
    ok: true,
    mode: "status",
    status: overallStatus,
    changed: false,
    exitCode: 0,
    storeDir: storeLayout.storeDir,
    desktopRunning,
    runningProcesses,
    processInspectionError,
    installedApp,
    appVersionMismatch,
    settings: settingsInfo,
    state: stateInfo,
    activeReleaseIntegrity,
    drift,
  };
}

function runRestoreMode({
  options,
  effectiveAppPath,
  asarPath,
  settingsPath,
  t3HomeDir,
  storeDir,
  homeDir,
  deps,
}) {
  const fail = (failedGate, error, extra = {}) => ({
    ok: false,
    mode: "restore",
    status: "preflight_failed",
    failedGate,
    changed: false,
    exitCode: 1,
    settingsPath: NodePath.resolve(settingsPath),
    storeDir: NodePath.resolve(storeDir),
    ...extra,
    error: error instanceof Error ? error.message : String(error),
  });

  let storeLayout;
  try {
    storeLayout = validateStoreDirSafety({ storeDir, settingsPath, t3HomeDir, homeDir });
  } catch (error) {
    return fail("store_dir", error);
  }

  let procCheck;
  try {
    procCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, deps);
  } catch (error) {
    return fail("running_process", error);
  }
  if (procCheck.running) {
    return fail(
      "running_process",
      `Target T3 Code Desktop app is currently running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}). Quit T3 Code manually before running --restore.`,
      { runningProcesses: procCheck.matches },
    );
  }

  let settingsRead;
  try {
    settingsRead = readDesktopSettings(settingsPath, { t3HomeDir });
  } catch (error) {
    return fail("settings_validation", error);
  }

  let managedState;
  try {
    managedState = readManagedState({
      storeLayout,
      canonicalSettingsPath: settingsRead.canonicalPath,
    });
  } catch (error) {
    return fail("state_validation", error);
  }

  if (!managedState.exists || !managedState.state) {
    return fail(
      "state_missing",
      `No managed K3 custom frontend state found at "${storeLayout.statePath}"`,
    );
  }

  const state = managedState.state;
  const prev = state.previousCustomFrontend;

  if (state.status === "restored") {
    if (!settingsMatchesPrevious(settingsRead, prev)) {
      return fail(
        "external_modification",
        `desktop-settings.json customFrontend was modified externally after restore; refusing to overwrite`,
      );
    }
    return {
      ok: true,
      mode: "restore",
      status: "already_restored",
      changed: false,
      exitCode: 0,
      settingsPath: settingsRead.path,
      statePath: storeLayout.statePath,
      storeDir: storeLayout.storeDir,
      previousCustomFrontend: prev,
    };
  }

  // state.status === "active"
  const expectedActive = { directory: state.active.distDir };
  if (
    !settingsRead.hadCustomFrontendKey ||
    !customFrontendEquals(settingsRead.customFrontend, expectedActive)
  ) {
    return fail(
      "external_modification",
      `desktop-settings.json customFrontend was modified externally (expected { directory: "${state.active.distDir}" }); refusing --restore`,
    );
  }

  try {
    assertWritableDir(storeLayout.storeDir, "--store-dir");
    assertWritableDir(NodePath.dirname(settingsRead.path), "desktop-settings.json");
  } catch (error) {
    return fail("write_permission", error);
  }

  const nextDoc = { ...settingsRead.doc };
  let shouldDeleteSettingsFile = false;
  if (!prev.hadKey || prev.value === null) {
    delete nextDoc.customFrontend;
    if (!prev.settingsFileExisted && Object.keys(nextDoc).length === 0) {
      shouldDeleteSettingsFile = true;
    }
  } else {
    nextDoc.customFrontend = structuredClone(prev.value);
  }

  if (options.dryRun) {
    return {
      ok: true,
      mode: "restore",
      status: "dry_run_ok",
      changed: false,
      exitCode: 0,
      settingsPath: settingsRead.path,
      statePath: storeLayout.statePath,
      storeDir: storeLayout.storeDir,
      restoredFromReleaseId: state.active.releaseId,
      willDeleteSettingsFile: shouldDeleteSettingsFile,
      previousCustomFrontend: prev,
    };
  }

  // TOCTOU re-checks immediately before modifying desktop-settings.json
  try {
    if (typeof deps.beforeSettingsWrite === "function") {
      deps.beforeSettingsWrite({
        mode: "restore",
        settingsPath: settingsRead.path,
        statePath: storeLayout.statePath,
      });
    }
    const recheckProc = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, deps);
    if (recheckProc.running) {
      return fail(
        "running_process",
        `T3 Code Desktop started running before settings restore (PIDs: ${recheckProc.matches.map((m) => m.pid).join(", ")}); aborted without modifying settings.`,
        { runningProcesses: recheckProc.matches },
      );
    }
    verifySettingsUnchangedBeforeWrite(settingsRead);
  } catch (error) {
    return fail("settings_toctou", error);
  }

  try {
    if (shouldDeleteSettingsFile) {
      NodeFS.rmSync(settingsRead.path, { force: false });
      bestEffortFsyncDirSync(NodePath.dirname(settingsRead.path));
    } else {
      NodeFS.mkdirSync(NodePath.dirname(settingsRead.path), { recursive: true });
      atomicWriteJsonSync(settingsRead.path, nextDoc, settingsRead.mode ?? 0o600);
    }
  } catch (error) {
    return fail("settings_write", error);
  }

  const nowIso = getIsoTimestamp(deps);
  const nextState = {
    schemaVersion: 1,
    kind: STATE_KIND,
    status: "restored",
    updatedAt: nowIso,
    settingsPath: settingsRead.canonicalPath,
    previousCustomFrontend: prev,
    active: null,
    lastRestoredAt: nowIso,
    lastRestoredFromReleaseId: state.active.releaseId,
  };

  try {
    if (typeof deps.beforeStateWrite === "function") {
      deps.beforeStateWrite({
        mode: "restore",
        settingsPath: settingsRead.path,
        statePath: storeLayout.statePath,
      });
    }
    verifyStateUnchangedBeforeWrite(managedState);
    atomicWriteJsonSync(storeLayout.statePath, nextState, 0o600);
  } catch (stateError) {
    const rb = rollbackSettingsFile(settingsRead);
    return {
      ok: false,
      mode: "restore",
      status: rb.rollbackVerified ? "rolled_back" : "rollback_failed",
      failedGate: "state_write",
      changed: !rb.rollbackVerified,
      rolledBack: rb.rolledBack,
      rollbackVerified: rb.rollbackVerified,
      rollbackError: rb.rollbackError,
      exitCode: 1,
      settingsPath: settingsRead.path,
      statePath: storeLayout.statePath,
      storeDir: storeLayout.storeDir,
      error: stateError instanceof Error ? stateError.message : String(stateError),
    };
  }

  return {
    ok: true,
    mode: "restore",
    status: "restored",
    changed: true,
    exitCode: 0,
    settingsPath: settingsRead.path,
    statePath: storeLayout.statePath,
    storeDir: storeLayout.storeDir,
    restoredFromReleaseId: state.active.releaseId,
    deletedSettingsFile: shouldDeleteSettingsFile,
    previousCustomFrontend: prev,
    state: nextState,
  };
}

function runApplyMode({
  options,
  effectiveAppPath,
  asarPath,
  settingsPath,
  t3HomeDir,
  storeDir,
  homeDir,
  deps,
}) {
  const fail = (failedGate, error, extra = {}) => ({
    ok: false,
    mode: "apply",
    status: "preflight_failed",
    failedGate,
    changed: false,
    exitCode: 1,
    appPath: effectiveAppPath ?? null,
    asarPath,
    settingsPath: NodePath.resolve(settingsPath),
    storeDir: NodePath.resolve(storeDir),
    ...extra,
    error: error instanceof Error ? error.message : String(error),
  });

  const minFreeMarginBytes =
    typeof deps.minFreeMarginBytes === "number"
      ? deps.minFreeMarginBytes
      : DEFAULT_MIN_FREE_MARGIN_BYTES;

  let storeLayout;
  try {
    storeLayout = validateStoreDirSafety({ storeDir, settingsPath, t3HomeDir, homeDir });
  } catch (error) {
    return fail("store_dir", error);
  }

  let settingsRead;
  try {
    settingsRead = readDesktopSettings(settingsPath, { t3HomeDir });
  } catch (error) {
    return fail("settings_validation", error);
  }

  let managedState;
  try {
    managedState = readManagedState({
      storeLayout,
      canonicalSettingsPath: settingsRead.canonicalPath,
    });
  } catch (error) {
    return fail("state_validation", error);
  }

  // External modification guard if already active
  if (managedState.state?.status === "active") {
    const expectedActive = { directory: managedState.state.active.distDir };
    if (
      !settingsRead.hadCustomFrontendKey ||
      !customFrontendEquals(settingsRead.customFrontend, expectedActive)
    ) {
      return fail(
        "external_modification",
        `desktop-settings.json customFrontend was modified externally (expected { directory: "${managedState.state.active.distDir}" }); refusing to overwrite`,
      );
    }
  }

  let procCheck;
  try {
    procCheck = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, deps);
  } catch (error) {
    return fail("running_process", error);
  }
  if (procCheck.running) {
    return fail(
      "running_process",
      `Target T3 Code Desktop app is currently running (PIDs: ${procCheck.matches.map((m) => m.pid).join(", ")}). Quit T3 Code manually before applying custom frontend.`,
      { runningProcesses: procCheck.matches },
    );
  }

  // Read-only official app verification
  const appCheck = inspectInstalledAppReadOnly({
    appPath: effectiveAppPath,
    asarPath,
    targetRef: options.targetRef,
    targetsPath: options.targetsPath,
  });
  if (!appCheck.valid) {
    return fail(appCheck.failedGate || "app_verification", appCheck.error, {
      installedApp: appCheck,
    });
  }

  // Validate bundle path & reject symlinks BEFORE preparing bundle source
  let resolvedBundlePath;
  try {
    assertNonEmptyPathString(options.bundlePath, "--bundle");
    resolvedBundlePath = NodePath.resolve(options.bundlePath);
    verifyNoSymlinksOrSpecialsRecursive(resolvedBundlePath, "--bundle");
  } catch (error) {
    return fail("bundle_verification", error, { installedApp: appCheck });
  }

  let preparedBundle = null;
  try {
    try {
      preparedBundle = prepareBundleSource({
        bundlePath: resolvedBundlePath,
        allowUnbundledDist: false,
        deps,
      });
    } catch (error) {
      return fail("bundle_verification", error, { installedApp: appCheck });
    }

    let bundleVerification;
    let strictMeta;
    try {
      verifyNoSymlinksOrSpecialsRecursive(preparedBundle.bundleDir, "prepared bundle");
      bundleVerification = verifyBundleIntegrity({
        bundleDir: preparedBundle.bundleDir,
        distDir: preparedBundle.distDir,
        targetEntry: appCheck.target,
        appCommit: appCheck.t3codeCommitHash,
        unbundledDist: false,
      });
      strictMeta = verifyStrictBundleGates({
        bundleDir: preparedBundle.bundleDir,
        distDir: preparedBundle.distDir,
        bundleVerification,
        targetKey: appCheck.targetKey,
        targetEntry: appCheck.target,
        appCommit: appCheck.t3codeCommitHash,
      });
    } catch (error) {
      return fail("bundle_verification", error, { installedApp: appCheck });
    }

    const releaseId = `${appCheck.targetKey}-${strictMeta.upstreamCommit.slice(0, 12)}-${strictMeta.manifestSha256.slice(0, 12)}-${strictMeta.proofSha256.slice(0, 8)}`;
    if (!RELEASE_ID_PATTERN.test(releaseId) || releaseId === "." || releaseId === "..") {
      return fail("release_id", `Invalid release ID derived: "${releaseId}"`);
    }

    const plannedReleaseDir = NodePath.join(storeLayout.canonicalReleasesDir, releaseId);
    const plannedDistDir = NodePath.join(plannedReleaseDir, "dist");
    if (!isStrictlyWithinDir(storeLayout.canonicalReleasesDir, plannedReleaseDir)) {
      return fail("release_id", `Release directory escapes managed store: "${plannedReleaseDir}"`);
    }

    // Check existing release dir if already present
    let existingReleaseIntact = false;
    let existingRealReleaseDir = null;
    let existingRealDistDir = null;
    const rawReleasePath = NodePath.join(storeLayout.releasesDir, releaseId);
    const existingReleaseStat = lstatIfExists(rawReleasePath);
    if (existingReleaseStat !== null) {
      const existingCheck = verifyManagedReleaseIntegrity({
        releaseDir: rawReleasePath,
        expectedDistManifestMap: bundleVerification.distManifestMap,
        expectedManifestSha256: strictMeta.manifestSha256,
        expectedProofSha256: strictMeta.proofSha256,
        expectedSyncReportSha256: strictMeta.syncReportSha256,
        expectedDistFileCount: strictMeta.distFileCount,
      });
      if (!existingCheck.intact) {
        return fail(
          "managed_release_tampered",
          `Existing managed release "${rawReleasePath}" failed integrity check: ${existingCheck.reason}`,
          {
            installedApp: appCheck,
            releaseId,
            activeReleaseIntegrity: existingCheck,
          },
        );
      }
      existingReleaseIntact = true;
      existingRealReleaseDir = existingCheck.releaseDir;
      existingRealDistDir = existingCheck.distDir;
    }

    // Idempotent re-apply check: zero writes if already active on the exact same verified release
    if (
      existingReleaseIntact &&
      managedState.state?.status === "active" &&
      managedState.state.active.releaseId === releaseId &&
      settingsRead.hadCustomFrontendKey &&
      customFrontendEquals(settingsRead.customFrontend, { directory: existingRealDistDir })
    ) {
      return {
        ok: true,
        mode: "apply",
        status: "already_applied",
        changed: false,
        exitCode: 0,
        appPath: effectiveAppPath ?? null,
        asarPath,
        settingsPath: settingsRead.path,
        statePath: storeLayout.statePath,
        storeDir: storeLayout.storeDir,
        installedApp: appCheck,
        bundle: {
          mode: preparedBundle.mode,
          distFileCount: bundleVerification.distFileCount,
          distTotalBytes: bundleVerification.distTotalBytes,
          manifestSha256: strictMeta.manifestSha256,
          syncReportSha256: strictMeta.syncReportSha256,
          proofSha256: strictMeta.proofSha256,
          toolCommit: strictMeta.toolCommit,
        },
        release: {
          releaseId,
          releaseDir: existingRealReleaseDir,
          distDir: existingRealDistDir,
          reused: true,
        },
        state: managedState.state,
      };
    }

    // Check write permissions for storeDir and settings parent before dry-run return or deployment
    try {
      assertWritableDir(storeLayout.storeDir, "--store-dir");
      if (!existingReleaseIntact) {
        assertWritableDir(storeLayout.releasesDir, "releases directory");
      }
      assertWritableDir(NodePath.dirname(settingsRead.path), "desktop-settings.json");
    } catch (error) {
      return fail("write_permission", error, { installedApp: appCheck });
    }

    // Check disk space before dry-run return or deployment
    let diskCheck;
    try {
      const requiredBytes = existingReleaseIntact
        ? minFreeMarginBytes
        : bundleVerification.distTotalBytes * 2 + minFreeMarginBytes;
      diskCheck = checkDiskSpace({
        paths: [storeLayout.storeDir, NodePath.dirname(settingsRead.path)],
        requiredBytes,
        deps,
      });
    } catch (error) {
      return fail("disk_space", error, { installedApp: appCheck });
    }
    if (!diskCheck.ok) {
      return fail("disk_space", diskCheck.reason, {
        installedApp: appCheck,
        diskSpace: diskCheck,
      });
    }

    const previousCustomFrontend =
      managedState.state?.status === "active"
        ? structuredClone(managedState.state.previousCustomFrontend)
        : {
            settingsFileExisted: settingsRead.exists,
            hadKey: settingsRead.hadCustomFrontendKey,
            value: settingsRead.hadCustomFrontendKey
              ? structuredClone(settingsRead.customFrontend)
              : null,
          };

    const bundleSummary = {
      mode: preparedBundle.mode,
      distFileCount: bundleVerification.distFileCount,
      distTotalBytes: bundleVerification.distTotalBytes,
      manifestSha256: strictMeta.manifestSha256,
      syncReportSha256: strictMeta.syncReportSha256,
      proofSha256: strictMeta.proofSha256,
      toolCommit: strictMeta.toolCommit,
      requiredFeatureCount: strictMeta.requiredFeatureIds.length,
    };

    if (options.dryRun) {
      return {
        ok: true,
        mode: "apply",
        status: "dry_run_ok",
        changed: false,
        exitCode: 0,
        appPath: effectiveAppPath ?? null,
        asarPath,
        settingsPath: settingsRead.path,
        statePath: storeLayout.statePath,
        storeDir: storeLayout.storeDir,
        installedApp: appCheck,
        bundle: bundleSummary,
        diskSpace: diskCheck,
        release: {
          releaseId,
          releaseDir: existingRealReleaseDir ?? plannedReleaseDir,
          distDir: existingRealDistDir ?? plannedDistDir,
          reused: existingReleaseIntact,
        },
        previousCustomFrontend,
      };
    }

    // Create user-only store dirs and deploy (or reuse) versioned release
    const storeDirExistedBefore = lstatIfExists(storeLayout.storeDir) !== null;
    const releasesDirExistedBefore = lstatIfExists(storeLayout.releasesDir) !== null;
    let createdStoreDir = false;
    let createdReleasesDir = false;
    let deployedNewReleaseDir = null;

    const cleanupNewlyDeployedRelease = () => {
      if (deployedNewReleaseDir) {
        try {
          NodeFS.rmSync(deployedNewReleaseDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
        deployedNewReleaseDir = null;
      }
      if (createdReleasesDir) {
        try {
          if (NodeFS.readdirSync(storeLayout.releasesDir).length === 0) {
            NodeFS.rmdirSync(storeLayout.releasesDir);
          }
        } catch {
          // Ignore cleanup errors.
        }
        createdReleasesDir = false;
      }
      if (createdStoreDir) {
        try {
          if (NodeFS.readdirSync(storeLayout.storeDir).length === 0) {
            NodeFS.rmdirSync(storeLayout.storeDir);
          }
        } catch {
          // Ignore cleanup errors.
        }
        createdStoreDir = false;
      }
    };

    let realReleaseDir;
    let realDistDir;
    const nowIso = getIsoTimestamp(deps);
    try {
      const { realReleasesDir } = ensureManagedStoreDirs(storeLayout);
      createdStoreDir = !storeDirExistedBefore;
      createdReleasesDir = !releasesDirExistedBefore;
      if (existingReleaseIntact) {
        realReleaseDir = existingRealReleaseDir;
        realDistDir = existingRealDistDir;
      } else {
        const targetReleaseDir = NodePath.join(realReleasesDir, releaseId);
        const deployed = deployStagedRelease({
          realReleasesDir,
          releaseId,
          releaseDir: targetReleaseDir,
          bundleDir: preparedBundle.bundleDir,
          distDir: preparedBundle.distDir,
          distManifestMap: bundleVerification.distManifestMap,
          strictMeta,
          targetKey: appCheck.targetKey,
          version: appCheck.version,
          deployedAt: nowIso,
        });
        realReleaseDir = deployed.realReleaseDir;
        realDistDir = deployed.realDistDir;
        deployedNewReleaseDir = deployed.realReleaseDir;
      }
    } catch (error) {
      createdStoreDir = !storeDirExistedBefore && lstatIfExists(storeLayout.storeDir) !== null;
      createdReleasesDir =
        !releasesDirExistedBefore && lstatIfExists(storeLayout.releasesDir) !== null;
      cleanupNewlyDeployedRelease();
      return fail("release_deploy", error, {
        installedApp: appCheck,
        bundle: bundleSummary,
      });
    }

    // Canonical path contract with DesktopCustomFrontend.ts:
    // saved.directory MUST equal fs.realpathSync(saved.directory)
    const canonicalDistDir = NodeFS.realpathSync(realDistDir);
    if (canonicalDistDir !== realDistDir) {
      cleanupNewlyDeployedRelease();
      return fail(
        "release_deploy",
        `Deployed dist path is not canonical: "${realDistDir}" !== "${canonicalDistDir}"`,
      );
    }

    // TOCTOU re-checks immediately before modifying desktop-settings.json
    try {
      if (typeof deps.beforeSettingsWrite === "function") {
        deps.beforeSettingsWrite({
          mode: "apply",
          settingsPath: settingsRead.path,
          statePath: storeLayout.statePath,
          releaseDir: realReleaseDir,
          distDir: realDistDir,
        });
      }
      const recheckProc = inspectRunningProcesses({ appPath: effectiveAppPath, asarPath }, deps);
      if (recheckProc.running) {
        cleanupNewlyDeployedRelease();
        return fail(
          "running_process",
          `T3 Code Desktop started running before settings update (PIDs: ${recheckProc.matches.map((m) => m.pid).join(", ")}); aborted without modifying settings.`,
          { runningProcesses: recheckProc.matches },
        );
      }
      verifySettingsUnchangedBeforeWrite(settingsRead);
    } catch (error) {
      cleanupNewlyDeployedRelease();
      return fail("settings_toctou", error, {
        installedApp: appCheck,
        bundle: bundleSummary,
      });
    }

    const nextSettingsDoc = {
      ...settingsRead.doc,
      customFrontend: { directory: realDistDir },
    };

    try {
      const settingsDir = NodePath.dirname(settingsRead.path);
      NodeFS.mkdirSync(settingsDir, { recursive: true });
      const dirStat = NodeFS.lstatSync(settingsDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory settings parent "${settingsDir}"`);
      }
      atomicWriteJsonSync(settingsRead.path, nextSettingsDoc, settingsRead.mode ?? 0o600);
    } catch (error) {
      cleanupNewlyDeployedRelease();
      return fail("settings_write", error, {
        installedApp: appCheck,
        bundle: bundleSummary,
      });
    }

    const nextState = {
      schemaVersion: 1,
      kind: STATE_KIND,
      status: "active",
      updatedAt: nowIso,
      settingsPath: canonicalizePath(settingsRead.path),
      previousCustomFrontend,
      active: {
        releaseId,
        releaseDir: realReleaseDir,
        distDir: realDistDir,
        targetKey: appCheck.targetKey,
        version: appCheck.version,
        upstreamCommit: strictMeta.upstreamCommit,
        toolCommit: strictMeta.toolCommit,
        manifestSha256: strictMeta.manifestSha256,
        syncReportSha256: strictMeta.syncReportSha256,
        proofSha256: strictMeta.proofSha256,
        distFileCount: strictMeta.distFileCount,
        requiredFeatureIds: strictMeta.requiredFeatureIds,
        appliedAt: nowIso,
      },
      lastRestoredAt: managedState.state?.lastRestoredAt ?? null,
      lastRestoredFromReleaseId: managedState.state?.lastRestoredFromReleaseId ?? null,
    };

    try {
      if (typeof deps.beforeStateWrite === "function") {
        deps.beforeStateWrite({
          mode: "apply",
          settingsPath: settingsRead.path,
          statePath: storeLayout.statePath,
          releaseDir: realReleaseDir,
          distDir: realDistDir,
        });
      }
      verifyStateUnchangedBeforeWrite(managedState);
      atomicWriteJsonSync(storeLayout.statePath, nextState, 0o600);
    } catch (stateError) {
      const rb = rollbackSettingsFile(settingsRead);
      if (rb.rollbackVerified) {
        cleanupNewlyDeployedRelease();
      }
      return {
        ok: false,
        mode: "apply",
        status: rb.rollbackVerified ? "rolled_back" : "rollback_failed",
        failedGate: "state_write",
        changed: !rb.rollbackVerified,
        rolledBack: rb.rolledBack,
        rollbackVerified: rb.rollbackVerified,
        rollbackError: rb.rollbackError,
        exitCode: 1,
        appPath: effectiveAppPath ?? null,
        asarPath,
        settingsPath: settingsRead.path,
        statePath: storeLayout.statePath,
        storeDir: storeLayout.storeDir,
        installedApp: appCheck,
        bundle: bundleSummary,
        error: stateError instanceof Error ? stateError.message : String(stateError),
      };
    }

    return {
      ok: true,
      mode: "apply",
      status: "applied",
      changed: true,
      exitCode: 0,
      appPath: effectiveAppPath ?? null,
      asarPath,
      settingsPath: settingsRead.path,
      statePath: storeLayout.statePath,
      storeDir: storeLayout.storeDir,
      installedApp: appCheck,
      bundle: bundleSummary,
      diskSpace: diskCheck,
      release: {
        releaseId,
        releaseDir: realReleaseDir,
        distDir: realDistDir,
        reused: existingReleaseIntact,
      },
      previousCustomFrontend,
      state: nextState,
    };
  } finally {
    if (preparedBundle && typeof preparedBundle.cleanup === "function") {
      preparedBundle.cleanup();
    }
  }
}

export function runFrontendCommand(rawOptions = {}, _deps = {}) {
  const homeDir = _deps.homeDir || NodeOS.homedir();
  const env = _deps.env || process.env;

  const hasBundleOption = rawOptions.bundlePath !== undefined;
  const statusFlag = Boolean(rawOptions.status);
  const restoreFlag = Boolean(rawOptions.restore);
  const dryRunFlag = Boolean(rawOptions.dryRun);

  const modeCount = (hasBundleOption ? 1 : 0) + (statusFlag ? 1 : 0) + (restoreFlag ? 1 : 0);

  if (modeCount === 0) {
    return {
      ok: false,
      mode: null,
      status: "cli_error",
      failedGate: "cli_options",
      changed: false,
      exitCode: 1,
      error: "Exactly one mode is required: --bundle <DIR>, --status, or --restore",
    };
  }
  if (modeCount > 1) {
    return {
      ok: false,
      mode: null,
      status: "cli_error",
      failedGate: "cli_options",
      changed: false,
      exitCode: 1,
      error: "Options --bundle, --status, and --restore are mutually exclusive",
    };
  }
  if (statusFlag && dryRunFlag) {
    return {
      ok: false,
      mode: "status",
      status: "cli_error",
      failedGate: "cli_options",
      changed: false,
      exitCode: 1,
      error: "--dry-run cannot be combined with --status",
    };
  }

  const mode = statusFlag ? "status" : restoreFlag ? "restore" : "apply";

  let options;
  let settingsPath;
  let t3HomeDir;
  try {
    if (rawOptions.bundlePath !== undefined) {
      assertNonEmptyPathString(rawOptions.bundlePath, "--bundle");
    }
    if (rawOptions.appPath !== undefined) {
      assertNonEmptyPathString(rawOptions.appPath, "--app");
    }
    if (rawOptions.asarPath !== undefined) {
      assertNonEmptyPathString(rawOptions.asarPath, "--asar");
    }
    if (rawOptions.targetRef !== undefined) {
      assertNonEmptyPathString(rawOptions.targetRef, "--target");
    }
    if (rawOptions.targetsPath !== undefined) {
      assertNonEmptyPathString(rawOptions.targetsPath, "--targets-file");
    }
    if (rawOptions.settingsPath !== undefined) {
      assertNonEmptyPathString(rawOptions.settingsPath, "--settings");
    }
    if (rawOptions.t3Home !== undefined) {
      assertNonEmptyPathString(rawOptions.t3Home, "--t3-home");
    }
    if (rawOptions.storeDir !== undefined) {
      assertNonEmptyPathString(rawOptions.storeDir, "--store-dir");
    }

    options = {
      bundlePath: rawOptions.bundlePath,
      status: statusFlag,
      restore: restoreFlag,
      dryRun: dryRunFlag,
      appPath: rawOptions.appPath !== undefined ? rawOptions.appPath : DEFAULT_APP_PATH,
      asarPath: rawOptions.asarPath,
      targetRef: rawOptions.targetRef,
      targetsPath:
        rawOptions.targetsPath !== undefined ? rawOptions.targetsPath : DEFAULT_TARGETS_PATH,
      settingsPath: rawOptions.settingsPath,
      t3Home: rawOptions.t3Home,
      storeDir:
        rawOptions.storeDir !== undefined ? rawOptions.storeDir : resolveDefaultStoreDir(homeDir),
      json: Boolean(rawOptions.json),
    };

    settingsPath = resolveSettingsPath({
      settingsPath: options.settingsPath,
      t3Home: options.t3Home,
      homeDir,
      env,
    });
    t3HomeDir = resolveT3HomeDir({
      settingsPath: options.settingsPath,
      t3Home: options.t3Home,
      homeDir,
      env,
    });
  } catch (error) {
    return {
      ok: false,
      mode,
      status: "cli_error",
      failedGate: "cli_options",
      changed: false,
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const asarPath = resolveAsarPath({
    appPath: options.appPath,
    asarPath: options.asarPath,
  });
  const effectiveAppPath = options.asarPath
    ? inferAppPathFromAsar(asarPath)
    : NodePath.resolve(options.appPath);

  const ctx = {
    options,
    effectiveAppPath,
    asarPath,
    settingsPath,
    t3HomeDir,
    storeDir: options.storeDir,
    homeDir,
    deps: _deps,
  };

  if (options.status) {
    return runStatusMode(ctx);
  }
  if (options.restore) {
    return runRestoreMode(ctx);
  }
  return runApplyMode(ctx);
}

export function formatUsage() {
  return [
    "Usage: ./scripts/k3/k3 frontend --bundle <DIR> [--dry-run] [options]",
    "       ./scripts/k3/k3 frontend --status [options]",
    "       ./scripts/k3/k3 frontend --restore [--dry-run] [options]",
    "",
    "Safely apply, inspect, or roll back a verified K3 Web bundle using official T3 Code",
    "Desktop Custom Frontend (customFrontend.directory in desktop-settings.json), without",
    "modifying app.asar or invalidating the macOS code signature.",
    "",
    "Modes (mutually exclusive; exactly one required):",
    "  --bundle <DIR>          Verify official app & bundle, deploy to user-only versioned store,",
    "                          and atomically point customFrontend.directory to its canonical dist/",
    "  --status                Read-only inspection of running Desktop, app version, settings, state,",
    "                          active release integrity, and drift",
    "  --restore               Atomically restore previous customFrontend value in desktop-settings.json",
    "",
    "Options:",
    "  --dry-run               Run all preflight gates without writing files (--bundle / --restore only)",
    `  --app <path>            Path to official T3 Code .app (read-only; default: "${DEFAULT_APP_PATH}")`,
    "  --asar <path>           Direct read-only path to app.asar (overrides --app)",
    "  --target <ref>          Explicit official target from targets.json (e.g. v0.1.18)",
    "  --targets-file <path>   Override path to targets.json",
    "  --settings <path>       Explicit path to desktop-settings.json (overrides --t3-home / T3CODE_HOME)",
    "  --t3-home <path>        Override T3CODE_HOME (<t3-home>/userdata/desktop-settings.json)",
    "  --store-dir <path>      User-only persistent release store (default: ~/.local/share/t3code-k3-frontend)",
    "  --json                  Output structured JSON report",
    "  -h, --help              Show this help message",
  ].join("\n");
}

const VALUE_TAKING_FLAGS = new Set([
  "--bundle",
  "--app",
  "--asar",
  "--target",
  "--targets-file",
  "--settings",
  "--t3-home",
  "--store-dir",
]);

function detectJsonFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      return true;
    }
    if (VALUE_TAKING_FLAGS.has(arg)) {
      i += 1;
    }
  }
  return false;
}

export function parseCliArgs(argv) {
  const options = {
    bundlePath: undefined,
    status: false,
    restore: false,
    dryRun: false,
    appPath: DEFAULT_APP_PATH,
    asarPath: undefined,
    targetRef: undefined,
    targetsPath: DEFAULT_TARGETS_PATH,
    settingsPath: undefined,
    t3Home: undefined,
    storeDir: undefined,
    json: false,
    help: false,
  };

  const seenValueFlags = new Set();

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
      if (seenValueFlags.has(flag)) {
        throw new Error(`Duplicate option: ${flag}`);
      }
      seenValueFlags.add(flag);
      if (inlineValue !== undefined) {
        if (inlineValue.trim().length === 0) {
          throw new Error(`Missing value for option ${flag}`);
        }
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith("-")) {
        throw new Error(`Missing value for option ${flag}`);
      }
      i += 1;
      return next;
    };

    const rejectInlineValue = () => {
      if (inlineValue !== undefined) {
        throw new Error(`Option ${flag} does not accept a value`);
      }
    };

    switch (flag) {
      case "-h":
      case "--help":
        rejectInlineValue();
        options.help = true;
        break;
      case "--bundle":
        options.bundlePath = consumeValue();
        break;
      case "--status":
        rejectInlineValue();
        options.status = true;
        break;
      case "--restore":
        rejectInlineValue();
        options.restore = true;
        break;
      case "--dry-run":
        rejectInlineValue();
        options.dryRun = true;
        break;
      case "--app":
        options.appPath = consumeValue();
        break;
      case "--asar":
        options.asarPath = consumeValue();
        break;
      case "--target":
        options.targetRef = consumeValue();
        break;
      case "--targets-file":
        options.targetsPath = consumeValue();
        break;
      case "--settings":
        options.settingsPath = consumeValue();
        break;
      case "--t3-home":
        options.t3Home = consumeValue();
        break;
      case "--store-dir":
        options.storeDir = consumeValue();
        break;
      case "--json":
        rejectInlineValue();
        options.json = true;
        break;
      default:
        throw new Error(`Unknown option: ${rawArg}`);
    }
  }

  if (!options.help) {
    const modeCount =
      (options.bundlePath !== undefined ? 1 : 0) +
      (options.status ? 1 : 0) +
      (options.restore ? 1 : 0);
    if (modeCount === 0) {
      throw new Error("Exactly one mode is required: --bundle <DIR>, --status, or --restore");
    }
    if (modeCount > 1) {
      throw new Error("Options --bundle, --status, and --restore are mutually exclusive");
    }
    if (options.status && options.dryRun) {
      throw new Error("--dry-run cannot be combined with --status");
    }
  }

  return options;
}

export function formatHumanSummary(result) {
  const lines = [];
  const statusLabel = String(result.status || (result.ok ? "ok" : "failed")).toUpperCase();
  lines.push(`=== K3 Custom Frontend (${result.mode || "unknown"}): ${statusLabel} ===`);

  if (result.mode === "status") {
    if (result.storeDir) {
      lines.push(`  Store directory:  ${result.storeDir}`);
    }
    if (typeof result.desktopRunning === "boolean") {
      lines.push(`  Desktop running:  ${result.desktopRunning ? "YES" : "no"}`);
    }
    if (result.installedApp) {
      const app = result.installedApp;
      lines.push(
        `  Installed app:    ${app.exists ? `${app.version || "unknown"}@${app.t3codeCommitHash ? app.t3codeCommitHash.slice(0, 12) : "unknown"}` : "not found"} (${app.asarPath})`,
      );
    }
    if (result.settings) {
      lines.push(
        `  Settings file:    ${result.settings.path} (valid=${Boolean(result.settings.valid)})`,
      );
    }
    if (result.state) {
      lines.push(`  Managed state:    ${result.state.status} (${result.state.path})`);
      if (result.state.active) {
        lines.push(`  Active release:   ${result.state.active.releaseId}`);
        lines.push(`  Active distDir:   ${result.state.active.distDir}`);
      }
    }
    if (result.activeReleaseIntegrity) {
      lines.push(
        `  Release check:    ${result.activeReleaseIntegrity.intact ? `INTACT (${result.activeReleaseIntegrity.verifiedFileCount} files)` : `CORRUPTED (${result.activeReleaseIntegrity.reason})`}`,
      );
    }
    if (typeof result.appVersionMismatch === "boolean") {
      lines.push(`  App mismatch:     ${result.appVersionMismatch ? "YES" : "no"}`);
    }
    if (result.drift) {
      lines.push(`  Drift detected:   ${result.drift.hasDrift ? "YES" : "no"}`);
      if (result.drift.reasons?.length > 0) {
        for (const reason of result.drift.reasons) {
          lines.push(`    - ${reason}`);
        }
      }
    }
    if (!result.ok || result.error) {
      lines.push(`  Error [${result.failedGate || "error"}]: ${result.error || "Unknown error"}`);
    }
    return lines.join("\n");
  }

  if (result.settingsPath) lines.push(`  Settings file:    ${result.settingsPath}`);
  if (result.storeDir) lines.push(`  Store directory:  ${result.storeDir}`);
  if (result.installedApp?.targetKey) {
    lines.push(
      `  Official target:  ${result.installedApp.targetKey} (${result.installedApp.version}@${result.installedApp.t3codeCommitHash.slice(0, 12)})`,
    );
  }
  if (result.bundle) {
    lines.push(
      `  Bundle:           ${result.bundle.mode} (${result.bundle.distFileCount} dist files, ${formatBytes(result.bundle.distTotalBytes)})`,
    );
  }
  if (result.release) {
    lines.push(
      `  Release ID:       ${result.release.releaseId}${result.release.reused ? " (reused)" : ""}`,
    );
    lines.push(`  Custom frontend:  ${result.release.distDir}`);
  }
  if (result.restoredFromReleaseId) {
    lines.push(`  Restored from:    ${result.restoredFromReleaseId}`);
  }
  if (result.rolledBack) {
    lines.push(
      `  Rollback:         ${result.rollbackVerified ? "AUTOMATIC ROLLBACK VERIFIED" : "ROLLBACK FAILED"}`,
    );
  }
  if (result.error) {
    lines.push(`  Error [${result.failedGate || "error"}]: ${result.error}`);
  }
  lines.push(
    "  App signature:    UNTOUCHED (app.asar and macOS code signature are never modified)",
  );
  return lines.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  let wantsJson = detectJsonFlag(argv);
  try {
    const options = parseCliArgs(argv);
    wantsJson = options.json;
    if (options.help) {
      console.log(formatUsage());
      return 0;
    }

    const result = runFrontendCommand(options);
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
            failedGate: "cli_options",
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
