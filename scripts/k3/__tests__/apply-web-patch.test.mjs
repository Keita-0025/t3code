import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import {
  ASAR_INTEGRITY_ALGORITHM,
  ASAR_INTEGRITY_BLOCK_SIZE,
  buildAsarArchive,
  computeFileIntegrity,
  getBackupFilename,
  getHeaderEntry,
  readAsarFile,
  readAsarHeader,
  runPatchCommand,
  verifyCommitHash,
} from "../apply-web-patch.mjs";

const TEST_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const SCRIPT_PATH = NodePath.resolve(TEST_DIR, "..", "apply-web-patch.mjs");

const TEST_VERSION = "0.1.15";
const TEST_COMMIT = "abcdef1234567890abcdef1234567890abcdef12";

function sha256(buf) {
  return NodeCrypto.createHash("sha256").update(buf).digest("hex");
}

function insertEntry(root, relPosixPath, entry) {
  const parts = relPosixPath.split("/");
  let node = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!node.files[part]) {
      node.files[part] = { files: {} };
    }
    node = node.files[part];
  }
  node.files[parts[parts.length - 1]] = entry;
}

/**
 * Builds a realistic dummy app.asar + app.asar.unpacked fixture inside rootDir.
 */
function createDummyAppFixture(rootDir, { version = TEST_VERSION, commit = TEST_COMMIT } = {}) {
  const resourcesDir = NodePath.join(rootDir, "T3 Code (Beta).app", "Contents", "Resources");
  const asarPath = NodePath.join(resourcesDir, "app.asar");
  const unpackedDir = `${asarPath}.unpacked`;
  NodeFS.mkdirSync(resourcesDir, { recursive: true });
  NodeFS.mkdirSync(unpackedDir, { recursive: true });

  const pkgContent = Buffer.from(
    JSON.stringify(
      {
        name: "t3code-desktop",
        version,
        ...(commit !== null ? { t3codeCommitHash: commit } : {}),
      },
      null,
      2,
    ),
    "utf8",
  );
  const bootContent = Buffer.from("module.exports = { boot: true };\n", "utf8");
  const serverIndexContent = Buffer.from("export const server = 'ok';\n", "utf8");
  const oldIndexHtml = Buffer.from("<!doctype html><html><body>OLD CLIENT</body></html>\n", "utf8");
  const oldJs = Buffer.from("console.log('old-bundle');\n", "utf8");
  const fontWoff2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]);
  const origChangedWoff2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0xaa, 0xbb, 0xcc, 0xdd]);
  const nativeDylib = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);

  const writeUnpacked = (relPosixPath, data) => {
    const target = NodePath.join(unpackedDir, ...relPosixPath.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, data);
  };

  writeUnpacked("apps/server/dist/client/assets/font.woff2", fontWoff2);
  writeUnpacked("apps/server/dist/client/assets/changed.woff2", origChangedWoff2);
  writeUnpacked("node_modules/@transcribe-cpp/native.dylib", nativeDylib);

  const header = { files: {} };
  const sources = [];
  let offset = 0;

  const addPacked = (relPosixPath, buffer, extra = {}) => {
    insertEntry(header, relPosixPath, {
      size: buffer.length,
      offset: String(offset),
      integrity: computeFileIntegrity(buffer),
      ...extra,
    });
    sources.push({ kind: "buffer", buffer });
    offset += buffer.length;
  };

  const addUnpacked = (relPosixPath, buffer, extra = {}) => {
    insertEntry(header, relPosixPath, {
      size: buffer.length,
      unpacked: true,
      integrity: computeFileIntegrity(buffer),
      ...extra,
    });
  };

  addPacked("package.json", pkgContent);
  addPacked("apps/desktop/dist-electron/boot.cjs", bootContent, { executable: true });
  addPacked("apps/server/dist/index.mjs", serverIndexContent);
  addPacked("apps/server/dist/client/index.html", oldIndexHtml);
  addPacked("apps/server/dist/client/assets/old.js", oldJs);
  addUnpacked("apps/server/dist/client/assets/font.woff2", fontWoff2);
  addUnpacked("apps/server/dist/client/assets/changed.woff2", origChangedWoff2);
  addUnpacked("node_modules/@transcribe-cpp/native.dylib", nativeDylib);
  insertEntry(header, "node_modules/.bin/helper", { link: "../helper/cli.js" });

  buildAsarArchive({ header, sources, outPath: asarPath, mode: 0o644 });

  return {
    appPath: NodePath.join(rootDir, "T3 Code (Beta).app"),
    resourcesDir,
    asarPath,
    unpackedDir,
    contents: {
      pkgContent,
      bootContent,
      serverIndexContent,
      oldIndexHtml,
      oldJs,
      fontWoff2,
      origChangedWoff2,
      nativeDylib,
    },
  };
}

