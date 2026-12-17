#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const DEFAULT_APP_PATH = "/Applications/T3 Code (Beta).app";
export const DEFAULT_CLIENT_PREFIX = "apps/server/dist/client";
export const ASAR_INTEGRITY_ALGORITHM = "SHA256";
export const ASAR_INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;

const COPY_CHUNK_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;
const MAX_PICKLE_SIZE = 0x7fffffff;
const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const NUMERIC_OFFSET_PATTERN = /^\d+$/;

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = NodePath.resolve(SCRIPT_DIR, "..", "..");
const IS_WINDOWS = NodePath.sep === "\\";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodepoints(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function align4(value) {
  return value + ((4 - (value % 4)) % 4);
}

export function normalizeVirtualPath(virtualPath) {
  if (typeof virtualPath !== "string") {
    throw new Error(`Invalid virtual path: expected string, got ${typeof virtualPath}`);
  }
  const normalized = virtualPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (normalized.length === 0) {
    return "";
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Invalid virtual path "${virtualPath}": forbidden path segment "${segment}"`);
    }
  }
  return segments.join("/");
}

function ensurePathWithinDir(baseDir, relativePosixPath) {
  const resolvedBase = NodePath.resolve(baseDir);
  const target = NodePath.resolve(resolvedBase, ...relativePosixPath.split("/"));
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${NodePath.sep}`)) {
    throw new Error(`Path "${relativePosixPath}" escapes base directory "${resolvedBase}"`);
  }
  return target;
}

export function computeFileIntegrity(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error("computeFileIntegrity expects a Buffer");
  }
  const hash = NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM).update(buffer).digest("hex");
  const blocks = [];
  for (let offset = 0; offset < buffer.length; offset += ASAR_INTEGRITY_BLOCK_SIZE) {
    const end = Math.min(offset + ASAR_INTEGRITY_BLOCK_SIZE, buffer.length);
    blocks.push(
      NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM)
        .update(buffer.subarray(offset, end))
        .digest("hex"),
    );
  }
  if (buffer.length === 0) {
    blocks.push(NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM).update(buffer).digest("hex"));
  }
  return {
    algorithm: ASAR_INTEGRITY_ALGORITHM,
    hash,
    blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

export function computeFileIntegrityFromPath(filePath) {
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const fileHash = NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM);
    const blocks = [];
    let blockHash = NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM);
    let currentBlockBytes = 0;
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);

    while (true) {
      const bytesRead = NodeFS.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      const view = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      fileHash.update(view);

      let offset = 0;
      while (offset < view.length) {
        const remaining = ASAR_INTEGRITY_BLOCK_SIZE - currentBlockBytes;
        const end = Math.min(offset + remaining, view.length);
        const slice = offset === 0 && end === view.length ? view : view.subarray(offset, end);
        blockHash.update(slice);
        currentBlockBytes += end - offset;
        if (currentBlockBytes === ASAR_INTEGRITY_BLOCK_SIZE) {
          blocks.push(blockHash.digest("hex"));
          blockHash = NodeCrypto.createHash(ASAR_INTEGRITY_ALGORITHM);
          currentBlockBytes = 0;
        }
        offset = end;
      }
    }

    if (currentBlockBytes > 0 || blocks.length === 0) {
      blocks.push(blockHash.digest("hex"));
    }

    return {
      algorithm: ASAR_INTEGRITY_ALGORITHM,
      hash: fileHash.digest("hex"),
      blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
      blocks,
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function sha256FileSync(filePath) {
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const hash = NodeCrypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    while (true) {
      const bytesRead = NodeFS.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function encodeAsarHeader(header) {
  if (!isPlainObject(header) || !isPlainObject(header.files)) {
    throw new Error('ASAR header root must be an object with a "files" map');
  }
  const jsonBytes = Buffer.from(JSON.stringify(header), "utf8");
  const alignedJsonLength = align4(jsonBytes.length);
  const headerStringPickleSize = 4 + alignedJsonLength;
  const headerPickleSize = 4 + headerStringPickleSize;
  const dataOffset = 8 + headerPickleSize;

  if (headerPickleSize > MAX_PICKLE_SIZE) {
    throw new Error(
      `ASAR header size ${headerPickleSize} exceeds signed int32 maximum (${MAX_PICKLE_SIZE})`,
    );
  }

  const buffer = Buffer.alloc(dataOffset);
  buffer.writeUInt32LE(4, 0);
  buffer.writeUInt32LE(headerPickleSize, 4);
  buffer.writeUInt32LE(headerStringPickleSize, 8);
  buffer.writeUInt32LE(jsonBytes.length, 12);
  jsonBytes.copy(buffer, 16);

  return {
    buffer,
    headerPickleSize,
    headerStringPickleSize,
    jsonByteLength: jsonBytes.length,
    dataOffset,
  };
}

function validateHeaderTree(entry, entryPath, archiveSize, dataOffset) {
  if (!isPlainObject(entry)) {
    throw new Error(`Invalid ASAR header entry at "${entryPath}": expected object`);
  }
  if ("link" in entry) {
    if (typeof entry.link !== "string" || entry.link.length === 0) {
      throw new Error(
        `Invalid ASAR link entry at "${entryPath}": "link" must be a non-empty string`,
      );
    }
    return;
  }
  if ("files" in entry) {
    if (!isPlainObject(entry.files)) {
      throw new Error(`Invalid ASAR directory entry at "${entryPath}": "files" must be an object`);
    }
    for (const [name, child] of Object.entries(entry.files)) {
      if (
        name.length === 0 ||
        name.includes("/") ||
        name.includes("\\") ||
        name === "." ||
        name === ".."
      ) {
        throw new Error(`Invalid ASAR entry name "${name}" under "${entryPath}"`);
      }
      const childPath = entryPath === "/" ? `/${name}` : `${entryPath}/${name}`;
      validateHeaderTree(child, childPath, archiveSize, dataOffset);
    }
    return;
  }
  if (entry.unpacked === true && !("offset" in entry)) {
    if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`Invalid ASAR unpacked entry at "${entryPath}": invalid size`);
    }
    return;
  }
  if ("offset" in entry) {
    if (typeof entry.offset !== "string" || !NUMERIC_OFFSET_PATTERN.test(entry.offset)) {
      throw new Error(
        `Invalid ASAR file entry at "${entryPath}": invalid offset "${entry.offset}"`,
      );
    }
    if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`Invalid ASAR file entry at "${entryPath}": invalid size ${entry.size}`);
    }
    const relOffset = Number(entry.offset);
    if (!Number.isSafeInteger(relOffset) || relOffset < 0) {
      throw new Error(`Invalid ASAR file entry at "${entryPath}": offset out of safe range`);
    }
    const endOffset = dataOffset + relOffset + entry.size;
    if (!Number.isSafeInteger(endOffset) || endOffset > archiveSize) {
      throw new Error(
        `Corrupted ASAR file entry at "${entryPath}": byte range [${dataOffset + relOffset}, ${endOffset}) exceeds archive size ${archiveSize}`,
      );
    }
    return;
  }
  throw new Error(
    `Invalid ASAR header entry at "${entryPath}": expected directory, file, unpacked file, or link`,
  );
}