function createDistFixture(rootDir, name, files) {
  const distDir = NodePath.join(rootDir, name);
  NodeFS.mkdirSync(distDir, { recursive: true });
  for (const [relPosixPath, data] of Object.entries(files)) {
    const absPath = NodePath.join(distDir, ...relPosixPath.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
    NodeFS.writeFileSync(absPath, data);
  }
  return distDir;
}

function runGit(cwd, args) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "K3 Test",
      GIT_AUTHOR_EMAIL: "k3-test@example.com",
      GIT_COMMITTER_NAME: "K3 Test",
      GIT_COMMITTER_EMAIL: "k3-test@example.com",
    },
  }).trim();
}

NodeTest.describe("K3 ASAR hot-patcher (apply-web-patch.mjs)", () => {
  const tempDirs = [];

  function makeTempDir(prefix) {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  NodeTest.after(() => {
    for (const dir of tempDirs) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  NodeTest.it(
    "1. round-trip reads dummy ASAR header & files and rejects corrupted/truncated files",
    () => {
      const tmp = makeTempDir("k3-asar-roundtrip-");
      const fixture = createDummyAppFixture(tmp);

      // Independent binary verification of the 16-byte Chromium Pickle header layout
      const rawBuf = NodeFS.readFileSync(fixture.asarPath);
      const rawSizePicklePayload = rawBuf.readUInt32LE(0);
      const rawHeaderPickleSize = rawBuf.readUInt32LE(4);
      const rawHeaderStringPickleSize = rawBuf.readUInt32LE(8);
      const rawJsonByteLength = rawBuf.readUInt32LE(12);
      const expectedPadding = (4 - (rawJsonByteLength % 4)) % 4;
      NodeAssert.equal(rawSizePicklePayload, 4);
      NodeAssert.equal(rawHeaderPickleSize % 4, 0);
      NodeAssert.equal(rawHeaderStringPickleSize % 4, 0);
      NodeAssert.equal(rawHeaderPickleSize, rawHeaderStringPickleSize + 4);
      NodeAssert.equal(rawHeaderStringPickleSize, 4 + rawJsonByteLength + expectedPadding);
      for (let i = 0; i < expectedPadding; i++) {
        NodeAssert.equal(rawBuf[16 + rawJsonByteLength + i], 0);
      }
      const parsedRawHeader = JSON.parse(
        rawBuf.subarray(16, 16 + rawJsonByteLength).toString("utf8"),
      );
      NodeAssert.ok(parsedRawHeader.files["package.json"]);

      const { header, dataOffset, headerPickleSize } = readAsarHeader(fixture.asarPath);
      NodeAssert.ok(header.files["package.json"]);
      NodeAssert.equal(headerPickleSize, rawHeaderPickleSize);
      NodeAssert.ok(dataOffset === 8 + headerPickleSize);
      NodeAssert.equal(headerPickleSize % 4, 0);

      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "package.json"),
        fixture.contents.pkgContent,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/desktop/dist-electron/boot.cjs"),
        fixture.contents.bootContent,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/index.html"),
        fixture.contents.oldIndexHtml,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/font.woff2"),
        fixture.contents.fontWoff2,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "node_modules/@transcribe-cpp/native.dylib"),
        fixture.contents.nativeDylib,
      );

      // Truncated file rejected cleanly
      const truncatedPath = NodePath.join(tmp, "truncated.asar");
      NodeFS.writeFileSync(truncatedPath, NodeFS.readFileSync(fixture.asarPath).subarray(0, 12));
      NodeAssert.throws(() => readAsarHeader(truncatedPath), /truncated|too small|Corrupted/i);

      // Unaligned header pickle size rejected cleanly
      const unalignedPath = NodePath.join(tmp, "unaligned.asar");
      const unalignedBuf = Buffer.from(NodeFS.readFileSync(fixture.asarPath));
      unalignedBuf.writeUInt32LE(99999999, 4);
      NodeFS.writeFileSync(unalignedPath, unalignedBuf);
      NodeAssert.throws(() => readAsarHeader(unalignedPath), /invalid header pickle size/i);

      // Aligned header pickle size exceeding signed int32 max (0x7fffffff) rejected cleanly
      const int32OverflowPath = NodePath.join(tmp, "int32-overflow.asar");
      const int32OverflowBuf = Buffer.from(NodeFS.readFileSync(fixture.asarPath));
      int32OverflowBuf.writeUInt32LE(0x80000000, 4);
      NodeFS.writeFileSync(int32OverflowPath, int32OverflowBuf);
      NodeAssert.throws(() => readAsarHeader(int32OverflowPath), /invalid header pickle size/i);

      // Aligned oversized header pickle rejected cleanly
      const corruptedPath = NodePath.join(tmp, "corrupted.asar");
      const corruptedBuf = Buffer.from(NodeFS.readFileSync(fixture.asarPath));
      corruptedBuf.writeUInt32LE(100000000, 4);
      NodeFS.writeFileSync(corruptedPath, corruptedBuf);
      NodeAssert.throws(() => readAsarHeader(corruptedPath), /Truncated|exceeding archive size/i);
    },
  );

  NodeTest.it(
    "2. aborts safely on commit hash mismatch without touching app.asar or creating backup",
    () => {
      const tmp = makeTempDir("k3-asar-mismatch-");
      const fixture = createDummyAppFixture(tmp);
      const distDir = createDistFixture(tmp, "dist", {
        "index.html": Buffer.from("<html>NEW</html>"),
      });
      const backupDir = NodePath.join(fixture.resourcesDir, ".k3-backups");
      const origBytes = NodeFS.readFileSync(fixture.asarPath);

      NodeAssert.throws(
        () =>
          runPatchCommand({
            asarPath: fixture.asarPath,
            distDir,
            backupDir,
            baseCommit: "11111112222222",
          }),
        /Commit hash mismatch/i,
      );

      NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origBytes);
      NodeAssert.equal(NodeFS.existsSync(backupDir), false);
    },
  );

  NodeTest.it(
    "2b. verifies git tag and git ancestor rules (including rejecting newer upstream v* tags)",
    () => {
      const tmp = makeTempDir("k3-asar-gitverify-");
      runGit(tmp, ["init", "-b", "main"]);
      NodeFS.writeFileSync(NodePath.join(tmp, "file.txt"), "v1\n");
      runGit(tmp, ["add", "."]);
      runGit(tmp, ["commit", "-m", "base v0.1.15"]);
      const baseSha = runGit(tmp, ["rev-parse", "HEAD"]);
      runGit(tmp, ["tag", "v0.1.15"]);

      NodeFS.writeFileSync(NodePath.join(tmp, "k3.txt"), "k3 feature\n");
      runGit(tmp, ["add", "."]);
      runGit(tmp, ["commit", "-m", "k3 work"]);

      const tagOk = verifyCommitHash({
        version: "0.1.15",
        t3codeCommitHash: baseSha,
        repoRoot: tmp,
      });
      NodeAssert.equal(tagOk.ok, true);
      NodeAssert.equal(tagOk.method, "git-tag");

      const tagMismatch = verifyCommitHash({
        version: "0.1.15",
        t3codeCommitHash: "deadbeef1234567",
        repoRoot: tmp,
      });
      NodeAssert.equal(tagMismatch.ok, false);

      // Keep v0.1.15 tag present and add newer v0.1.17 tag on HEAD -> git-tag path must also reject
      runGit(tmp, ["tag", "v0.1.17"]);
      const gitTagNewerFail = verifyCommitHash({
        version: "0.1.15",
        t3codeCommitHash: baseSha,
        repoRoot: tmp,
      });
      NodeAssert.equal(gitTagNewerFail.ok, false);
      NodeAssert.match(gitTagNewerFail.reason, /Newer upstream tag.*v0\.1\.17/i);

      const gitTagNewerForced = verifyCommitHash({
        version: "0.1.15",
        t3codeCommitHash: baseSha,
        repoRoot: tmp,
        force: true,
      });
      NodeAssert.equal(gitTagNewerForced.ok, true);
      NodeAssert.equal(gitTagNewerForced.forced, true);

      // Without local tag v0.1.16 (and without v0.1.17), ancestor check passes when no newer v* tag sits in between
      runGit(tmp, ["tag", "-d", "v0.1.17"]);
      runGit(tmp, ["tag", "-d", "v0.1.15"]);
      const ancestorOk = verifyCommitHash({
        version: "0.1.16",
        t3codeCommitHash: baseSha,
        repoRoot: tmp,
      });
      NodeAssert.equal(ancestorOk.ok, true);
      NodeAssert.equal(ancestorOk.method, "git-ancestor");

      // Add a newer v* tag on HEAD -> should fail because newer upstream tag sits between base and HEAD
      runGit(tmp, ["tag", "v0.1.17"]);
      const newerTagFail = verifyCommitHash({
        version: "0.1.16",
        t3codeCommitHash: baseSha,
        repoRoot: tmp,
      });
      NodeAssert.equal(newerTagFail.ok, false);
      NodeAssert.match(newerTagFail.reason, /Newer upstream tag.*v0\.1\.17/i);
    },
  );

  NodeTest.it("3. --force bypasses commit mismatch check and patches cleanly", () => {
    const tmp = makeTempDir("k3-asar-force-");
    const fixture = createDummyAppFixture(tmp);
    const newHtml = Buffer.from("<!doctype html><html><body>FORCED K3</body></html>\n");
    const distDir = createDistFixture(tmp, "dist", {
      "index.html": newHtml,
      "assets/font.woff2": fixture.contents.fontWoff2,
    });

    const result = runPatchCommand({
      asarPath: fixture.asarPath,
      distDir,
      baseCommit: "99999998888888",
      force: true,
    });

    NodeAssert.equal(result.verification.ok, true);
    NodeAssert.equal(result.verification.forced, true);
    NodeAssert.deepEqual(
      readAsarFile(fixture.asarPath, "apps/server/dist/client/index.html"),
      newHtml,
    );
  });

  NodeTest.it("4. --dry-run validates without modifying app.asar or creating backups", () => {
    const tmp = makeTempDir("k3-asar-dryrun-");
    const fixture = createDummyAppFixture(tmp);
    const distDir = createDistFixture(tmp, "dist", {
      "index.html": Buffer.from("<html>DRY RUN</html>"),
      "assets/font.woff2": fixture.contents.fontWoff2,
    });
    const backupDir = NodePath.join(fixture.resourcesDir, ".k3-backups");
    const origBytes = NodeFS.readFileSync(fixture.asarPath);

    const result = runPatchCommand({
      asarPath: fixture.asarPath,
      distDir,
      backupDir,
      baseCommit: TEST_COMMIT,
      dryRun: true,
    });

    NodeAssert.equal(result.patch.dryRun, true);
    NodeAssert.equal(result.backup.created, false);
    NodeAssert.deepEqual(result.patch.preservedUnpackedFiles, ["assets/font.woff2"]);
    NodeAssert.deepEqual(result.patch.packedClientFiles, ["index.html"]);
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origBytes);
    NodeAssert.equal(NodeFS.existsSync(backupDir), false);
  });

  NodeTest.it(
    "5. normal patch preserves unpacked/non-client files, protects original backup, and computes integrity",
    () => {
      const tmp = makeTempDir("k3-asar-patch-");
      const fixture = createDummyAppFixture(tmp);
      const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);

      const newHtml = Buffer.from("<!doctype html><html><body>K3 SPOTLIGHT v1</body></html>\n");
      const newBundleJs = Buffer.from("export const k3Spotlight = 'enabled';\n");
      const newChangedWoff2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x11, 0x22, 0x33, 0x44, 0x55]);
      const emptyFile = Buffer.alloc(0);

      const dist1 = createDistFixture(tmp, "dist-v1", {
        "index.html": newHtml,
        "assets/new-bundle.js": newBundleJs,
        "assets/font.woff2": fixture.contents.fontWoff2, // identical -> stays unpacked: true
        "assets/changed.woff2": newChangedWoff2, // changed -> packed into app.asar, unpacked untouched
        "assets/empty.txt": emptyFile, // 0-byte file -> 1 empty block hash
      });

      const first = runPatchCommand({
        asarPath: fixture.asarPath,
        distDir: dist1,
        baseCommit: TEST_COMMIT.slice(0, 12),
      });

      const expectedBackupName = getBackupFilename(TEST_VERSION, TEST_COMMIT);
      NodeAssert.equal(first.backup.backupFile, expectedBackupName);
      NodeAssert.equal(first.backup.created, true);
      NodeAssert.equal(first.backup.alreadyExists, false);
      NodeAssert.deepEqual(NodeFS.readFileSync(first.backup.backupPath), origAsarBytes);

      const latestMeta = JSON.parse(NodeFS.readFileSync(first.backup.latestJsonPath, "utf8"));
      NodeAssert.equal(latestMeta.version, TEST_VERSION);
      NodeAssert.equal(latestMeta.t3codeCommitHash, TEST_COMMIT);
      NodeAssert.equal(latestMeta.backupFile, expectedBackupName);

      const { header } = readAsarHeader(fixture.asarPath);

      NodeAssert.equal(getHeaderEntry(header, "apps/server/dist/client/assets/old.js"), null);

      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/index.html"),
        newHtml,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/new-bundle.js"),
        newBundleJs,
      );
      const htmlEntry = getHeaderEntry(header, "apps/server/dist/client/index.html");
      NodeAssert.deepEqual(htmlEntry.integrity, {
        algorithm: ASAR_INTEGRITY_ALGORITHM,
        hash: sha256(newHtml),
        blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
        blocks: [sha256(newHtml)],
      });

      // 0-byte file must carry 1 block hash of empty buffer to match @electron/asar.
      const emptyEntry = getHeaderEntry(header, "apps/server/dist/client/assets/empty.txt");
      NodeAssert.equal(emptyEntry.size, 0);
      NodeAssert.deepEqual(emptyEntry.integrity, {
        algorithm: ASAR_INTEGRITY_ALGORITHM,
        hash: sha256(emptyFile),
        blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
        blocks: [sha256(emptyFile)],
      });
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/empty.txt"),
        emptyFile,
      );

      // Unchanged unpacked asset stays unpacked: true and disk file untouched.
      const fontEntry = getHeaderEntry(header, "apps/server/dist/client/assets/font.woff2");
      NodeAssert.equal(fontEntry.unpacked, true);
      NodeAssert.equal("offset" in fontEntry, false);
      NodeAssert.deepEqual(
        NodeFS.readFileSync(
          NodePath.join(fixture.unpackedDir, "apps/server/dist/client/assets/font.woff2"),
        ),
        fixture.contents.fontWoff2,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/font.woff2"),
        fixture.contents.fontWoff2,
      );

      // Changed asset is packed into app.asar while app.asar.unpacked retains original file untouched.
      const changedEntry = getHeaderEntry(header, "apps/server/dist/client/assets/changed.woff2");
      NodeAssert.equal(changedEntry.unpacked, undefined);
      NodeAssert.equal(typeof changedEntry.offset, "string");
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/changed.woff2"),
        newChangedWoff2,
      );
      NodeAssert.deepEqual(
        NodeFS.readFileSync(
          NodePath.join(fixture.unpackedDir, "apps/server/dist/client/assets/changed.woff2"),
        ),
        fixture.contents.origChangedWoff2,
      );

      // Non-client files remain completely intact.
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "package.json"),
        fixture.contents.pkgContent,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/desktop/dist-electron/boot.cjs"),
        fixture.contents.bootContent,
      );
      NodeAssert.equal(
        getHeaderEntry(header, "apps/desktop/dist-electron/boot.cjs").executable,
        true,
      );
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/index.mjs"),
        fixture.contents.serverIndexContent,
      );
      const nativeEntry = getHeaderEntry(header, "node_modules/@transcribe-cpp/native.dylib");
      NodeAssert.equal(nativeEntry.unpacked, true);
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "node_modules/@transcribe-cpp/native.dylib"),
        fixture.contents.nativeDylib,
      );
      NodeAssert.deepEqual(getHeaderEntry(header, "node_modules/.bin/helper"), {
        link: "../helper/cli.js",
      });

      // Second patch run must preserve the original backup without overwriting it.
      const v2Html = Buffer.from("<!doctype html><html><body>K3 SPOTLIGHT v2</body></html>\n");
      const dist2 = createDistFixture(tmp, "dist-v2", {
        "index.html": v2Html,
        "assets/font.woff2": fixture.contents.fontWoff2,
      });
      const second = runPatchCommand({
        asarPath: fixture.asarPath,
        distDir: dist2,
        baseCommit: TEST_COMMIT,
      });

      NodeAssert.equal(second.backup.alreadyExists, true);
      NodeAssert.equal(second.backup.created, false);
      NodeAssert.deepEqual(NodeFS.readFileSync(second.backup.backupPath), origAsarBytes);
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/index.html"),
        v2Html,
      );
    },
  );

  NodeTest.it("6. --restore restores app.asar to byte-for-byte identical original contents", () => {
    const tmp = makeTempDir("k3-asar-restore-");
    const fixture = createDummyAppFixture(tmp);
    const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);

    const distDir = createDistFixture(tmp, "dist", {
      "index.html": Buffer.from("<html>PATCHED</html>"),
      "assets/font.woff2": fixture.contents.fontWoff2,
    });

    runPatchCommand({
      asarPath: fixture.asarPath,
      distDir,
      baseCommit: TEST_COMMIT,
    });
    NodeAssert.notDeepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);

    const dryRestore = runPatchCommand({
      asarPath: fixture.asarPath,
      restore: true,
      dryRun: true,
    });
    NodeAssert.equal(dryRestore.restore.dryRun, true);
    NodeAssert.notDeepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);

    const restored = runPatchCommand({
      asarPath: fixture.asarPath,
      restore: true,
    });
    NodeAssert.equal(restored.restore.selectionMethod, "version-commit-match");
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);

    // Fallback to latest.json even if current app.asar is corrupted.
    NodeFS.writeFileSync(fixture.asarPath, Buffer.from("CORRUPTED"));
    const recovered = runPatchCommand({
      asarPath: fixture.asarPath,
      restore: true,
    });
    NodeAssert.equal(recovered.restore.selectionMethod, "latest-json");
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
  });

  NodeTest.it("7. CLI invocation works end-to-end (--help, --dry-run, patch, --restore)", () => {
    const tmp = makeTempDir("k3-asar-cli-");
    const fixture = createDummyAppFixture(tmp);
    const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);

    const newHtml = Buffer.from("<!doctype html><html><body>CLI PATCHED</body></html>\n");
    const distDir = createDistFixture(tmp, "dist", {
      "index.html": newHtml,
      "assets/font.woff2": fixture.contents.fontWoff2,
    });

    const helpOut = NodeChildProcess.execFileSync(process.execPath, [SCRIPT_PATH, "--help"], {
      encoding: "utf8",
    });
    NodeAssert.match(helpOut, /Usage: node scripts\/k3\/apply-web-patch\.mjs/);

    const dryOut = NodeChildProcess.execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--app",
        fixture.appPath,
        "--dist",
        distDir,
        "--base-commit",
        TEST_COMMIT,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    NodeAssert.match(dryOut, /\[dry-run\] K3 Web ASAR Patch:/);
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);

    NodeAssert.throws(
      () =>
        NodeChildProcess.execFileSync(
          process.execPath,
          [
            SCRIPT_PATH,
            "--asar",
            fixture.asarPath,
            "--dist",
            distDir,
            "--base-commit",
            "00000001111111",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      (error) => error.status === 1 && /Commit hash mismatch/i.test(error.stderr),
    );
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);

    const patchOut = NodeChildProcess.execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--app", fixture.appPath, "--dist", distDir, "--base-commit", TEST_COMMIT],
      { encoding: "utf8" },
    );
    NodeAssert.match(patchOut, /Patch applied successfully\./);
    NodeAssert.deepEqual(
      readAsarFile(fixture.asarPath, "apps/server/dist/client/index.html"),
      newHtml,
    );

    const restoreOut = NodeChildProcess.execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--app", fixture.appPath, "--restore"],
      { encoding: "utf8" },
    );
    NodeAssert.match(restoreOut, /Restore complete\./);
    NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
  });

  NodeTest.it(
    "8. rejects symlinks escaping distDir and circular directory symlinks without creating backups",
    () => {
      const tmp = makeTempDir("k3-asar-symlink-");
      const fixture = createDummyAppFixture(tmp);
      const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);
      const backupDir = NodePath.join(fixture.resourcesDir, ".k3-backups");

      // Symlink pointing outside distDir
      const outsideSecret = NodePath.join(tmp, "outside-secret.txt");
      NodeFS.writeFileSync(outsideSecret, "TOP SECRET\n");
      const escapeDist = createDistFixture(tmp, "dist-escape", {
        "index.html": Buffer.from("<html>OK</html>"),
      });
      NodeFS.symlinkSync(outsideSecret, NodePath.join(escapeDist, "leak.txt"));

      NodeAssert.throws(
        () =>
          runPatchCommand({
            asarPath: fixture.asarPath,
            distDir: escapeDist,
            backupDir,
            baseCommit: TEST_COMMIT,
          }),
        /escapes/i,
      );
      NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
      NodeAssert.equal(NodeFS.existsSync(backupDir), false);

      // Circular directory symlink inside distDir
      const cycleDist = createDistFixture(tmp, "dist-cycle", {
        "index.html": Buffer.from("<html>OK</html>"),
        "sub/nested.js": Buffer.from("export {};\n"),
      });
      NodeFS.symlinkSync("..", NodePath.join(cycleDist, "sub", "loop"));

      NodeAssert.throws(
        () =>
          runPatchCommand({
            asarPath: fixture.asarPath,
            distDir: cycleDist,
            backupDir,
            baseCommit: TEST_COMMIT,
          }),
        /Circular symlink/i,
      );
      NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
      NodeAssert.equal(NodeFS.existsSync(backupDir), false);
    },
  );

  NodeTest.it(
    "9. patches and --restores read-only (0o444) app.asar & backup without EACCES",
    () => {
      const tmp = makeTempDir("k3-asar-readonly-");
      const fixture = createDummyAppFixture(tmp);
      const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);
      const distDir = createDistFixture(tmp, "dist", {
        "index.html": Buffer.from("<html>READONLY PATCHED</html>"),
        "assets/font.woff2": fixture.contents.fontWoff2,
      });

      NodeFS.chmodSync(fixture.asarPath, 0o444);

      try {
        const patched = runPatchCommand({
          asarPath: fixture.asarPath,
          distDir,
          baseCommit: TEST_COMMIT,
        });
        NodeAssert.equal(patched.backup.created, true);
        NodeAssert.equal(NodeFS.statSync(patched.backup.backupPath).mode & 0o777, 0o444);
        NodeAssert.equal(NodeFS.statSync(fixture.asarPath).mode & 0o777, 0o444);

        const restored = runPatchCommand({
          asarPath: fixture.asarPath,
          restore: true,
        });
        NodeAssert.equal(restored.restore.selectionMethod, "version-commit-match");
        NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
        NodeAssert.equal(NodeFS.statSync(fixture.asarPath).mode & 0o777, 0o444);
      } finally {
        try {
          NodeFS.chmodSync(fixture.asarPath, 0o644);
        } catch {
          // Ignore cleanup errors.
        }
      }
    },
  );

  NodeTest.it(
    "10. rejects missing or non-directory --client-prefix without --force and leaves no backup",
    () => {
      const tmp = makeTempDir("k3-asar-prefix-");
      const fixture = createDummyAppFixture(tmp);
      const origAsarBytes = NodeFS.readFileSync(fixture.asarPath);
      const backupDir = NodePath.join(fixture.resourcesDir, ".k3-backups");
      const newHtml = Buffer.from("<html>CUSTOM PREFIX</html>");
      const distDir = createDistFixture(tmp, "dist", {
        "index.html": newHtml,
      });

      // Missing prefix fails cleanly without creating backup
      NodeAssert.throws(
        () =>
          runPatchCommand({
            asarPath: fixture.asarPath,
            distDir,
            backupDir,
            baseCommit: TEST_COMMIT,
            clientPrefix: "apps/server/dist/does-not-exist",
          }),
        /does not exist/i,
      );
      NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
      NodeAssert.equal(NodeFS.existsSync(backupDir), false);

      // Non-directory prefix fails cleanly without creating backup
      NodeAssert.throws(
        () =>
          runPatchCommand({
            asarPath: fixture.asarPath,
            distDir,
            backupDir,
            baseCommit: TEST_COMMIT,
            clientPrefix: "package.json",
          }),
        /not a directory/i,
      );
      NodeAssert.deepEqual(NodeFS.readFileSync(fixture.asarPath), origAsarBytes);
      NodeAssert.equal(NodeFS.existsSync(backupDir), false);

      // With --force, missing prefix is allowed and created cleanly
      runPatchCommand({
        asarPath: fixture.asarPath,
        distDir,
        backupDir,
        baseCommit: TEST_COMMIT,
        clientPrefix: "apps/server/dist/custom-client",
        force: true,
      });
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/custom-client/index.html"),
        newHtml,
      );
    },
  );

  NodeTest.it(
    "11. computes exact 2-block SHA-256 integrity across the 4 MiB boundary (4 MiB + 1 byte)",
    () => {
      const tmp = makeTempDir("k3-asar-multiblock-");
      const fixture = createDummyAppFixture(tmp);
      const largeBuf = Buffer.alloc(ASAR_INTEGRITY_BLOCK_SIZE + 1, 0x41);
      largeBuf[ASAR_INTEGRITY_BLOCK_SIZE] = 0x42;

      const distDir = createDistFixture(tmp, "dist", {
        "index.html": Buffer.from("<html>LARGE</html>"),
        "assets/large.bin": largeBuf,
      });

      runPatchCommand({
        asarPath: fixture.asarPath,
        distDir,
        baseCommit: TEST_COMMIT,
      });

      const { header } = readAsarHeader(fixture.asarPath);
      const largeEntry = getHeaderEntry(header, "apps/server/dist/client/assets/large.bin");
      NodeAssert.ok(largeEntry);
      NodeAssert.equal(largeEntry.size, ASAR_INTEGRITY_BLOCK_SIZE + 1);
      NodeAssert.deepEqual(largeEntry.integrity, {
        algorithm: ASAR_INTEGRITY_ALGORITHM,
        hash: sha256(largeBuf),
        blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
        blocks: [
          sha256(largeBuf.subarray(0, ASAR_INTEGRITY_BLOCK_SIZE)),
          sha256(largeBuf.subarray(ASAR_INTEGRITY_BLOCK_SIZE)),
        ],
      });
      NodeAssert.deepEqual(
        readAsarFile(fixture.asarPath, "apps/server/dist/client/assets/large.bin"),
        largeBuf,
      );
    },
  );

  NodeTest.it(
    "12. rejects path traversal and escaping symlinks in latest.json during --restore",
    () => {
      const tmp = makeTempDir("k3-asar-latest-traversal-");
      const fixture = createDummyAppFixture(tmp);
      const evilFixture = createDummyAppFixture(NodePath.join(tmp, "evil-root"), {
        version: "9.9.9",
      });
      const backupDir = NodePath.join(fixture.resourcesDir, ".k3-backups");
      const latestJsonPath = NodePath.join(backupDir, "latest.json");
      NodeFS.mkdirSync(backupDir, { recursive: true });

      // Corrupt current app.asar so --restore falls back to latest.json
      NodeFS.writeFileSync(fixture.asarPath, Buffer.from("CORRUPTED"));

      // Relative parent traversal
      NodeFS.writeFileSync(
        latestJsonPath,
        JSON.stringify({
          backupFile: "../../../../evil-root/T3 Code (Beta).app/Contents/Resources/app.asar",
        }),
      );
      NodeAssert.throws(
        () => runPatchCommand({ asarPath: fixture.asarPath, backupDir, restore: true }),
        /Invalid backupFile/i,
      );

      // Absolute path in latest.json
      NodeFS.writeFileSync(latestJsonPath, JSON.stringify({ backupFile: evilFixture.asarPath }));
      NodeAssert.throws(
        () => runPatchCommand({ asarPath: fixture.asarPath, backupDir, restore: true }),
        /Invalid backupFile/i,
      );

      // Plain basename that is a symlink resolving outside backupDir
      const escapedLink = NodePath.join(backupDir, "escaped.asar");
      NodeFS.symlinkSync(evilFixture.asarPath, escapedLink);
      NodeFS.writeFileSync(latestJsonPath, JSON.stringify({ backupFile: "escaped.asar" }));
      NodeAssert.throws(
        () => runPatchCommand({ asarPath: fixture.asarPath, backupDir, restore: true }),
        /Invalid backupFile.*resolves outside/i,
      );
    },
  );
});