function readExactSync(fd, buffer, offset, length, position, label) {
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = NodeFS.readSync(
      fd,
      buffer,
      offset + totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead === 0) {
      throw new Error(
        `Unexpected EOF while reading ${label}: expected ${length} bytes, got ${totalRead}`,
      );
    }
    totalRead += bytesRead;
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

export function readAsarHeader(asarPath) {
  const fd = NodeFS.openSync(asarPath, "r");
  try {
    const stats = NodeFS.fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`ASAR path is not a regular file: ${asarPath}`);
    }
    const archiveSize = stats.size;
    if (archiveSize < 16) {
      throw new Error(
        `Corrupted or truncated ASAR archive "${asarPath}": size ${archiveSize} < 16 bytes`,
      );
    }

    const sizeBuf = Buffer.allocUnsafe(8);
    readExactSync(fd, sizeBuf, 0, 8, 0, "ASAR size pickle");
    const sizePicklePayloadSize = sizeBuf.readUInt32LE(0);
    if (sizePicklePayloadSize !== 4) {
      throw new Error(
        `Corrupted ASAR archive "${asarPath}": unexpected size pickle payload length ${sizePicklePayloadSize} (expected 4)`,
      );
    }

    const headerPickleSize = sizeBuf.readUInt32LE(4);
    if (headerPickleSize < 8 || headerPickleSize % 4 !== 0 || headerPickleSize > MAX_PICKLE_SIZE) {
      throw new Error(
        `Corrupted ASAR archive "${asarPath}": invalid header pickle size ${headerPickleSize}`,
      );
    }

    const dataOffset = 8 + headerPickleSize;
    if (dataOffset > archiveSize) {
      throw new Error(
        `Truncated ASAR archive "${asarPath}": header ends at ${dataOffset}, exceeding archive size ${archiveSize}`,
      );
    }

    const headerPickleBuf = Buffer.allocUnsafe(headerPickleSize);
    readExactSync(fd, headerPickleBuf, 0, headerPickleSize, 8, "ASAR header pickle");

    const headerStringPickleSize = headerPickleBuf.readUInt32LE(0);
    const innerHeaderSize = headerPickleSize - headerStringPickleSize;
    if (
      headerStringPickleSize < 4 ||
      innerHeaderSize < 4 ||
      innerHeaderSize % 4 !== 0 ||
      innerHeaderSize + 4 > headerPickleSize
    ) {
      throw new Error(
        `Corrupted ASAR archive "${asarPath}": invalid inner pickle sizes (headerPickleSize=${headerPickleSize}, headerStringPickleSize=${headerStringPickleSize})`,
      );
    }

    const jsonByteLength = headerPickleBuf.readUInt32LE(innerHeaderSize);
    if (
      jsonByteLength > headerStringPickleSize - 4 ||
      innerHeaderSize + 4 + jsonByteLength > headerPickleSize
    ) {
      throw new Error(
        `Corrupted ASAR archive "${asarPath}": JSON byte length ${jsonByteLength} exceeds header pickle payload ${headerStringPickleSize}`,
      );
    }

    const jsonString = headerPickleBuf
      .subarray(innerHeaderSize + 4, innerHeaderSize + 4 + jsonByteLength)
      .toString("utf8");

    let header;
    try {
      header = JSON.parse(jsonString);
    } catch (error) {
      throw new Error(
        `Corrupted ASAR archive "${asarPath}": invalid header JSON (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }

    if (!isPlainObject(header) || !isPlainObject(header.files)) {
      throw new Error(`Corrupted ASAR archive "${asarPath}": root header missing "files" map`);
    }

    validateHeaderTree(header, "/", archiveSize, dataOffset);

    return {
      header,
      dataOffset,
      headerPickleSize,
      archiveSize,
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function getHeaderEntry(header, virtualPath) {
  const normalized = normalizeVirtualPath(virtualPath);
  if (normalized === "") {
    return header;
  }
  const segments = normalized.split("/");
  let current = header;
  for (const segment of segments) {
    if (!isPlainObject(current) || !isPlainObject(current.files)) {
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(current.files, segment)) {
      return null;
    }
    current = current.files[segment];
  }
  return current;
}

export function readAsarFile(asarPath, virtualPath) {
  const normalized = normalizeVirtualPath(virtualPath);
  if (normalized === "") {
    throw new Error("Cannot read root directory as a file");
  }
  const { header, dataOffset, archiveSize } = readAsarHeader(asarPath);
  const entry = getHeaderEntry(header, normalized);
  if (!entry) {
    throw new Error(`File "${normalized}" not found in ASAR archive "${asarPath}"`);
  }
  if ("files" in entry) {
    throw new Error(`Path "${normalized}" is a directory in ASAR archive "${asarPath}"`);
  }
  if ("link" in entry) {
    throw new Error(
      `Path "${normalized}" is a symlink ("${entry.link}") in ASAR archive "${asarPath}"`,
    );
  }

  if (entry.unpacked === true) {
    const unpackedRoot = `${asarPath}.unpacked`;
    const unpackedFilePath = ensurePathWithinDir(unpackedRoot, normalized);
    return NodeFS.readFileSync(unpackedFilePath);
  }

  if (entry.size === 0) {
    return Buffer.alloc(0);
  }

  const fileOffset = Number(entry.offset);
  const absOffset = dataOffset + fileOffset;
  if (absOffset + entry.size > archiveSize) {
    throw new Error(
      `File "${normalized}" extends beyond archive size (${absOffset + entry.size} > ${archiveSize})`,
    );
  }

  const fd = NodeFS.openSync(asarPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(entry.size);
    readExactSync(fd, buffer, 0, entry.size, absOffset, `ASAR file "${normalized}"`);
    return buffer;
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function buildAsarArchive({ header, sources, outPath, mode }) {
  const encoded = encodeAsarHeader(header);
  const outDir = NodePath.dirname(outPath);
  NodeFS.mkdirSync(outDir, { recursive: true });
  const tempPath = NodePath.join(
    outDir,
    `${NodePath.basename(outPath)}.k3-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );

  let outFd = -1;
  const openSourceFds = new Map();

  try {
    outFd = NodeFS.openSync(tempPath, "w", 0o600);
    writeAllSync(outFd, encoded.buffer);

    const copyBuffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    const getReadFd = (filePath) => {
      let fd = openSourceFds.get(filePath);
      if (fd === undefined) {
        fd = NodeFS.openSync(filePath, "r");
        openSourceFds.set(filePath, fd);
      }
      return fd;
    };

    let payloadBytesWritten = 0;

    for (const source of sources) {
      if (source.kind === "buffer") {
        if (source.buffer.length > 0) {
          writeAllSync(outFd, source.buffer);
          payloadBytesWritten += source.buffer.length;
        }
        continue;
      }

      if (source.kind === "slice") {
        let remaining = source.size;
        let readPos = source.offset;
        const srcFd = getReadFd(source.filePath);
        while (remaining > 0) {
          const toRead = Math.min(remaining, copyBuffer.length);
          readExactSync(srcFd, copyBuffer, 0, toRead, readPos, `slice from "${source.filePath}"`);
          writeAllSync(outFd, copyBuffer, 0, toRead);
          readPos += toRead;
          remaining -= toRead;
          payloadBytesWritten += toRead;
        }
        continue;
      }

      if (source.kind === "file") {
        let remaining = source.size;
        let readPos = 0;
        const srcFd = NodeFS.openSync(source.filePath, "r");
        try {
          while (remaining > 0) {
            const toRead = Math.min(remaining, copyBuffer.length);
            readExactSync(srcFd, copyBuffer, 0, toRead, readPos, `file "${source.filePath}"`);
            writeAllSync(outFd, copyBuffer, 0, toRead);
            readPos += toRead;
            remaining -= toRead;
            payloadBytesWritten += toRead;
          }
        } finally {
          NodeFS.closeSync(srcFd);
        }
        continue;
      }

      throw new Error(`Unknown ASAR payload source kind: ${String(source?.kind)}`);
    }

    NodeFS.fsyncSync(outFd);
    NodeFS.closeSync(outFd);
    outFd = -1;

    NodeFS.chmodSync(tempPath, mode ?? 0o644);

    NodeFS.renameSync(tempPath, outPath);

    return {
      outPath,
      headerBytes: encoded.buffer.length,
      payloadBytes: payloadBytesWritten,
      totalBytes: encoded.buffer.length + payloadBytesWritten,
    };
  } catch (error) {
    if (outFd !== -1) {
      try {
        NodeFS.closeSync(outFd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  } finally {
    for (const fd of openSourceFds.values()) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function collectDistFiles(rootDir) {
  const realRoot = NodeFS.realpathSync(rootDir);
  const realRootPrefix = realRoot.endsWith(NodePath.sep) ? realRoot : `${realRoot}${NodePath.sep}`;
  const visitedRealDirs = new Set([realRoot]);
  const results = [];

  function isWithinRealRoot(realPath) {
    return realPath === realRoot || realPath.startsWith(realRootPrefix);
  }

  function walk(currentRel) {
    const currentAbs = currentRel ? NodePath.join(rootDir, ...currentRel.split("/")) : rootDir;
    const entries = NodeFS.readdirSync(currentAbs, { withFileTypes: true });
    entries.sort((a, b) => compareCodepoints(a.name, b.name));

    for (const entry of entries) {
      const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      const absPath = NodePath.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        const realDir = NodeFS.realpathSync(absPath);
        if (!isWithinRealRoot(realDir)) {
          throw new Error(
            `Directory "${relPath}" in dist directory resolves outside "${realRoot}" ("${realDir}")`,
          );
        }
        if (visitedRealDirs.has(realDir)) {
          throw new Error(
            `Circular directory reference detected in dist directory: "${relPath}" ("${realDir}")`,
          );
        }
        visitedRealDirs.add(realDir);
        walk(relPath);
      } else if (entry.isFile()) {
        const stats = NodeFS.statSync(absPath);
        results.push({
          relPath,
          absPath,
          size: stats.size,
          executable: !IS_WINDOWS && (stats.mode & 0o111) !== 0,
        });
      } else if (entry.isSymbolicLink()) {
        const realTarget = NodeFS.realpathSync(absPath);
        if (!isWithinRealRoot(realTarget)) {
          throw new Error(
            `Symlink "${relPath}" in dist directory escapes "${realRoot}" (resolves to "${realTarget}")`,
          );
        }
        const stats = NodeFS.statSync(realTarget);
        if (stats.isDirectory()) {
          if (visitedRealDirs.has(realTarget)) {
            throw new Error(
              `Circular symlink detected in dist directory: "${relPath}" resolves to already-visited directory "${realTarget}"`,
            );
          }
          visitedRealDirs.add(realTarget);
          walk(relPath);
        } else if (stats.isFile()) {
          results.push({
            relPath,
            absPath: realTarget,
            size: stats.size,
            executable: !IS_WINDOWS && (stats.mode & 0o111) !== 0,
          });
        }
      }
    }
  }

  walk("");
  return results;
}

function countFilesInTree(node) {
  if (!isPlainObject(node)) return 0;
  if ("files" in node && isPlainObject(node.files)) {
    let total = 0;
    for (const child of Object.values(node.files)) {
      total += countFilesInTree(child);
    }
    return total;
  }
  if ("link" in node) return 0;
  return 1;
}

function insertPathIntoTree(rootNode, relPosixPath, leafEntry) {
  const segments = relPosixPath.split("/");
  let current = rootNode;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (!Object.prototype.hasOwnProperty.call(current.files, segment)) {
      current.files[segment] = { files: Object.create(null) };
    }
    current = current.files[segment];
  }
  current.files[segments[segments.length - 1]] = leafEntry;
}

function validateClientPrefixNode(origHeader, normalizedPrefix, force) {
  const origClientNode = getHeaderEntry(origHeader, normalizedPrefix);
  const isDirectoryNode =
    isPlainObject(origClientNode) &&
    "files" in origClientNode &&
    isPlainObject(origClientNode.files);
  if (!isDirectoryNode && !force) {
    if (!origClientNode) {
      throw new Error(
        `Client prefix "${normalizedPrefix}" does not exist in ASAR archive header. Pass --force to create it anyway.`,
      );
    }
    throw new Error(
      `Client prefix "${normalizedPrefix}" in ASAR archive header is not a directory. Pass --force to replace it anyway.`,
    );
  }
  return origClientNode;
}

export function readAppMetadata(asarPath) {
  const pkgBuffer = readAsarFile(asarPath, "package.json");
  let parsed;
  try {
    parsed = JSON.parse(pkgBuffer.toString("utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse package.json inside "${asarPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  const t3codeCommitHash =
    typeof parsed.t3codeCommitHash === "string" ? parsed.t3codeCommitHash.trim() : "";
  return {
    version,
    t3codeCommitHash,
    packageJson: parsed,
  };
}

export function patchAsarClientFiles({
  asarPath,
  distDir,
  clientPrefix = DEFAULT_CLIENT_PREFIX,
  dryRun = false,
  force = false,
}) {
  const resolvedAsarPath = NodePath.resolve(asarPath);
  const resolvedDistDir = NodePath.resolve(distDir);
  const normalizedPrefix = normalizeVirtualPath(clientPrefix);
  if (normalizedPrefix === "") {
    throw new Error("clientPrefix must not be empty");
  }

  if (!NodeFS.existsSync(resolvedAsarPath)) {
    throw new Error(`ASAR archive not found: ${resolvedAsarPath}`);
  }
  if (!NodeFS.existsSync(resolvedDistDir) || !NodeFS.statSync(resolvedDistDir).isDirectory()) {
    throw new Error(`Web dist directory not found or not a directory: ${resolvedDistDir}`);
  }

  const {
    header: origHeader,
    dataOffset: origDataOffset,
    archiveSize: origArchiveSize,
  } = readAsarHeader(resolvedAsarPath);
  const metadata = readAppMetadata(resolvedAsarPath);
  const distFiles = collectDistFiles(resolvedDistDir);
  if (distFiles.length === 0) {
    throw new Error(`Web dist directory is empty: ${resolvedDistDir}`);
  }

  const origClientNode = validateClientPrefixNode(origHeader, normalizedPrefix, force);
  const originalClientFileCount = origClientNode ? countFilesInTree(origClientNode) : 0;

  const prefixSegments = normalizedPrefix.split("/");
  const sources = [];
  let nextOffset = 0;
  const dedupSliceOffsets = new Map();

  let preservedNonClientPackedCount = 0;
  let preservedNonClientUnpackedCount = 0;
  let preservedNonClientLinkCount = 0;

  const packedClientFiles = [];
  const preservedUnpackedFiles = [];
  const repackedFromUnpacked = [];

  const unpackedRoot = `${resolvedAsarPath}.unpacked`;

  function buildNewClientSubtree() {
    const clientRoot = { files: Object.create(null) };
    for (const file of distFiles) {
      const virtualPath = `${normalizedPrefix}/${file.relPath}`;
      const origEntry = getHeaderEntry(origHeader, virtualPath);
      let preserveUnpacked = false;

      if (
        origEntry &&
        origEntry.unpacked === true &&
        !("files" in origEntry) &&
        !("link" in origEntry)
      ) {
        const unpackedDiskPath = ensurePathWithinDir(unpackedRoot, virtualPath);
        if (NodeFS.existsSync(unpackedDiskPath) && NodeFS.statSync(unpackedDiskPath).isFile()) {
          const newHash = sha256FileSync(file.absPath);
          const unpackedHash = sha256FileSync(unpackedDiskPath);
          if (newHash === unpackedHash) {
            preserveUnpacked = true;
          }
        }
      }

      if (preserveUnpacked) {
        const preservedEntry = structuredClone(origEntry);
        delete preservedEntry.offset;
        preservedEntry.size = file.size;
        preservedEntry.unpacked = true;
        if (!preservedEntry.integrity) {
          preservedEntry.integrity = computeFileIntegrityFromPath(file.absPath);
        }
        insertPathIntoTree(clientRoot, file.relPath, preservedEntry);
        preservedUnpackedFiles.push(file.relPath);
      } else {
        const integrity = computeFileIntegrityFromPath(file.absPath);
        const packedEntry = {
          size: file.size,
          offset: String(nextOffset),
          integrity,
        };
        if (file.executable) {
          packedEntry.executable = true;
        }
        insertPathIntoTree(clientRoot, file.relPath, packedEntry);
        sources.push({
          kind: "file",
          filePath: file.absPath,
          size: file.size,
        });
        nextOffset += file.size;
        packedClientFiles.push(file.relPath);
        if (origEntry && origEntry.unpacked === true) {
          repackedFromUnpacked.push(file.relPath);
        }
      }
    }
    return clientRoot;
  }

  function cloneOutsidePrefix(node, currentDepth, onPrefixPath) {
    if ("link" in node) {
      preservedNonClientLinkCount += 1;
      return structuredClone(node);
    }

    if ("files" in node && isPlainObject(node.files)) {
      const clonedDir = {};
      for (const [key, value] of Object.entries(node)) {
        if (key !== "files") {
          clonedDir[key] = structuredClone(value);
        }
      }
      clonedDir.files = Object.create(null);

      const targetSegment = onPrefixPath ? prefixSegments[currentDepth] : null;
      let sawTargetSegment = false;

      for (const [name, child] of Object.entries(node.files)) {
        if (onPrefixPath && name === targetSegment) {
          sawTargetSegment = true;
          if (currentDepth === prefixSegments.length - 1) {
            clonedDir.files[name] = buildNewClientSubtree();
          } else {
            if (!isPlainObject(child) || !("files" in child) || !isPlainObject(child.files)) {
              throw new Error(
                `Cannot create client prefix "${normalizedPrefix}": ancestor segment "${name}" is not a directory`,
              );
            }
            clonedDir.files[name] = cloneOutsidePrefix(child, currentDepth + 1, true);
          }
        } else {
          clonedDir.files[name] = cloneOutsidePrefix(child, currentDepth + 1, false);
        }
      }

      if (onPrefixPath && !sawTargetSegment) {
        let cursor = clonedDir;
        for (let depth = currentDepth; depth < prefixSegments.length - 1; depth++) {
          const seg = prefixSegments[depth];
          cursor.files[seg] = { files: Object.create(null) };
          cursor = cursor.files[seg];
        }
        cursor.files[prefixSegments[prefixSegments.length - 1]] = buildNewClientSubtree();
      }

      return clonedDir;
    }

    if (node.unpacked === true && !("offset" in node)) {
      preservedNonClientUnpackedCount += 1;
      return structuredClone(node);
    }

    // Packed file outside clientPrefix: preserve metadata verbatim and copy exact bytes.
    preservedNonClientPackedCount += 1;
    const clonedFile = structuredClone(node);
    const origRelOffset = Number(node.offset);
    const size = node.size;

    if (size === 0) {
      clonedFile.offset = String(nextOffset);
      return clonedFile;
    }

    const dedupKey = `${origRelOffset}:${size}`;
    const existingNewOffset = dedupSliceOffsets.get(dedupKey);
    if (existingNewOffset !== undefined) {
      clonedFile.offset = String(existingNewOffset);
      return clonedFile;
    }

    clonedFile.offset = String(nextOffset);
    dedupSliceOffsets.set(dedupKey, nextOffset);
    sources.push({
      kind: "slice",
      filePath: resolvedAsarPath,
      offset: origDataOffset + origRelOffset,
      size,
    });
    nextOffset += size;
    return clonedFile;
  }

  const newHeader = cloneOutsidePrefix(origHeader, 0, true);
  const encodedPreview = encodeAsarHeader(newHeader);
  const estimatedArchiveBytes = encodedPreview.buffer.length + nextOffset;

  if (!dryRun) {
    const origMode = NodeFS.statSync(resolvedAsarPath).mode & 0o777;
    buildAsarArchive({
      header: newHeader,
      sources,
      outPath: resolvedAsarPath,
      mode: origMode,
    });
  }

  return {
    asarPath: resolvedAsarPath,
    distDir: resolvedDistDir,
    clientPrefix: normalizedPrefix,
    dryRun,
    version: metadata.version,
    t3codeCommitHash: metadata.t3codeCommitHash,
    originalClientFileCount,
    newClientFileCount: distFiles.length,
    packedClientFiles,
    preservedUnpackedFiles,
    repackedFromUnpacked,
    preservedNonClientPackedCount,
    preservedNonClientUnpackedCount,
    preservedNonClientLinkCount,
    originalArchiveBytes: origArchiveSize,
    estimatedArchiveBytes,
  };
}

function runGit(repoRoot, args) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

export function commitsMatch(commitA, commitB) {
  if (typeof commitA !== "string" || typeof commitB !== "string") {
    return false;
  }
  const a = commitA.trim().toLowerCase();
  const b = commitB.trim().toLowerCase();
  if (!COMMIT_HASH_PATTERN.test(a) || !COMMIT_HASH_PATTERN.test(b)) {
    return false;
  }
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function findNewerUpstreamVersionTags(repoRoot, baseCommit) {
  const intermediateTagsRes = runGit(repoRoot, [
    "tag",
    "--merged",
    "HEAD",
    "--contains",
    baseCommit,
    "--list",
    "v*",
  ]);
  if (!intermediateTagsRes.ok) {
    return {
      ok: false,
      error: `Failed to inspect upstream v* tags between ${baseCommit} and HEAD: ${intermediateTagsRes.stderr}`,
      newerTags: [],
    };
  }

  const candidateTags = intermediateTagsRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const newerTags = [];
  for (const tag of candidateTags) {
    const tagCommitRes = runGit(repoRoot, ["rev-parse", "--verify", `${tag}^{commit}`]);
    if (tagCommitRes.ok && tagCommitRes.stdout.toLowerCase() !== baseCommit) {
      newerTags.push(tag);
    }
  }

  return { ok: true, newerTags };
}

export function verifyCommitHash({
  version,
  t3codeCommitHash,
  baseCommit,
  repoRoot = DEFAULT_REPO_ROOT,
  force = false,
}) {
  const actualCommit =
    typeof t3codeCommitHash === "string" ? t3codeCommitHash.trim().toLowerCase() : "";

  const failOrForce = (reason, details = {}) => {
    if (force) {
      return {
        ok: true,
        forced: true,
        reason,
        actualCommit,
        ...details,
      };
    }
    return {
      ok: false,
      forced: false,
      reason,
      actualCommit,
      ...details,
    };
  };

  if (!COMMIT_HASH_PATTERN.test(actualCommit)) {
    return failOrForce(
      `Missing or invalid t3codeCommitHash in app.asar package.json ("${t3codeCommitHash || ""}")`,
    );
  }

  if (baseCommit !== undefined && baseCommit !== null && String(baseCommit).trim() !== "") {
    const expected = String(baseCommit).trim().toLowerCase();
    if (!COMMIT_HASH_PATTERN.test(expected)) {
      return failOrForce(
        `Invalid --base-commit "${baseCommit}": must be a hexadecimal commit SHA of at least 7 characters`,
        { expectedCommit: expected },
      );
    }
    if (!commitsMatch(actualCommit, expected)) {
      return failOrForce(
        `Commit hash mismatch: app.asar t3codeCommitHash (${actualCommit}) does not match --base-commit (${expected})`,
        { expectedCommit: expected },
      );
    }
    return {
      ok: true,
      forced: false,
      method: "base-commit",
      expectedCommit: expected,
      actualCommit,
    };
  }

  const headCheck = runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!headCheck.ok) {
    return failOrForce(
      `Unable to resolve git HEAD in "${repoRoot}": ${headCheck.stderr || "not a git repository"}`,
    );
  }
  const headCommit = headCheck.stdout.toLowerCase();

  if (version) {
    const tagName = `v${version}`;
    const tagLookup = runGit(repoRoot, ["rev-parse", "--verify", `${tagName}^{commit}`]);
    if (tagLookup.ok) {
      const tagCommit = tagLookup.stdout.toLowerCase();
      if (!commitsMatch(actualCommit, tagCommit)) {
        return failOrForce(
          `Commit hash mismatch: app.asar t3codeCommitHash (${actualCommit}) does not match git tag ${tagName} (${tagCommit})`,
          { tag: tagName, expectedCommit: tagCommit, headCommit },
        );
      }
      const ancestorCheck = runGit(repoRoot, ["merge-base", "--is-ancestor", tagCommit, "HEAD"]);
      if (!ancestorCheck.ok) {
        return failOrForce(
          `Git tag ${tagName} (${tagCommit}) is not an ancestor of HEAD (${headCommit})`,
          { tag: tagName, expectedCommit: tagCommit, headCommit },
        );
      }
      const newerTagsCheck = findNewerUpstreamVersionTags(repoRoot, tagCommit);
      if (!newerTagsCheck.ok) {
        return failOrForce(newerTagsCheck.error, {
          tag: tagName,
          expectedCommit: tagCommit,
          headCommit,
        });
      }
      if (newerTagsCheck.newerTags.length > 0) {
        return failOrForce(
          `Newer upstream tag(s) [${newerTagsCheck.newerTags.join(", ")}] sit between app.asar base commit (${tagCommit}) and HEAD (${headCommit}). Update the installed app or pass --force to override.`,
          {
            tag: tagName,
            expectedCommit: tagCommit,
            headCommit,
            newerTags: newerTagsCheck.newerTags,
          },
        );
      }
      return {
        ok: true,
        forced: false,
        method: "git-tag",
        tag: tagName,
        expectedCommit: tagCommit,
        actualCommit,
        headCommit,
      };
    }
  }

  const resolvedCommitLookup = runGit(repoRoot, [
    "rev-parse",
    "--verify",
    `${actualCommit}^{commit}`,
  ]);
  if (!resolvedCommitLookup.ok) {
    return failOrForce(
      `app.asar t3codeCommitHash (${actualCommit}) was not found in local git repository "${repoRoot}" (and tag v${version || "<unknown>"} does not exist locally)`,
      { headCommit },
    );
  }
  const resolvedBaseCommit = resolvedCommitLookup.stdout.toLowerCase();

  const isAncestor = runGit(repoRoot, ["merge-base", "--is-ancestor", resolvedBaseCommit, "HEAD"]);
  if (!isAncestor.ok) {
    return failOrForce(
      `app.asar t3codeCommitHash (${resolvedBaseCommit}) is not an ancestor of HEAD (${headCommit})`,
      { expectedCommit: resolvedBaseCommit, headCommit },
    );
  }

  const newerTagsCheck = findNewerUpstreamVersionTags(repoRoot, resolvedBaseCommit);
  if (!newerTagsCheck.ok) {
    return failOrForce(newerTagsCheck.error, {
      expectedCommit: resolvedBaseCommit,
      headCommit,
    });
  }
  if (newerTagsCheck.newerTags.length > 0) {
    return failOrForce(
      `Newer upstream tag(s) [${newerTagsCheck.newerTags.join(", ")}] sit between app.asar base commit (${resolvedBaseCommit}) and HEAD (${headCommit}). Update the installed app or pass --force to override.`,
      {
        expectedCommit: resolvedBaseCommit,
        headCommit,
        newerTags: newerTagsCheck.newerTags,
      },
    );
  }

  return {
    ok: true,
    forced: false,
    method: "git-ancestor",
    expectedCommit: resolvedBaseCommit,
    actualCommit,
    headCommit,
  };
}

export function sanitizeVersionSegment(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const sanitized = trimmed.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : "unknown";
}

export function getBackupFilename(version, t3codeCommitHash) {
  const versionPart = sanitizeVersionSegment(version);
  const rawCommit =
    typeof t3codeCommitHash === "string" ? t3codeCommitHash.trim().toLowerCase() : "";
  const commitShort =
    rawCommit.length > 0 ? sanitizeVersionSegment(rawCommit.slice(0, 12)) : "unknown";
  return `app.asar.orig-${versionPart}-${commitShort}`;
}

export function resolveBackupDir(asarPath, backupDir) {
  if (backupDir) {
    return NodePath.resolve(backupDir);
  }
  return NodePath.join(NodePath.dirname(NodePath.resolve(asarPath)), ".k3-backups");
}

function atomicCopyFileSync(srcPath, destPath, mode) {
  const destDir = NodePath.dirname(destPath);
  NodeFS.mkdirSync(destDir, { recursive: true });
  const tempPath = NodePath.join(
    destDir,
    `${NodePath.basename(destPath)}.k3-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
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
      if (bytesRead === 0) {
        break;
      }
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
        // Ignore cleanup errors.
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
        // Ignore cleanup errors.
      }
    }
    if (outFd !== -1) {
      try {
        NodeFS.closeSync(outFd);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

function atomicWriteJsonSync(destPath, data) {
  const destDir = NodePath.dirname(destPath);
  NodeFS.mkdirSync(destDir, { recursive: true });
  const tempPath = NodePath.join(
    destDir,
    `${NodePath.basename(destPath)}.k3-tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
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
        // Ignore cleanup errors.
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

export function ensureOriginalBackup({
  asarPath,
  backupDir,
  version,
  t3codeCommitHash,
  dryRun = false,
}) {
  const resolvedAsarPath = NodePath.resolve(asarPath);
  const resolvedBackupDir = resolveBackupDir(resolvedAsarPath, backupDir);
  const backupFile = getBackupFilename(version, t3codeCommitHash);
  const backupPath = NodePath.join(resolvedBackupDir, backupFile);
  const latestJsonPath = NodePath.join(resolvedBackupDir, "latest.json");

  const alreadyExists = NodeFS.existsSync(backupPath);
  let backedUpAt = new Date().toISOString();

  if (alreadyExists) {
    try {
      const existingLatest = JSON.parse(NodeFS.readFileSync(latestJsonPath, "utf8"));
      if (
        existingLatest.backupFile === backupFile &&
        typeof existingLatest.backedUpAt === "string"
      ) {
        backedUpAt = existingLatest.backedUpAt;
      } else {
        backedUpAt = NodeFS.statSync(backupPath).mtime.toISOString();
      }
    } catch {
      backedUpAt = NodeFS.statSync(backupPath).mtime.toISOString();
    }
  }

  if (!dryRun) {
    NodeFS.mkdirSync(resolvedBackupDir, { recursive: true });
    if (!alreadyExists) {
      const mode = NodeFS.statSync(resolvedAsarPath).mode & 0o777;
      atomicCopyFileSync(resolvedAsarPath, backupPath, mode);
    }
    atomicWriteJsonSync(latestJsonPath, {
      version,
      t3codeCommitHash,
      backupFile,
      asarPath: resolvedAsarPath,
      backedUpAt,
    });
  }

  return {
    backupDir: resolvedBackupDir,
    backupFile,
    backupPath,
    latestJsonPath,
    alreadyExists,
    created: !alreadyExists && !dryRun,
    backedUpAt,
  };
}

export function restoreAsarFromBackup({ asarPath, backupDir, backupFile, dryRun = false }) {
  const resolvedAsarPath = NodePath.resolve(asarPath);
  const resolvedBackupDir = resolveBackupDir(resolvedAsarPath, backupDir);
  const latestJsonPath = NodePath.join(resolvedBackupDir, "latest.json");

  let selectedBackupPath = null;
  let selectionMethod = null;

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
      const currentMeta = readAppMetadata(resolvedAsarPath);
      const matchingFilename = getBackupFilename(currentMeta.version, currentMeta.t3codeCommitHash);
      const matchingPath = NodePath.join(resolvedBackupDir, matchingFilename);
      if (NodeFS.existsSync(matchingPath)) {
        selectedBackupPath = matchingPath;
        selectionMethod = "version-commit-match";
      }
    } catch {
      // If current app.asar is corrupted or unreadable, fall back to latest.json.
    }
  }

  if (!selectedBackupPath && NodeFS.existsSync(latestJsonPath)) {
    let latest;
    try {
      latest = JSON.parse(NodeFS.readFileSync(latestJsonPath, "utf8"));
    } catch (error) {
      throw new Error(
        `Failed to parse backup index "${latestJsonPath}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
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
        throw new Error(
          `Invalid backupFile "${candidateName}" in "${latestJsonPath}": must be a plain filename inside "${resolvedBackupDir}"`,
        );
      }
      const candidatePath = NodePath.resolve(resolvedBackupDir, candidateName);
      const backupDirPrefix = resolvedBackupDir.endsWith(NodePath.sep)
        ? resolvedBackupDir
        : `${resolvedBackupDir}${NodePath.sep}`;
      if (!candidatePath.startsWith(backupDirPrefix)) {
        throw new Error(
          `Invalid backupFile "${candidateName}" in "${latestJsonPath}": resolves outside "${resolvedBackupDir}"`,
        );
      }
      if (NodeFS.existsSync(candidatePath)) {
        const realBackupDir = NodeFS.realpathSync(resolvedBackupDir);
        const realBackupDirPrefix = realBackupDir.endsWith(NodePath.sep)
          ? realBackupDir
          : `${realBackupDir}${NodePath.sep}`;
        const realCandidatePath = NodeFS.realpathSync(candidatePath);
        if (!realCandidatePath.startsWith(realBackupDirPrefix)) {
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
      `No matching backup found to restore "${resolvedAsarPath}" (checked backup dir "${resolvedBackupDir}")`,
    );
  }

  // Validate backup integrity before overwriting app.asar.
  const backupHeaderInfo = readAsarHeader(selectedBackupPath);
  const backupMeta = readAppMetadata(selectedBackupPath);

  if (!dryRun) {
    const mode = NodeFS.existsSync(resolvedAsarPath)
      ? NodeFS.statSync(resolvedAsarPath).mode & 0o777
      : NodeFS.statSync(selectedBackupPath).mode & 0o777;
    atomicCopyFileSync(selectedBackupPath, resolvedAsarPath, mode);
  }

  return {
    asarPath: resolvedAsarPath,
    backupPath: selectedBackupPath,
    selectionMethod,
    version: backupMeta.version,
    t3codeCommitHash: backupMeta.t3codeCommitHash,
    archiveBytes: backupHeaderInfo.archiveSize,
    dryRun,
  };
}

export function resolveAsarPath({ appPath, asarPath }) {
  if (asarPath) {
    return NodePath.resolve(asarPath);
  }
  const effectiveApp = appPath || DEFAULT_APP_PATH;
  return NodePath.resolve(effectiveApp, "Contents", "Resources", "app.asar");
}

export function runPatchCommand(options) {
  const asarPath = resolveAsarPath(options);
  const dryRun = Boolean(options.dryRun);

  if (options.restore) {
    return {
      mode: "restore",
      restore: restoreAsarFromBackup({
        asarPath,
        backupDir: options.backupDir,
        backupFile: options.backupFile,
        dryRun,
      }),
    };
  }

  const force = Boolean(options.force);
  const repoRoot = NodePath.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const distDir = NodePath.resolve(
    options.distDir || NodePath.join(repoRoot, "apps", "web", "dist"),
  );
  const clientPrefix = options.clientPrefix || DEFAULT_CLIENT_PREFIX;

  const metadata = readAppMetadata(asarPath);
  const verification = verifyCommitHash({
    version: metadata.version,
    t3codeCommitHash: metadata.t3codeCommitHash,
    baseCommit: options.baseCommit,
    repoRoot,
    force,
  });

  if (!verification.ok) {
    throw new Error(verification.reason);
  }

  // Validate distDir and clientPrefix before creating any backup artifacts.
  const normalizedPrefix = normalizeVirtualPath(clientPrefix);
  if (normalizedPrefix === "") {
    throw new Error("clientPrefix must not be empty");
  }
  if (!NodeFS.existsSync(distDir) || !NodeFS.statSync(distDir).isDirectory()) {
    throw new Error(`Web dist directory not found or not a directory: ${distDir}`);
  }
  const distFiles = collectDistFiles(distDir);
  if (distFiles.length === 0) {
    throw new Error(`Web dist directory is empty: ${distDir}`);
  }
  const { header: origHeader } = readAsarHeader(asarPath);
  validateClientPrefixNode(origHeader, normalizedPrefix, force);

  const backup = ensureOriginalBackup({
    asarPath,
    backupDir: options.backupDir,
    version: metadata.version,
    t3codeCommitHash: metadata.t3codeCommitHash,
    dryRun,
  });

  const patch = patchAsarClientFiles({
    asarPath,
    distDir,
    clientPrefix,
    dryRun,
    force,
  });

  return {
    mode: "patch",
    metadata,
    verification,
    backup,
    patch,
  };
}

export function formatUsage() {
  return [
    "Usage: node scripts/k3/apply-web-patch.mjs [options]",
    "",
    "Hot-patch apps/web/dist into an installed T3 Code Electron app.asar without",
    "modifying app.asar.unpacked, with versioned original backups and instant rollback.",
    "",
    "Options:",
    `  --app <path>           Path to .app bundle (default: "${DEFAULT_APP_PATH}")`,
    "  --asar <path>          Direct path to app.asar (overrides --app)",
    "  --dist <path>          Path to built web dist directory (default: <repoRoot>/apps/web/dist)",
    "  --backup-dir <path>    Directory for versioned backups (default: <resourcesDir>/.k3-backups)",
    "  --backup-file <path>   Explicit backup file path to use with --restore",
    "  --base-commit <sha>    Expected base commit hash (prefix or full SHA, min 7 hex chars)",
    `  --client-prefix <dir>  Virtual path prefix inside ASAR (default: "${DEFAULT_CLIENT_PREFIX}")`,
    "  --repo-root <path>     Git repository root used for commit verification",
    "  --restore              Restore original app.asar from backup",
    "  --dry-run              Validate and print planned actions without writing files",
    "  --force                Bypass commit verification failure",
    "  -h, --help             Show this help message",
  ].join("\n");
}

export function parseCliArgs(argv) {
  const options = {
    appPath: DEFAULT_APP_PATH,
    asarPath: undefined,
    distDir: undefined,
    backupDir: undefined,
    backupFile: undefined,
    baseCommit: undefined,
    clientPrefix: DEFAULT_CLIENT_PREFIX,
    repoRoot: DEFAULT_REPO_ROOT,
    restore: false,
    dryRun: false,
    force: false,
    help: false,
  };

  const requireValue = (flag, index) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new Error(`Missing value for option ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--restore":
        options.restore = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--force":
        options.force = true;
        break;
      case "--app":
        options.appPath = requireValue(arg, i);
        i += 1;
        break;
      case "--asar":
        options.asarPath = requireValue(arg, i);
        i += 1;
        break;
      case "--dist":
        options.distDir = requireValue(arg, i);
        i += 1;
        break;
      case "--backup-dir":
        options.backupDir = requireValue(arg, i);
        i += 1;
        break;
      case "--backup-file":
        options.backupFile = requireValue(arg, i);
        i += 1;
        break;
      case "--base-commit":
        options.baseCommit = requireValue(arg, i);
        i += 1;
        break;
      case "--client-prefix":
        options.clientPrefix = requireValue(arg, i);
        i += 1;
        break;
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

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const options = parseCliArgs(argv);
    if (options.help) {
      console.log(formatUsage());
      return 0;
    }

    const result = runPatchCommand(options);

    if (result.mode === "restore") {
      const r = result.restore;
      const prefix = r.dryRun ? "[dry-run] " : "";
      console.log(`${prefix}Restore plan/result:`);
      console.log(`  ASAR target:   ${r.asarPath}`);
      console.log(`  Backup source: ${r.backupPath} (${r.selectionMethod})`);
      console.log(`  App version:   ${r.version || "(unknown)"}`);
      console.log(`  Commit hash:   ${r.t3codeCommitHash || "(unknown)"}`);
      console.log(`  Archive size:  ${formatBytes(r.archiveBytes)} (${r.archiveBytes} bytes)`);
      console.log(r.dryRun ? "Dry run complete: no files modified." : "Restore complete.");
      return 0;
    }

    const { verification, backup, patch } = result;
    const prefix = patch.dryRun ? "[dry-run] " : "";
    console.log(`${prefix}K3 Web ASAR Patch:`);
    console.log(`  ASAR target:       ${patch.asarPath}`);
    console.log(`  Web dist source:   ${patch.distDir}`);
    console.log(`  Client prefix:     ${patch.clientPrefix}`);
    console.log(`  App version:       ${patch.version || "(unknown)"}`);
    console.log(`  t3codeCommitHash:  ${patch.t3codeCommitHash || "(missing)"}`);
    console.log(
      `  Commit check:      ${verification.forced ? `FORCED (${verification.reason})` : `OK (${verification.method})`}`,
    );
    console.log(
      `  Original backup:   ${backup.backupPath} (${backup.alreadyExists ? "existing original preserved" : patch.dryRun ? "will create" : "created"})`,
    );
    console.log(
      `  Client files:      ${patch.originalClientFileCount} -> ${patch.newClientFileCount} (${patch.packedClientFiles.length} packed, ${patch.preservedUnpackedFiles.length} unpacked preserved)`,
    );
    if (patch.repackedFromUnpacked.length > 0) {
      console.log(
        `  Changed unpacked:  ${patch.repackedFromUnpacked.length} packed into ASAR (app.asar.unpacked left untouched)`,
      );
    }
    console.log(
      `  Non-client kept:   ${patch.preservedNonClientPackedCount} packed, ${patch.preservedNonClientUnpackedCount} unpacked, ${patch.preservedNonClientLinkCount} links`,
    );
    console.log(
      `  Archive size:      ${formatBytes(patch.originalArchiveBytes)} -> ${formatBytes(patch.estimatedArchiveBytes)} (${patch.estimatedArchiveBytes} bytes)`,
    );
    console.log(
      patch.dryRun ? "Dry run complete: no files modified." : "Patch applied successfully.",
    );
    return 0;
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
