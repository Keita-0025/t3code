import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import {
  buildAsarArchive,
  computeFileIntegrity,
  getBackupFilename,
  readAsarFile,
  sha256FileSync,
} from "../apply-web-patch.mjs";
import {
  DEFAULT_TARGETS_PATH,
  K3_SYNC_ARTIFACT_KIND,
  RECOVER_STATE_FILENAME,
  formatHumanSummary,
  loadTargetsRegistry,
  parseInfoPlistStrings,
  runRecoverCommand,
  validateK3CodeCheckout,
  verifyTarEntriesSafe,
} from "../recover.mjs";

const TEST_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const K3_WRAPPER_PATH = NodePath.resolve(TEST_DIR, "..", "k3");
const RECOVER_SCRIPT_PATH = NodePath.resolve(TEST_DIR, "..", "recover.mjs");

const V0118_VERSION = "0.1.18";
const V0118_COMMIT = "54edf6af83e72fefa86c2977afdd762b9075101c";
const V0116_VERSION = "0.1.16";
const V0116_COMMIT = "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff";

const ALL_14_FEATURE_IDS = [
  "command-spotlight",
  "project-scope-follow",
  "command-detail-panel",
  "sidebar-inbox",
  "sidebar-inbox-default-collapsed",
  "skill-content-panel",
  "sidebar-unified-shelves",
  "strict-section-collapse",
  "project-last-thread",
  "sidebar-scope-header",
  "sidebar-scoped-empty-state",
  "sidebar-empty-inbox-align",
  "spotlight-jk-window-nav",
  "thread-link-panel",
];

function sha256Buf(buf) {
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

function makeInfoPlistXml({
  bundleIdentifier = "com.t3tools.t3code.beta",
  shortVersion = V0118_VERSION,
  bundleVersion = "118",
  executable = "T3 Code (Beta)",
} = {}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>CFBundleIdentifier</key>`,
    `  <string>${bundleIdentifier}</string>`,
    `  <key>CFBundleShortVersionString</key>`,
    `  <string>${shortVersion}</string>`,
    `  <key>CFBundleVersion</key>`,
    `  <string>${bundleVersion}</string>`,
    `  <key>CFBundleExecutable</key>`,
    `  <string>${executable}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function createSyntheticT3App(
  rootDir,
  {
    version = V0118_VERSION,
    commit = V0118_COMMIT,
    plistVersion = version,
    includePlist = true,
  } = {},
) {
  const appPath = NodePath.join(rootDir, "T3 Code (Beta).app");
  const contentsDir = NodePath.join(appPath, "Contents");
  const resourcesDir = NodePath.join(contentsDir, "Resources");
  const asarPath = NodePath.join(resourcesDir, "app.asar");
  const unpackedDir = `${asarPath}.unpacked`;
  const backupDir = NodePath.join(resourcesDir, ".k3-backups");

  NodeFS.mkdirSync(resourcesDir, { recursive: true });
  NodeFS.mkdirSync(unpackedDir, { recursive: true });

  if (includePlist) {
    NodeFS.writeFileSync(
      NodePath.join(contentsDir, "Info.plist"),
      makeInfoPlistXml({ shortVersion: plistVersion }),
      "utf8",
    );
  }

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
  const serverIndexContent = Buffer.from("export const server = 'v0.1.18';\n", "utf8");
  const oldIndexHtml = Buffer.from(
    "<!doctype html><html><body>OFFICIAL CLIENT</body></html>\n",
    "utf8",
  );
  const oldJs = Buffer.from("console.log('official-client');\n", "utf8");
  const nativeDylib = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x01, 0x02, 0x03, 0x04]);

  const nativePath = NodePath.join(unpackedDir, "node_modules", "native.dylib");
  NodeFS.mkdirSync(NodePath.dirname(nativePath), { recursive: true });
  NodeFS.writeFileSync(nativePath, nativeDylib);

  const header = { files: {} };
  const sources = [];
  let offset = 0;

  const addPacked = (relPosixPath, buffer) => {
    insertEntry(header, relPosixPath, {
      size: buffer.length,
      offset: String(offset),
      integrity: computeFileIntegrity(buffer),
    });
    sources.push({ kind: "buffer", buffer });
    offset += buffer.length;
  };

  addPacked("package.json", pkgContent);
  addPacked("apps/server/dist/index.mjs", serverIndexContent);
  addPacked("apps/server/dist/client/index.html", oldIndexHtml);
  addPacked("apps/server/dist/client/assets/official.js", oldJs);
  insertEntry(header, "node_modules/native.dylib", {
    size: nativeDylib.length,
    unpacked: true,
    integrity: computeFileIntegrity(nativeDylib),
  });

  buildAsarArchive({ header, sources, outPath: asarPath, mode: 0o644 });

  return {
    appPath,
    resourcesDir,
    asarPath,
    unpackedDir,
    backupDir,
    origAsarSha256: sha256FileSync(asarPath),
    contents: {
      pkgContent,
      serverIndexContent,
      oldIndexHtml,
      oldJs,
      nativeDylib,
    },
  };
}

function createSyntheticBundle(
  rootDir,
  {
    name = "k3-bundle-v0.1.18",
    commit = V0118_COMMIT,
    version = V0118_VERSION,
    distFiles = {
      "index.html": "<!doctype html><html><body>K3 RECOVERED v0.1.18</body></html>\n",
      "assets/k3-main.js": "export const k3 = 'all-14-features';\n",
      "assets/k3-style.css": ".k3-spotlight { display: block; }\n",
    },
    featureIds = ALL_14_FEATURE_IDS,
    overallStatus = "passed",
    heldFeatures = [],
    unverifiableFeatures = [],
    artifactKind = K3_SYNC_ARTIFACT_KIND,
    includeProof = true,
    manifestUsesDistPrefix = true,
  } = {},
) {
  const bundleDir = NodePath.join(rootDir, name);
  const distDir = NodePath.join(bundleDir, "dist");
  NodeFS.mkdirSync(distDir, { recursive: true });

  const manifestLines = [];
  const sortedPaths = Object.keys(distFiles).sort();
  for (const relPosix of sortedPaths) {
    const absPath = NodePath.join(distDir, ...relPosix.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
    const data = Buffer.isBuffer(distFiles[relPosix])
      ? distFiles[relPosix]
      : Buffer.from(distFiles[relPosix], "utf8");
    NodeFS.writeFileSync(absPath, data);
    const hash = sha256Buf(data);
    const entryName = manifestUsesDistPrefix ? `dist/${relPosix}` : relPosix;
    manifestLines.push(`${hash}  ${entryName}`);
  }

  const manifestPath = NodePath.join(bundleDir, "MANIFEST.sha256");
  NodeFS.writeFileSync(manifestPath, `${manifestLines.join("\n")}\n`, "utf8");
  const manifestSha256 = sha256FileSync(manifestPath);

  const syncReport = {
    artifactKind,
    schemaVersion: 1,
    generatedAt: "2026-12-28T00:00:00.000Z",
    overallStatus,
    upstreamBase: {
      ref: `v${version}`,
      commit,
    },
    includedFeatures: featureIds.map((id) => ({
      id,
      name: id,
      branch: `k3/${id}`,
      pinnedSha: "1111111111111111111111111111111111111111",
      applyMethod: "compat-patch",
    })),
    heldFeatures,
    unverifiableFeatures,
    disabledFeatures: [],
  };
  const syncReportPath = NodePath.join(bundleDir, "sync-report.json");
  NodeFS.writeFileSync(syncReportPath, `${JSON.stringify(syncReport, null, 2)}\n`, "utf8");

  let proofPath = null;
  if (includeProof) {
    proofPath = NodePath.join(bundleDir, "proof.json");
    const proof = {
      schemaVersion: 1,
      upstreamCommit: commit,
      manifestSha256,
      requiredFeatureIds: [...featureIds],
      distFileCount: sortedPaths.length,
    };
    NodeFS.writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`, "utf8");
  }

  return {
    bundleDir,
    distDir,
    manifestPath,
    manifestSha256,
    syncReportPath,
    proofPath,
  };
}

function createSplitHandoffFromBundle(
  rootDir,
  bundleDir,
  { dirName = "cloud-inbox-handoff", archiveName = "k3-v0.1.18-bundle.tar.gz" } = {},
) {
  const handoffDir = NodePath.join(rootDir, dirName);
  NodeFS.mkdirSync(handoffDir, { recursive: true });
  const tempTarPath = NodePath.join(rootDir, archiveName);

  const tarRes = NodeChildProcess.spawnSync(
    "tar",
    ["-czf", tempTarPath, "-C", NodePath.dirname(bundleDir), NodePath.basename(bundleDir)],
    { encoding: "utf8" },
  );
  NodeAssert.equal(tarRes.status, 0, `tar create failed: ${tarRes.stderr}`);

  const fullBuf = NodeFS.readFileSync(tempTarPath);
  const combinedSha = sha256Buf(fullBuf);
  const splitPoint = Math.max(1, Math.floor(fullBuf.length / 2));
  const part0 = fullBuf.subarray(0, splitPoint);
  const part1 = fullBuf.subarray(splitPoint);

  const part0Name = `${archiveName}.part-000`;
  const part1Name = `${archiveName}.part-001`;
  NodeFS.writeFileSync(NodePath.join(handoffDir, part0Name), part0);
  NodeFS.writeFileSync(NodePath.join(handoffDir, part1Name), part1);

  const sumsContent =
    [
      `${sha256Buf(part0)}  ${part0Name}`,
      `${sha256Buf(part1)}  ${part1Name}`,
      `${combinedSha}  ${archiveName}`,
    ].join("\n") + "\n";
  NodeFS.writeFileSync(NodePath.join(handoffDir, "SHA256SUMS"), sumsContent, "utf8");
  NodeFS.rmSync(tempTarPath, { force: true });

  return {
    handoffDir,
    archiveName,
    part0Path: NodePath.join(handoffDir, part0Name),
    part1Path: NodePath.join(handoffDir, part1Name),
    combinedSha,
  };
}

function createSyntheticK3App(rootDir, { healthy = true, version = "1.2.3" } = {}) {
  const k3AppPath = NodePath.join(rootDir, "K3 Code.app");
  const contentsDir = NodePath.join(k3AppPath, "Contents");
  const macosDir = NodePath.join(contentsDir, "MacOS");
  NodeFS.mkdirSync(macosDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(contentsDir, "Info.plist"),
    makeInfoPlistXml({
      bundleIdentifier: "dev.keta.k3-code",
      shortVersion: version,
      bundleVersion: "42",
      executable: "K3Code",
    }),
    "utf8",
  );
  if (healthy) {
    const execPath = NodePath.join(macosDir, "K3Code");
    NodeFS.writeFileSync(execPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  return { k3AppPath };
}

function createSyntheticK3Checkout(
  rootDir,
  {
    name = "k3-code-checkout",
    remoteUrl = "https://github.com/Keita-0025/k3-code.git",
    includeInstallSh = true,
    installShExecutable = true,
    markerFileName = "installed.marker",
  } = {},
) {
  const checkoutDir = NodePath.join(rootDir, name);
  NodeFS.mkdirSync(checkoutDir, { recursive: true });
  const initRes = NodeChildProcess.spawnSync("git", ["init", "-q"], {
    cwd: checkoutDir,
    encoding: "utf8",
  });
  NodeAssert.equal(initRes.status, 0, `git init failed: ${initRes.stderr}`);
  if (remoteUrl) {
    const remoteRes = NodeChildProcess.spawnSync("git", ["remote", "add", "origin", remoteUrl], {
      cwd: checkoutDir,
      encoding: "utf8",
    });
    NodeAssert.equal(remoteRes.status, 0, `git remote add failed: ${remoteRes.stderr}`);
  }
  const markerPath = NodePath.join(checkoutDir, markerFileName);
  if (includeInstallSh) {
    const scriptPath = NodePath.join(checkoutDir, "install.sh");
    NodeFS.writeFileSync(
      scriptPath,
      `#!/usr/bin/env bash\nset -euo pipefail\necho "installed-ok" > "${markerPath}"\n`,
      { mode: installShExecutable ? 0o755 : 0o644 },
    );
  }
  return { checkoutDir, markerPath };
}

function makeCleanDeps(homeDir, overrides = {}) {
  return {
    homeDir,
    listProcesses: () => [],
    statfsSync: () => ({ bsize: 4096, bavail: 1024 * 1024 }), // 4 GiB free
    minFreeMarginBytes: 1024 * 1024, // 1 MiB for fast synthetic tests
    inspectSignature: () => ({
      platform: "darwin",
      checked: true,
      status: "valid",
      valid: true,
      identifier: "com.t3tools.t3code.beta",
      teamIdentifier: "TESTTEAM01",
      authorities: ["Developer ID Application: Ping Labs (TESTTEAM01)"],
      details: "valid on disk",
    }),
    ...overrides,
  };
}

NodeTest.describe("K3 one-command recovery CLI (recover.mjs + targets.json)", () => {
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
    "1. targets.json contains exact official v0.1.16 & v0.1.18 metadata and digests",
    () => {
      const registry = loadTargetsRegistry(DEFAULT_TARGETS_PATH);
      NodeAssert.equal(registry.schemaVersion, 1);

      const v16 = registry.targets["v0.1.16"];
      NodeAssert.ok(v16);
      NodeAssert.equal(v16.version, V0116_VERSION);
      NodeAssert.equal(v16.commit, V0116_COMMIT);
      NodeAssert.equal(v16.syncMode, "git-commits");
      NodeAssert.deepEqual(v16.requiredFeatureIds, ALL_14_FEATURE_IDS);

      const v18 = registry.targets["v0.1.18"];
      NodeAssert.ok(v18);
      NodeAssert.equal(v18.version, V0118_VERSION);
      NodeAssert.equal(v18.commit, V0118_COMMIT);
      NodeAssert.equal(v18.syncMode, "compat-patches");
      NodeAssert.equal(v18.compatManifest, "scripts/k3/compat/v0.1.18/manifest.json");
      NodeAssert.deepEqual(v18.requiredFeatureIds, ALL_14_FEATURE_IDS);
      NodeAssert.equal(v18.officialRelease.repo, "pingdotgg/t3code");
      NodeAssert.equal(v18.officialRelease.tag, "v0.1.18");
      NodeAssert.equal(v18.officialRelease.publishedAt, "2026-12-26T00:39:33Z");
      NodeAssert.equal(
        v18.officialRelease.assets["T3-Code-0.1.18-arm64.dmg"].sha256,
        "aef1837580457409aa11b1d5ff4fdc140286e70f0287114512e75e7d8d242adf",
      );
      NodeAssert.equal(v18.officialRelease.assets["T3-Code-0.1.18-arm64.dmg"].size, 248193216);
      NodeAssert.equal(
        v18.officialRelease.assets["latest-mac.yml"].sha256,
        "c29896fbb2cdf55ae57d6c2285920320a4f6de2a2125f6513210cfd253f0c9f9",
      );
      NodeAssert.equal(v18.officialRelease.assets["latest-mac.yml"].size, 681);
    },
  );

  NodeTest.it(
    "2. happy path: dry-run (0 writes) -> apply -> post-verify -> idempotent re-run -> restore",
    () => {
      const tmp = makeTempDir("k3-recover-happy-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 2a. Dry-run: zero mutations
      const dryRes = runRecoverCommand(
        {
          appPath: app.appPath,
          bundlePath: bundle.bundleDir,
          dryRun: true,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(dryRes.ok, true);
      NodeAssert.equal(dryRes.status, "dry_run_ok");
      NodeAssert.equal(dryRes.changed, false);
      NodeAssert.equal(dryRes.exitCode, 0);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 2b. Apply + post-apply verification
      const applyRes = runRecoverCommand(
        {
          appPath: app.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(applyRes.ok, true, applyRes.error);
      NodeAssert.equal(applyRes.status, "applied");
      NodeAssert.equal(applyRes.changed, true);
      NodeAssert.equal(applyRes.asarChanged, true);
      NodeAssert.equal(applyRes.exitCode, 0);
      NodeAssert.equal(applyRes.postVerify.matched, true);
      NodeAssert.equal(applyRes.postVerify.verifiedFileCount, 3);

      // Original backup created and matches original SHA-256
      const expectedBackupPath = NodePath.join(
        app.backupDir,
        getBackupFilename(V0118_VERSION, V0118_COMMIT),
      );
      NodeAssert.equal(applyRes.backup.backupPath, expectedBackupPath);
      NodeAssert.equal(sha256FileSync(expectedBackupPath), app.origAsarSha256);

      // State file written & temp pre-apply snapshot cleaned up
      const statePath = NodePath.join(app.backupDir, RECOVER_STATE_FILENAME);
      NodeAssert.equal(NodeFS.existsSync(statePath), true);
      const backupDirEntries = NodeFS.readdirSync(app.backupDir);
      NodeAssert.equal(
        backupDirEntries.some((f) => f.includes("k3-preapply")),
        false,
        "Temporary pre-apply snapshot should be cleaned up",
      );

      // Patched client files match bundle, non-client & unpacked preserved
      NodeAssert.equal(
        readAsarFile(app.asarPath, "apps/server/dist/client/index.html").toString("utf8"),
        "<!doctype html><html><body>K3 RECOVERED v0.1.18</body></html>\n",
      );
      NodeAssert.deepEqual(
        readAsarFile(app.asarPath, "apps/server/dist/index.mjs"),
        app.contents.serverIndexContent,
      );
      NodeAssert.deepEqual(
        readAsarFile(app.asarPath, "node_modules/native.dylib"),
        app.contents.nativeDylib,
      );

      const patchedSha = sha256FileSync(app.asarPath);
      NodeAssert.notEqual(patchedSha, app.origAsarSha256);

      // 2c. Idempotent re-run does NOT rewrite app.asar or overwrite original backup
      const beforeMtime = NodeFS.statSync(app.asarPath).mtimeMs;
      const rerunRes = runRecoverCommand(
        {
          appPath: app.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(rerunRes.ok, true);
      NodeAssert.equal(rerunRes.status, "already_applied");
      NodeAssert.equal(rerunRes.changed, false);
      NodeAssert.equal(rerunRes.asarChanged, false);
      NodeAssert.equal(rerunRes.exitCode, 0);
      NodeAssert.equal(NodeFS.statSync(app.asarPath).mtimeMs, beforeMtime);
      NodeAssert.equal(sha256FileSync(expectedBackupPath), app.origAsarSha256);

      // 2d. --restore restores original app.asar byte-for-byte
      const restoreRes = runRecoverCommand(
        {
          appPath: app.appPath,
          restore: true,
        },
        deps,
      );
      NodeAssert.equal(restoreRes.ok, true, restoreRes.error);
      NodeAssert.equal(restoreRes.status, "restored");
      NodeAssert.equal(restoreRes.changed, true);
      NodeAssert.equal(restoreRes.exitCode, 0);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.match(restoreRes.signatureImpact.dbCompatibilityNote, /v0\.1\.18/);
      NodeAssert.match(restoreRes.signatureImpact.impacts.join("\n"), /signature/i);

      // Re-running --restore is idempotent
      const restoreAgain = runRecoverCommand(
        {
          appPath: app.appPath,
          restore: true,
        },
        deps,
      );
      NodeAssert.equal(restoreAgain.ok, true);
      NodeAssert.equal(restoreAgain.status, "already_restored");
      NodeAssert.equal(restoreAgain.changed, false);
    },
  );

  NodeTest.it(
    "3. split cloud-inbox handoff bundle (SHA256SUMS + *.tar.gz.part-000/.part-001) end-to-end",
    () => {
      const tmp = makeTempDir("k3-recover-split-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);
      const handoff = createSplitHandoffFromBundle(tmp, bundle.bundleDir);
      const deps = makeCleanDeps(fakeHome);

      const res = runRecoverCommand(
        {
          appPath: app.appPath,
          bundlePath: handoff.handoffDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(res.ok, true, res.error);
      NodeAssert.equal(res.status, "applied");
      NodeAssert.equal(res.bundle.mode, "split-archive-bundle");
      NodeAssert.equal(res.bundle.archiveInfo.partCount, 2);
      NodeAssert.equal(res.bundle.archiveInfo.combinedArchiveSha256, handoff.combinedSha);
      NodeAssert.equal(
        readAsarFile(app.asarPath, "apps/server/dist/client/assets/k3-main.js").toString("utf8"),
        "export const k3 = 'all-14-features';\n",
      );

      // Corrupting a split part fails closed with 0 mutations on a fresh app
      const tmp2 = makeTempDir("k3-recover-split-bad-");
      const app2 = createSyntheticT3App(tmp2);
      const handoff2 = createSplitHandoffFromBundle(tmp2, bundle.bundleDir);
      const rawPart = NodeFS.readFileSync(handoff2.part1Path);
      rawPart[0] ^= 0xff;
      NodeFS.writeFileSync(handoff2.part1Path, rawPart);

      const badRes = runRecoverCommand(
        {
          appPath: app2.appPath,
          bundlePath: handoff2.handoffDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(badRes.ok, false);
      NodeAssert.equal(badRes.failedGate, "bundle_integrity");
      NodeAssert.match(badRes.error, /SHA-256 mismatch/i);
      NodeAssert.equal(sha256FileSync(app2.asarPath), app2.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app2.backupDir), false);
    },
  );

  NodeTest.it(
    "4. fail-closed preflight rejects wrong commit, unknown target, and Info.plist version mismatch with 0 writes",
    () => {
      const tmp = makeTempDir("k3-recover-preflight-meta-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const bundle = createSyntheticBundle(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 4a. Unknown commit hash
      const badCommitDir = NodePath.join(tmp, "bad-commit");
      const badCommitApp = createSyntheticT3App(badCommitDir, {
        version: V0118_VERSION,
        commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      });
      const r1 = runRecoverCommand(
        { appPath: badCommitApp.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "target_alignment");
      NodeAssert.equal(sha256FileSync(badCommitApp.asarPath), badCommitApp.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(badCommitApp.backupDir), false);

      // 4b. Unknown explicit --target
      const goodAppDir = NodePath.join(tmp, "good-app");
      const goodApp = createSyntheticT3App(goodAppDir);
      const r2 = runRecoverCommand(
        {
          appPath: goodApp.appPath,
          bundlePath: bundle.bundleDir,
          targetRef: "v9.9.9",
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "target_alignment");
      NodeAssert.match(r2.error, /Unknown --target/i);
      NodeAssert.equal(sha256FileSync(goodApp.asarPath), goodApp.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(goodApp.backupDir), false);

      // 4c. Info.plist CFBundleShortVersionString mismatch
      const plistMismatchDir = NodePath.join(tmp, "plist-mismatch");
      const plistMismatchApp = createSyntheticT3App(plistMismatchDir, {
        version: V0118_VERSION,
        plistVersion: V0116_VERSION,
      });
      const r3 = runRecoverCommand(
        { appPath: plistMismatchApp.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r3.ok, false);
      NodeAssert.equal(r3.failedGate, "info_plist_version_mismatch");
      NodeAssert.match(r3.error, /CFBundleShortVersionString/);
      NodeAssert.equal(sha256FileSync(plistMismatchApp.asarPath), plistMismatchApp.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(plistMismatchApp.backupDir), false);
    },
  );

  NodeTest.it(
    "5. fail-closed preflight rejects corrupted MANIFEST.sha256, extra unlisted dist file, and bad proof.json",
    () => {
      const tmp = makeTempDir("k3-recover-tamper-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 5a. Corrupted file checksum vs MANIFEST.sha256
      const b1 = createSyntheticBundle(tmp, { name: "tampered-checksum" });
      NodeFS.writeFileSync(NodePath.join(b1.distDir, "index.html"), "TAMPERED HTML\n", "utf8");
      const r1 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: b1.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "bundle_integrity");
      NodeAssert.match(r1.error, /checksum mismatch/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 5b. Unlisted extra file inside dist/
      const b2 = createSyntheticBundle(tmp, { name: "extra-file" });
      NodeFS.writeFileSync(
        NodePath.join(b2.distDir, "assets", "injected.js"),
        "alert(1)\n",
        "utf8",
      );
      const r2 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: b2.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "bundle_integrity");
      NodeAssert.match(r2.error, /unlisted extra file/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 5c. Corrupted proof.json manifestSha256
      const b3 = createSyntheticBundle(tmp, { name: "bad-proof" });
      const proof = JSON.parse(NodeFS.readFileSync(b3.proofPath, "utf8"));
      proof.manifestSha256 = "0".repeat(64);
      NodeFS.writeFileSync(b3.proofPath, JSON.stringify(proof, null, 2));
      const r3 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: b3.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r3.ok, false);
      NodeAssert.equal(r3.failedGate, "bundle_integrity");
      NodeAssert.match(r3.error, /proof\.json manifestSha256 mismatch/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);
    },
  );

  NodeTest.it(
    "6. fail-closed preflight rejects non-strict sync-report.json (partial_success, heldFeatures, missing #9 or #11)",
    () => {
      const tmp = makeTempDir("k3-recover-strict-report-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 6a. partial_success + heldFeatures
      const bPartial = createSyntheticBundle(tmp, {
        name: "partial-bundle",
        overallStatus: "partial_success",
        heldFeatures: [{ id: "thread-link-panel", reason: "conflict" }],
        featureIds: ALL_14_FEATURE_IDS.filter((id) => id !== "thread-link-panel"),
        includeProof: false,
      });
      const r1 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bPartial.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "bundle_integrity");
      NodeAssert.match(r1.error, /overallStatus|heldFeatures/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 6b. overallStatus=passed but missing feature #9 (spotlight-jk-window-nav) & #11 (sidebar-scope-header)
      const bMissing = createSyntheticBundle(tmp, {
        name: "missing-features-bundle",
        overallStatus: "passed",
        featureIds: ALL_14_FEATURE_IDS.filter(
          (id) => id !== "spotlight-jk-window-nav" && id !== "sidebar-scope-header",
        ),
        includeProof: false,
      });
      const r2 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bMissing.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "bundle_integrity");
      NodeAssert.match(r2.error, /spotlight-jk-window-nav/);
      NodeAssert.match(r2.error, /sidebar-scope-header/);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);
    },
  );

  NodeTest.it(
    "7. fail-closed preflight rejects running T3 Code app (apply & restore) and insufficient disk space",
    () => {
      const tmp = makeTempDir("k3-recover-guards-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);

      // 7a. Running T3 Code app blocks apply
      const runningDeps = makeCleanDeps(fakeHome, {
        listProcesses: () => [
          { pid: 99123, command: `${app.appPath}/Contents/MacOS/T3 Code (Beta) --type=renderer` },
        ],
      });
      const rRun = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        runningDeps,
      );
      NodeAssert.equal(rRun.ok, false);
      NodeAssert.equal(rRun.failedGate, "running_process");
      NodeAssert.match(rRun.error, /99123/);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 7b. Running T3 Code app blocks --restore
      const rRestoreRun = runRecoverCommand({ appPath: app.appPath, restore: true }, runningDeps);
      NodeAssert.equal(rRestoreRun.ok, false);
      NodeAssert.equal(rRestoreRun.failedGate, "running_process");

      // 7c. Insufficient disk space blocks apply with 0 writes
      const lowDiskDeps = makeCleanDeps(fakeHome, {
        statfsSync: () => ({ bsize: 4096, bavail: 2 }), // 8 KiB free
        minFreeMarginBytes: 128 * 1024 * 1024,
      });
      const rDisk = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        lowDiskDeps,
      );
      NodeAssert.equal(rDisk.ok, false);
      NodeAssert.equal(rDisk.failedGate, "disk_space");
      NodeAssert.match(rDisk.error, /Insufficient free disk space/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);
    },
  );

  NodeTest.it(
    "8. split bundle rejects tar path traversal (../escape) and escaping symlinks before extraction",
    () => {
      const tmp = makeTempDir("k3-recover-tar-traversal-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 8a. Craft a real gzipped tar archive containing "../escape.txt" via Python tarfile
      const handoffTraversal = NodePath.join(tmp, "handoff-traversal");
      NodeFS.mkdirSync(handoffTraversal, { recursive: true });
      const evilTarPath = NodePath.join(handoffTraversal, "evil.tar.gz");
      const pyScript = [
        "import io, tarfile, sys",
        "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
        "  data = b'pwned'",
        "  ti = tarfile.TarInfo('../escape.txt')",
        "  ti.size = len(data)",
        "  tf.addfile(ti, io.BytesIO(data))",
      ].join("\n");
      const pyRes = NodeChildProcess.spawnSync("python3", ["-c", pyScript, evilTarPath], {
        encoding: "utf8",
      });
      NodeAssert.equal(pyRes.status, 0, `python3 tarfile failed: ${pyRes.stderr}`);
      const evilSha = sha256FileSync(evilTarPath);
      NodeFS.writeFileSync(
        NodePath.join(handoffTraversal, "SHA256SUMS"),
        `${evilSha}  evil.tar.gz\n`,
        "utf8",
      );

      const r1 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: handoffTraversal, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "bundle_integrity");
      NodeAssert.match(r1.error, /path traversal/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 8b. Craft a real gzipped tar archive containing a symlink escaping extraction root
      const handoffSymlink = NodePath.join(tmp, "handoff-symlink");
      NodeFS.mkdirSync(handoffSymlink, { recursive: true });
      const symTarPath = NodePath.join(handoffSymlink, "symlink-escape.tar.gz");
      const pySymScript = [
        "import tarfile, sys",
        "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
        "  ti = tarfile.TarInfo('dist/evil-link')",
        "  ti.type = tarfile.SYMTYPE",
        "  ti.linkname = '../../../etc/passwd'",
        "  tf.addfile(ti)",
      ].join("\n");
      const pySymRes = NodeChildProcess.spawnSync("python3", ["-c", pySymScript, symTarPath], {
        encoding: "utf8",
      });
      NodeAssert.equal(pySymRes.status, 0, `python3 symlink tar failed: ${pySymRes.stderr}`);
      const symSha = sha256FileSync(symTarPath);
      NodeFS.writeFileSync(
        NodePath.join(handoffSymlink, "SHA256SUMS"),
        `${symSha}  symlink-escape.tar.gz\n`,
        "utf8",
      );

      const r2 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: handoffSymlink, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "bundle_integrity");
      NodeAssert.match(r2.error, /forbidden symlink/i);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 8c. Even an in-root symlink is unconditionally rejected
      const handoffInRootSymlink = NodePath.join(tmp, "handoff-inroot-symlink");
      NodeFS.mkdirSync(handoffInRootSymlink, { recursive: true });
      const inRootSymTarPath = NodePath.join(handoffInRootSymlink, "inroot-symlink.tar.gz");
      const pyInRootSymScript = [
        "import io, tarfile, sys",
        "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
        "  data = b'ok'",
        "  f = tarfile.TarInfo('dist/a.txt')",
        "  f.size = len(data)",
        "  tf.addfile(f, io.BytesIO(data))",
        "  s = tarfile.TarInfo('dist/b-link.txt')",
        "  s.type = tarfile.SYMTYPE",
        "  s.linkname = 'a.txt'",
        "  tf.addfile(s)",
      ].join("\n");
      const pyInRootRes = NodeChildProcess.spawnSync(
        "python3",
        ["-c", pyInRootSymScript, inRootSymTarPath],
        {
          encoding: "utf8",
        },
      );
      NodeAssert.equal(
        pyInRootRes.status,
        0,
        `python3 in-root symlink tar failed: ${pyInRootRes.stderr}`,
      );
      NodeFS.writeFileSync(
        NodePath.join(handoffInRootSymlink, "SHA256SUMS"),
        `${sha256FileSync(inRootSymTarPath)}  inroot-symlink.tar.gz\n`,
        "utf8",
      );
      const r3 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: handoffInRootSymlink, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r3.ok, false);
      NodeAssert.equal(r3.failedGate, "bundle_integrity");
      NodeAssert.match(r3.error, /forbidden symlink/i);

      // 8d. Tar archive containing a hardlink (h) is unconditionally rejected
      const handoffHardlink = NodePath.join(tmp, "handoff-hardlink");
      NodeFS.mkdirSync(handoffHardlink, { recursive: true });
      const hardlinkTarPath = NodePath.join(handoffHardlink, "hardlink.tar.gz");
      const pyHardlinkScript = [
        "import io, tarfile, sys",
        "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
        "  data = b'ok'",
        "  f = tarfile.TarInfo('dist/a.txt')",
        "  f.size = len(data)",
        "  tf.addfile(f, io.BytesIO(data))",
        "  h = tarfile.TarInfo('dist/b-hardlink.txt')",
        "  h.type = tarfile.LNKTYPE",
        "  h.linkname = 'dist/a.txt'",
        "  tf.addfile(h)",
      ].join("\n");
      const pyHardRes = NodeChildProcess.spawnSync(
        "python3",
        ["-c", pyHardlinkScript, hardlinkTarPath],
        {
          encoding: "utf8",
        },
      );
      NodeAssert.equal(pyHardRes.status, 0, `python3 hardlink tar failed: ${pyHardRes.stderr}`);
      NodeFS.writeFileSync(
        NodePath.join(handoffHardlink, "SHA256SUMS"),
        `${sha256FileSync(hardlinkTarPath)}  hardlink.tar.gz\n`,
        "utf8",
      );
      const r4 = runRecoverCommand(
        { appPath: app.appPath, bundlePath: handoffHardlink, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(r4.ok, false);
      NodeAssert.equal(r4.failedGate, "bundle_integrity");
      NodeAssert.match(r4.error, /forbidden hardlink/i);

      // 8e. verifyTarEntriesSafe rejects -tzf vs -tvzf count mismatch and CR/NUL control chars
      NodeAssert.throws(
        () =>
          verifyTarEntriesSafe("/fake.tar.gz", {
            runTar: (args) =>
              args[0] === "-tzf"
                ? { ok: true, status: 0, stdout: "dist/a.txt\ndist/b.txt\n", stderr: "" }
                : {
                    ok: true,
                    status: 0,
                    stdout: "-rw-r--r-- 0/0 2 2026-01-01 00:00 dist/a.txt\n",
                    stderr: "",
                  },
          }),
        /count mismatch/i,
      );
      NodeAssert.throws(
        () =>
          verifyTarEntriesSafe("/fake.tar.gz", {
            runTar: () => ({ ok: true, status: 0, stdout: "dist/evil\rname.txt\n", stderr: "" }),
          }),
        /control character/i,
      );
    },
  );

  NodeTest.it(
    "9. fault-injection automatic rollback restores exact pre-apply app.asar SHA-256 on write error or post-verify failure",
    () => {
      const tmp = makeTempDir("k3-recover-rollback-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app1 = createSyntheticT3App(NodePath.join(tmp, "case-write-error"));
      const bundle = createSyntheticBundle(tmp);

      // 9a. Mid-write corruption + throw during patchAsarClientFiles
      const writeFailDeps = makeCleanDeps(fakeHome, {
        patchAsarClientFiles: ({ asarPath }) => {
          NodeFS.writeFileSync(asarPath, Buffer.from("CORRUPTED-HALF-WRITTEN-ASAR"));
          throw new Error("Simulated EIO mid-patch failure");
        },
      });
      const r1 = runRecoverCommand(
        { appPath: app1.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        writeFailDeps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.exitCode, 1);
      NodeAssert.equal(r1.status, "rolled_back");
      NodeAssert.equal(r1.rolledBack, true);
      NodeAssert.equal(r1.rollbackVerified, true);
      NodeAssert.equal(r1.rolledBackSha256, app1.origAsarSha256);
      NodeAssert.equal(sha256FileSync(app1.asarPath), app1.origAsarSha256);

      // 9b. Post-apply verification failure (wrong file written into ASAR)
      const app2 = createSyntheticT3App(NodePath.join(tmp, "case-post-verify-fail"));
      const postVerifyFailDeps = makeCleanDeps(fakeHome, {
        patchAsarClientFiles: ({ asarPath }) => {
          const pkgContent = app2.contents.pkgContent;
          const badHtml = Buffer.from("WRONG CLIENT CONTENT\n", "utf8");
          const header = { files: {} };
          const sources = [];
          let offset = 0;
          const add = (p, b) => {
            insertEntry(header, p, {
              size: b.length,
              offset: String(offset),
              integrity: computeFileIntegrity(b),
            });
            sources.push({ kind: "buffer", buffer: b });
            offset += b.length;
          };
          add("package.json", pkgContent);
          add("apps/server/dist/client/index.html", badHtml);
          buildAsarArchive({ header, sources, outPath: asarPath, mode: 0o644 });
          return { syntheticBadPatch: true };
        },
      });

      const r2 = runRecoverCommand(
        { appPath: app2.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        postVerifyFailDeps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.exitCode, 1);
      NodeAssert.equal(r2.status, "rolled_back");
      NodeAssert.equal(r2.rolledBack, true);
      NodeAssert.equal(r2.rollbackVerified, true);
      NodeAssert.match(r2.error, /Post-apply ASAR verification failed/i);
      NodeAssert.equal(sha256FileSync(app2.asarPath), app2.origAsarSha256);

      // 9c. Upgrade from an older K3 patch fails mid-patch -> rolls back to older patched state while keeping pristine official backup intact
      const app3 = createSyntheticT3App(NodePath.join(tmp, "case-upgrade-rollback"));
      const firstApply = runRecoverCommand(
        { appPath: app3.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(firstApply.ok, true);
      const patchedV1Sha = sha256FileSync(app3.asarPath);
      const bundleV2 = createSyntheticBundle(tmp, {
        name: "k3-bundle-v0.1.18-rev2",
        distFiles: {
          "index.html": "<!doctype html><html><body>K3 RECOVERED v0.1.18 REV2</body></html>\n",
          "assets/k3-main.js": "export const k3 = 'rev2';\n",
        },
      });
      const upgradeFail = runRecoverCommand(
        { appPath: app3.appPath, bundlePath: bundleV2.bundleDir, skipK3Code: true },
        makeCleanDeps(fakeHome, {
          patchAsarClientFiles: ({ asarPath }) => {
            NodeFS.writeFileSync(asarPath, Buffer.from("CORRUPT-UPGRADE"));
            throw new Error("Simulated upgrade failure");
          },
        }),
      );
      NodeAssert.equal(upgradeFail.ok, false);
      NodeAssert.equal(upgradeFail.status, "rolled_back");
      NodeAssert.equal(upgradeFail.rollbackVerified, true);
      NodeAssert.equal(sha256FileSync(app3.asarPath), patchedV1Sha);
      NodeAssert.equal(sha256FileSync(firstApply.backup.backupPath), app3.origAsarSha256);
    },
  );

  NodeTest.it("10. code signature impact disclosure in structured output and CLI stdout", () => {
    const tmp = makeTempDir("k3-recover-sig-");
    const fakeHome = NodePath.join(tmp, "home");
    NodeFS.mkdirSync(fakeHome, { recursive: true });
    const app = createSyntheticT3App(tmp);
    const bundle = createSyntheticBundle(tmp);
    const deps = makeCleanDeps(fakeHome);

    const res = runRecoverCommand(
      { appPath: app.appPath, bundlePath: bundle.bundleDir, dryRun: true, skipK3Code: true },
      deps,
    );
    NodeAssert.equal(res.ok, true);
    NodeAssert.equal(res.signatureImpact.willInvalidateSignature, true);
    NodeAssert.equal(res.signatureImpact.reSignedByTool, false);
    NodeAssert.equal(res.signatureImpact.before.valid, true);
    NodeAssert.ok(res.signatureImpact.impacts.some((s) => /codesign/i.test(s)));
    NodeAssert.ok(res.signatureImpact.impacts.some((s) => /auto-updater/i.test(s)));
    NodeAssert.match(res.signatureImpact.restorationNote, /--restore/);
    NodeAssert.match(res.signatureImpact.dbCompatibilityNote, /v0\.1\.18/);

    const human = formatHumanSummary(res);
    NodeAssert.match(human, /\[CODE SIGNATURE IMPACT\]/);
    NodeAssert.match(human, /invalidates the macOS/i);
    NodeAssert.match(human, /--restore/);

    // Verify CLI wrapper `./scripts/k3/k3 recover --dry-run` stdout explicitly prints [CODE SIGNATURE IMPACT]
    const cliRes = NodeChildProcess.spawnSync(
      K3_WRAPPER_PATH,
      [
        "recover",
        "--app",
        app.appPath,
        "--bundle",
        bundle.bundleDir,
        "--dry-run",
        "--skip-k3-code",
      ],
      { encoding: "utf8" },
    );
    NodeAssert.equal(cliRes.status, 0, `CLI failed: ${cliRes.stderr}`);
    NodeAssert.match(cliRes.stdout, /\[CODE SIGNATURE IMPACT\]/);
    NodeAssert.match(cliRes.stdout, /invalidates the macOS/i);
    NodeAssert.match(cliRes.stdout, /--restore/);

    // Also test --json CLI output
    const jsonCliRes = NodeChildProcess.spawnSync(
      "node",
      [
        RECOVER_SCRIPT_PATH,
        "--app",
        app.appPath,
        "--bundle",
        bundle.bundleDir,
        "--dry-run",
        "--skip-k3-code",
        "--json",
      ],
      { encoding: "utf8" },
    );
    NodeAssert.equal(jsonCliRes.status, 0, `JSON CLI failed: ${jsonCliRes.stderr}`);
    const parsedJson = JSON.parse(jsonCliRes.stdout);
    NodeAssert.equal(parsedJson.ok, true);
    NodeAssert.equal(parsedJson.status, "dry_run_ok");
    NodeAssert.equal(parsedJson.signatureImpact.willInvalidateSignature, true);
  });

  NodeTest.it(
    "11. K3 Code integration: running, healthy, missing+trusted checkout, untrusted checkout, running+reinstall",
    () => {
      const tmp = makeTempDir("k3-recover-k3code-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(NodePath.join(fakeHome, ".config", "k3-code"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(fakeHome, ".config", "k3-code", "config.json"),
        JSON.stringify({ theme: "rose-dark" }),
        "utf8",
      );
      NodeFS.mkdirSync(NodePath.join(fakeHome, "Library", "LaunchAgents"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(fakeHome, "Library", "LaunchAgents", "dev.keta.k3-code.plist"),
        "<plist></plist>\n",
        "utf8",
      );

      const bundle = createSyntheticBundle(tmp);
      const trustedCheckout = createSyntheticK3Checkout(tmp, { name: "trusted-k3-code" });

      // 11a. Existing running K3 Code -> skipped_running, ./install.sh NOT called!
      const appA = createSyntheticT3App(NodePath.join(tmp, "app-a"));
      const k3AppA = createSyntheticK3App(NodePath.join(tmp, "k3-a"));
      let installCalledA = 0;
      const resA = runRecoverCommand(
        {
          appPath: appA.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: k3AppA.k3AppPath,
          k3CodeCheckout: trustedCheckout.checkoutDir,
        },
        makeCleanDeps(fakeHome, {
          listProcesses: () => [
            { pid: 55100, command: `${k3AppA.k3AppPath}/Contents/MacOS/K3Code` },
          ],
          runK3Install: () => {
            installCalledA += 1;
            return { ok: true, status: 0, stdout: "", stderr: "" };
          },
        }),
      );
      NodeAssert.equal(resA.ok, true, resA.error);
      NodeAssert.equal(resA.k3Code.action, "skipped_running");
      NodeAssert.equal(resA.k3Code.running, true);
      NodeAssert.equal(resA.k3Code.resident, true);
      NodeAssert.equal(resA.k3Code.theme, "rose-dark");
      NodeAssert.equal(resA.k3Code.launchAgents.length, 1);
      NodeAssert.equal(installCalledA, 0);

      // 11b. Existing healthy non-running K3 Code -> already_installed, ./install.sh NOT called!
      const appB = createSyntheticT3App(NodePath.join(tmp, "app-b"));
      const k3AppB = createSyntheticK3App(NodePath.join(tmp, "k3-b"));
      let installCalledB = 0;
      const resB = runRecoverCommand(
        {
          appPath: appB.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: k3AppB.k3AppPath,
          k3CodeCheckout: trustedCheckout.checkoutDir,
        },
        makeCleanDeps(fakeHome, {
          runK3Install: () => {
            installCalledB += 1;
            return { ok: true, status: 0, stdout: "", stderr: "" };
          },
        }),
      );
      NodeAssert.equal(resB.ok, true, resB.error);
      NodeAssert.equal(resB.k3Code.action, "already_installed");
      NodeAssert.equal(installCalledB, 0);

      // 11c. Missing K3 Code + trusted checkout -> dry-run reports would_install (not called), apply runs real ./install.sh!
      const appC = createSyntheticT3App(NodePath.join(tmp, "app-c"));
      const missingK3Path = NodePath.join(tmp, "missing-k3", "K3 Code.app");
      const dryC = runRecoverCommand(
        {
          appPath: appC.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: missingK3Path,
          k3CodeCheckout: trustedCheckout.checkoutDir,
          dryRun: true,
        },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(dryC.ok, true, dryC.error);
      NodeAssert.equal(dryC.k3Code.action, "would_install");
      NodeAssert.equal(NodeFS.existsSync(trustedCheckout.markerPath), false);

      const applyC = runRecoverCommand(
        {
          appPath: appC.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: missingK3Path,
          k3CodeCheckout: trustedCheckout.checkoutDir,
        },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(applyC.ok, true, applyC.error);
      NodeAssert.equal(applyC.k3Code.action, "installed");
      NodeAssert.equal(NodeFS.existsSync(trustedCheckout.markerPath), true);
      NodeAssert.equal(
        NodeFS.readFileSync(trustedCheckout.markerPath, "utf8").trim(),
        "installed-ok",
      );

      // 11d. Untrusted checkout (wrong git remote OR missing ./install.sh) -> fails preflight BEFORE touching app.asar!
      const appD1 = createSyntheticT3App(NodePath.join(tmp, "app-d1"));
      const evilCheckout = createSyntheticK3Checkout(tmp, {
        name: "evil-remote-k3",
        remoteUrl: "https://github.com/untrusted-user/k3-code.git",
      });
      const resD1 = runRecoverCommand(
        {
          appPath: appD1.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: missingK3Path,
          k3CodeCheckout: evilCheckout.checkoutDir,
        },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(resD1.ok, false);
      NodeAssert.equal(resD1.failedGate, "k3_code_checkout");
      NodeAssert.match(resD1.error, /Untrusted K3 Code checkout remote/i);
      NodeAssert.equal(sha256FileSync(appD1.asarPath), appD1.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(appD1.backupDir), false);

      const appD2 = createSyntheticT3App(NodePath.join(tmp, "app-d2"));
      const noScriptCheckout = createSyntheticK3Checkout(tmp, {
        name: "no-script-k3",
        includeInstallSh: false,
      });
      const resD2 = runRecoverCommand(
        {
          appPath: appD2.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: missingK3Path,
          k3CodeCheckout: noScriptCheckout.checkoutDir,
        },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(resD2.ok, false);
      NodeAssert.equal(resD2.failedGate, "k3_code_checkout");
      NodeAssert.match(resD2.error, /missing \.\/install\.sh/i);
      NodeAssert.equal(sha256FileSync(appD2.asarPath), appD2.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(appD2.backupDir), false);

      // 11e. Running K3 Code + --k3-code-reinstall -> refuses to disrupt running K3 Code BEFORE touching app.asar!
      const appE = createSyntheticT3App(NodePath.join(tmp, "app-e"));
      const k3AppE = createSyntheticK3App(NodePath.join(tmp, "k3-e"));
      let installCalledE = 0;
      const resE = runRecoverCommand(
        {
          appPath: appE.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: k3AppE.k3AppPath,
          k3CodeCheckout: trustedCheckout.checkoutDir,
          k3CodeReinstall: true,
        },
        makeCleanDeps(fakeHome, {
          listProcesses: () => [
            { pid: 77444, command: `${k3AppE.k3AppPath}/Contents/MacOS/K3Code` },
          ],
          runK3Install: () => {
            installCalledE += 1;
            return { ok: true, status: 0, stdout: "", stderr: "" };
          },
        }),
      );
      NodeAssert.equal(resE.ok, false);
      NodeAssert.equal(resE.failedGate, "k3_code_running");
      NodeAssert.equal(resE.k3Code.action, "refused_running");
      NodeAssert.equal(installCalledE, 0);
      NodeAssert.equal(sha256FileSync(appE.asarPath), appE.origAsarSha256);
      NodeAssert.equal(NodeFS.existsSync(appE.backupDir), false);

      // 11f. Missing K3 Code + NO checkout -> reports needs_k3_checkout while T3 Web recovery succeeds
      const appF = createSyntheticT3App(NodePath.join(tmp, "app-f"));
      const resF = runRecoverCommand(
        {
          appPath: appF.appPath,
          bundlePath: bundle.bundleDir,
          k3AppPath: missingK3Path,
        },
        makeCleanDeps(fakeHome),
      );
      NodeAssert.equal(resF.ok, true, resF.error);
      NodeAssert.equal(resF.status, "applied");
      NodeAssert.equal(resF.k3Code.action, "needs_k3_checkout");
    },
  );

  NodeTest.it(
    "12. --dist auto-verifies sibling bundle and rejects raw unbundled dist unless --allow-unbundled-dist",
    () => {
      const tmp = makeTempDir("k3-recover-dist-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const deps = makeCleanDeps(fakeHome);

      // Raw dist without sibling sync-report.json / MANIFEST.sha256
      const rawDist = NodePath.join(tmp, "raw-dist");
      NodeFS.mkdirSync(rawDist, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(rawDist, "index.html"), "<html>RAW</html>\n", "utf8");

      const rDenied = runRecoverCommand(
        { appPath: app.appPath, distPath: rawDist, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(rDenied.ok, false);
      NodeAssert.equal(rDenied.failedGate, "bundle_integrity");
      NodeAssert.match(rDenied.error, /--allow-unbundled-dist/);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);

      const rAllowed = runRecoverCommand(
        {
          appPath: app.appPath,
          distPath: rawDist,
          allowUnbundledDist: true,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(rAllowed.ok, true, rAllowed.error);
      NodeAssert.equal(rAllowed.status, "applied");
      NodeAssert.equal(rAllowed.bundle.unbundledDist, true);
      NodeAssert.equal(
        readAsarFile(app.asarPath, "apps/server/dist/client/index.html").toString("utf8"),
        "<html>RAW</html>\n",
      );
    },
  );

  NodeTest.it(
    "13. --preflight-only performs read-only inspection (with or without --bundle) and handles 0o444 app.asar",
    () => {
      const tmp = makeTempDir("k3-recover-preflight-only-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 13a. --preflight-only without --bundle inspects installed app + target + signature + K3 Code
      const resNoBundle = runRecoverCommand(
        {
          appPath: app.appPath,
          preflightOnly: true,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(resNoBundle.ok, true, resNoBundle.error);
      NodeAssert.equal(resNoBundle.status, "preflight_ok");
      NodeAssert.equal(resNoBundle.changed, false);
      NodeAssert.equal(resNoBundle.preflight.target.key, "v0.1.18");
      NodeAssert.equal(resNoBundle.bundle, null);
      NodeAssert.equal(NodeFS.existsSync(app.backupDir), false);

      // 13b. 0o444 app.asar inside writable Resources/ can be atomically patched & restored cleanly
      NodeFS.chmodSync(app.asarPath, 0o444);
      const applyRo = runRecoverCommand(
        {
          appPath: app.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(applyRo.ok, true, applyRo.error);
      NodeAssert.equal(applyRo.status, "applied");

      const restoreRo = runRecoverCommand(
        {
          appPath: app.appPath,
          restore: true,
        },
        deps,
      );
      NodeAssert.equal(restoreRo.ok, true, restoreRo.error);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
    },
  );

  NodeTest.it(
    "14. [P0] strict remote anchor rejects spoofed k3-code remote URLs and accepts canonical GitHub URLs",
    () => {
      const tmp = makeTempDir("k3-recover-remote-anchor-");
      const checkout = createSyntheticK3Checkout(tmp, { name: "remote-check-k3" });

      const evilRemotes = [
        "https://evil-github.com/Keita-0025/k3-code.git",
        "https://attacker.com/github.com/Keita-0025/k3-code.git",
        "http://github.com/Keita-0025/k3-code",
        "file:///tmp/github.com/Keita-0025/k3-code",
      ];
      for (const remoteUrl of evilRemotes) {
        const res = validateK3CodeCheckout(checkout.checkoutDir, {
          deps: {
            getGitRemoteOrigin: () => ({ ok: true, remoteUrl, error: null }),
          },
        });
        NodeAssert.equal(res.ok, false, `Expected spoofed remote "${remoteUrl}" to be rejected`);
        NodeAssert.match(res.reason, /Untrusted K3 Code checkout remote/i);
      }

      const validRemotes = [
        "https://github.com/Keita-0025/k3-code.git",
        "https://github.com/Keita-0025/k3-code",
        "ssh://git@github.com/Keita-0025/k3-code.git",
        "git@github.com:Keita-0025/k3-code.git",
        "git@github.com:Keita-0025/k3-code",
      ];
      for (const remoteUrl of validRemotes) {
        const res = validateK3CodeCheckout(checkout.checkoutDir, {
          deps: {
            getGitRemoteOrigin: () => ({ ok: true, remoteUrl, error: null }),
          },
        });
        NodeAssert.equal(
          res.ok,
          true,
          `Expected trusted remote "${remoteUrl}" to be accepted: ${res.reason}`,
        );
        NodeAssert.equal(res.verifiedRemote, true);
      }
    },
  );

  NodeTest.it(
    "15. [P0] --restore refuses cross-version latest.json fallback on valid v0.1.18 app.asar",
    () => {
      const tmp = makeTempDir("k3-recover-cross-version-restore-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const deps = makeCleanDeps(fakeHome);

      // Create a valid v0.1.18 app and a separate v0.1.16 app whose backup is placed in v0.1.18's .k3-backups/latest.json
      const app18 = createSyntheticT3App(NodePath.join(tmp, "app18"), {
        version: V0118_VERSION,
        commit: V0118_COMMIT,
      });
      const app16 = createSyntheticT3App(NodePath.join(tmp, "app16"), {
        version: V0116_VERSION,
        commit: V0116_COMMIT,
      });

      const v16BackupFile = getBackupFilename(V0116_VERSION, V0116_COMMIT);
      NodeFS.mkdirSync(app18.backupDir, { recursive: true });
      NodeFS.copyFileSync(app16.asarPath, NodePath.join(app18.backupDir, v16BackupFile));
      NodeFS.writeFileSync(
        NodePath.join(app18.backupDir, "latest.json"),
        JSON.stringify(
          {
            version: V0116_VERSION,
            t3codeCommitHash: V0116_COMMIT,
            backupFile: v16BackupFile,
            asarPath: app18.asarPath,
            backedUpAt: "2026-12-20T00:00:00.000Z",
          },
          null,
          2,
        ),
        "utf8",
      );

      const res = runRecoverCommand(
        {
          appPath: app18.appPath,
          restore: true,
        },
        deps,
      );
      NodeAssert.equal(res.ok, false);
      NodeAssert.equal(res.changed, false);
      NodeAssert.equal(res.asarChanged, false);
      NodeAssert.match(res.error, /refusing to fall back to latest\.json/i);
      // v0.1.18 app.asar MUST remain untouched!
      NodeAssert.equal(sha256FileSync(app18.asarPath), app18.origAsarSha256);

      // Corrupted/unreadable app.asar still allows latest.json fallback
      NodeFS.writeFileSync(app18.asarPath, Buffer.from("CORRUPTED-ASAR-BYTES"));
      const resCorrupt = runRecoverCommand(
        {
          appPath: app18.appPath,
          restore: true,
        },
        deps,
      );
      NodeAssert.equal(resCorrupt.ok, true, resCorrupt.error);
      NodeAssert.equal(resCorrupt.status, "restored");
      NodeAssert.equal(resCorrupt.backup.selectionMethod, "latest-json");
      NodeAssert.equal(sha256FileSync(app18.asarPath), app16.origAsarSha256);
    },
  );

  NodeTest.it(
    "16. [P0/P1] --restore --preflight-only makes zero writes, W_OK check blocks unwritable dir, and state-write failure preserves asarChanged=true",
    () => {
      const tmp = makeTempDir("k3-recover-restore-preflight-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);
      const deps = makeCleanDeps(fakeHome);

      // Apply patch first so app.asar differs from original backup
      const applyRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(applyRes.ok, true, applyRes.error);
      const patchedSha = sha256FileSync(app.asarPath);
      const statePath = NodePath.join(app.backupDir, RECOVER_STATE_FILENAME);
      const stateBefore = NodeFS.readFileSync(statePath, "utf8");

      // 16a. --restore --preflight-only MUST NOT modify app.asar or k3-recover-state.json
      const preflightRes = runRecoverCommand(
        {
          appPath: app.appPath,
          restore: true,
          preflightOnly: true,
        },
        deps,
      );
      NodeAssert.equal(preflightRes.ok, true, preflightRes.error);
      NodeAssert.equal(preflightRes.status, "preflight_ok");
      NodeAssert.equal(preflightRes.changed, false);
      NodeAssert.equal(preflightRes.asarChanged, false);
      NodeAssert.equal(sha256FileSync(app.asarPath), patchedSha);
      NodeAssert.equal(NodeFS.readFileSync(statePath, "utf8"), stateBefore);

      // 16b. Restore with unwritable Resources/ fails W_OK preflight (unless --preflight-only)
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        NodeFS.chmodSync(app.resourcesDir, 0o555);
        try {
          const roRestore = runRecoverCommand({ appPath: app.appPath, restore: true }, deps);
          NodeAssert.equal(roRestore.ok, false);
          NodeAssert.equal(roRestore.failedGate, "app_asar_validation");
          NodeAssert.equal(roRestore.changed, false);
          NodeAssert.match(roRestore.error, /not writable/i);

          // --restore --preflight-only succeeds read-only even on 0o555 Resources/
          const roPreflight = runRecoverCommand(
            { appPath: app.appPath, restore: true, preflightOnly: true },
            deps,
          );
          NodeAssert.equal(roPreflight.ok, true, roPreflight.error);
          NodeAssert.equal(roPreflight.status, "preflight_ok");
          NodeAssert.equal(roPreflight.writable, false);
        } finally {
          NodeFS.chmodSync(app.resourcesDir, 0o755);
        }

        // 16c. When state file write fails (read-only .k3-backups) after restore succeeds, changed & asarChanged stay true with warning
        NodeFS.chmodSync(app.backupDir, 0o555);
        try {
          const stateFailRestore = runRecoverCommand({ appPath: app.appPath, restore: true }, deps);
          NodeAssert.equal(stateFailRestore.ok, true, stateFailRestore.error);
          NodeAssert.equal(stateFailRestore.status, "restored");
          NodeAssert.equal(stateFailRestore.changed, true);
          NodeAssert.equal(stateFailRestore.asarChanged, true);
          NodeAssert.equal(stateFailRestore.statePath, null);
          NodeAssert.match(stateFailRestore.stateWriteWarning, /failed to write state file/i);
          NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
        } finally {
          NodeFS.chmodSync(app.backupDir, 0o755);
        }
      }
    },
  );

  NodeTest.it(
    "17. [P1] corrupted original backup fails closed in dry-run & apply without modifying latest.json, and already-patched app without backup fails closed",
    () => {
      const tmp = makeTempDir("k3-recover-backup-integrity-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const bundle = createSyntheticBundle(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 17a. Corrupted existing original backup
      const appCorrupt = createSyntheticT3App(NodePath.join(tmp, "corrupt-backup"));
      const backupFile = getBackupFilename(V0118_VERSION, V0118_COMMIT);
      const backupPath = NodePath.join(appCorrupt.backupDir, backupFile);
      const latestJsonPath = NodePath.join(appCorrupt.backupDir, "latest.json");
      NodeFS.mkdirSync(appCorrupt.backupDir, { recursive: true });
      NodeFS.writeFileSync(backupPath, Buffer.from("CORRUPTED-BACKUP-DATA"));
      const originalLatestContent = JSON.stringify({ sentinel: "must-not-change" });
      NodeFS.writeFileSync(latestJsonPath, originalLatestContent, "utf8");

      const dryCorrupt = runRecoverCommand(
        {
          appPath: appCorrupt.appPath,
          bundlePath: bundle.bundleDir,
          dryRun: true,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(dryCorrupt.ok, false);
      NodeAssert.equal(dryCorrupt.failedGate, "backup_integrity");
      NodeAssert.equal(dryCorrupt.changed, false);
      NodeAssert.equal(NodeFS.readFileSync(latestJsonPath, "utf8"), originalLatestContent);

      const applyCorrupt = runRecoverCommand(
        {
          appPath: appCorrupt.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(applyCorrupt.ok, false);
      NodeAssert.equal(applyCorrupt.failedGate, "backup_integrity");
      NodeAssert.equal(applyCorrupt.changed, false);
      NodeAssert.equal(sha256FileSync(appCorrupt.asarPath), appCorrupt.origAsarSha256);
      NodeAssert.equal(NodeFS.readFileSync(latestJsonPath, "utf8"), originalLatestContent);

      // 17b. Already-patched app.asar with missing original backup fails closed (never saves patched app.asar as .orig)
      const appPatched = createSyntheticT3App(NodePath.join(tmp, "patched-no-backup"));
      const firstApply = runRecoverCommand(
        {
          appPath: appPatched.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(firstApply.ok, true, firstApply.error);
      const patchedBackupPath = firstApply.backup.backupPath;
      NodeFS.rmSync(patchedBackupPath, { force: true });
      NodeAssert.equal(NodeFS.existsSync(patchedBackupPath), false);

      const missingBackupRes = runRecoverCommand(
        {
          appPath: appPatched.appPath,
          bundlePath: bundle.bundleDir,
          skipK3Code: true,
        },
        deps,
      );
      NodeAssert.equal(missingBackupRes.ok, false);
      NodeAssert.equal(missingBackupRes.failedGate, "backup_integrity");
      NodeAssert.equal(missingBackupRes.changed, false);
      NodeAssert.equal(
        NodeFS.existsSync(patchedBackupPath),
        false,
        "Must NOT save already-patched app.asar into the original backup slot",
      );
    },
  );

  NodeTest.it(
    "18. [P1] parseInfoPlistStrings ignores nested dict duplicate keys and avoids double-unescaping &amp;lt;",
    () => {
      const trickyPlist = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        "<dict>",
        "  <key>CFBundleIdentifier</key>",
        "  <string>com.t3tools.t3code.beta</string>",
        "  <key>CFBundleShortVersionString</key>",
        "  <string>0.1.18</string>",
        "  <key>CFBundleURLTypes</key>",
        "  <array>",
        "    <dict>",
        "      <key>CFBundleShortVersionString</key>",
        "      <string>9.9.9-nested-decoy</string>",
        "      <key>CFBundleURLName</key>",
        "      <string>nested-url</string>",
        "    </dict>",
        "  </array>",
        "  <key>NestedDirectDict</key>",
        "  <dict>",
        "    <key>CFBundleShortVersionString</key>",
        "    <string>8.8.8-nested-direct</string>",
        "  </dict>",
        "  <key>EmptyDict</key>",
        "  <dict/>",
        "  <key>FlagBool</key>",
        "  <true/>",
        "  <key>CFBundleName</key>",
        "  <string>T3 &amp;lt;Code&amp;gt; &amp; &quot;Beta&quot;</string>",
        "  <key>CFBundleExecutable</key>",
        "  <string>T3 Code (Beta)</string>",
        "</dict>",
        "</plist>",
      ].join("\n");

      const parsed = parseInfoPlistStrings(trickyPlist);
      NodeAssert.equal(parsed.CFBundleIdentifier, "com.t3tools.t3code.beta");
      NodeAssert.equal(parsed.CFBundleShortVersionString, "0.1.18");
      NodeAssert.equal(parsed.CFBundleExecutable, "T3 Code (Beta)");
      NodeAssert.equal(parsed.CFBundleName, 'T3 &lt;Code&gt; & "Beta"');
      NodeAssert.equal(parsed.keys.CFBundleURLName, undefined);
    },
  );

  NodeTest.it(
    "19. [P1] ancestor shell PID exclusion prevents sh -c wrapper from self-triggering running_process, and TOCTOU re-check catches late process start",
    () => {
      const tmp = makeTempDir("k3-recover-ancestor-pid-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);

      // 19a. Invoke recover.mjs via `sh -c "... --asar <path> ..."` so the ancestor shell command line contains app.asar
      const shellCmd = `node "${RECOVER_SCRIPT_PATH}" --asar "${app.asarPath}" --bundle "${bundle.bundleDir}" --dry-run --skip-k3-code --json`;
      const cliRes = NodeChildProcess.spawnSync("sh", ["-c", shellCmd], {
        encoding: "utf8",
      });
      NodeAssert.equal(
        cliRes.status,
        0,
        `Expected sh -c invocation to succeed without self-triggering running_process. stderr=${cliRes.stderr} stdout=${cliRes.stdout}`,
      );
      const parsed = JSON.parse(cliRes.stdout);
      NodeAssert.equal(parsed.ok, true);
      NodeAssert.equal(parsed.status, "dry_run_ok");

      // 19b. TOCTOU re-check immediately before patchFn catches an app that launches after Gate 3
      let listCallCount = 0;
      let patchCalled = 0;
      const toctouDeps = makeCleanDeps(fakeHome, {
        listProcesses: () => {
          listCallCount += 1;
          if (listCallCount === 1) return [];
          return [{ pid: 88222, command: `${app.appPath}/Contents/MacOS/T3 Code (Beta)` }];
        },
        patchAsarClientFiles: () => {
          patchCalled += 1;
          return {};
        },
      });
      const toctouRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        toctouDeps,
      );
      NodeAssert.equal(toctouRes.ok, false);
      NodeAssert.equal(toctouRes.failedGate, "running_process");
      NodeAssert.equal(
        patchCalled,
        0,
        "patchFn must NOT run if TOCTOU re-check detects running app",
      );
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
    },
  );

  NodeTest.it(
    "20. [P1] proof.json syncReportSha256 and combinedPatchSha256 tamper mismatches are rejected",
    () => {
      const tmp = makeTempDir("k3-recover-proof-digests-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const deps = makeCleanDeps(fakeHome);

      // 20a. Valid syncReportSha256 + combinedPatchSha256 passes
      const validBundle = createSyntheticBundle(tmp, { name: "valid-proof-digests" });
      const combinedPatchPath = NodePath.join(validBundle.bundleDir, "combined.patch");
      NodeFS.writeFileSync(combinedPatchPath, "diff --git a/x b/x\n", "utf8");
      const validProof = JSON.parse(NodeFS.readFileSync(validBundle.proofPath, "utf8"));
      validProof.syncReportSha256 = sha256FileSync(validBundle.syncReportPath);
      validProof.combinedPatchSha256 = sha256FileSync(combinedPatchPath);
      NodeFS.writeFileSync(validBundle.proofPath, JSON.stringify(validProof, null, 2), "utf8");

      const okRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: validBundle.bundleDir, dryRun: true, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(okRes.ok, true, okRes.error);
      NodeAssert.equal(okRes.bundle.proof.syncReportSha256, validProof.syncReportSha256);
      NodeAssert.equal(okRes.bundle.proof.combinedPatchSha256, validProof.combinedPatchSha256);

      // 20b. Tampered syncReportSha256 fails closed
      const badSyncBundle = createSyntheticBundle(tmp, { name: "bad-sync-digest" });
      const badSyncProof = JSON.parse(NodeFS.readFileSync(badSyncBundle.proofPath, "utf8"));
      badSyncProof.syncReportSha256 = "f".repeat(64);
      NodeFS.writeFileSync(badSyncBundle.proofPath, JSON.stringify(badSyncProof, null, 2), "utf8");

      const badSyncRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: badSyncBundle.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(badSyncRes.ok, false);
      NodeAssert.equal(badSyncRes.failedGate, "bundle_integrity");
      NodeAssert.match(badSyncRes.error, /proof\.json syncReportSha256 mismatch/i);

      // 20c. Tampered combinedPatchSha256 fails closed
      const badPatchBundle = createSyntheticBundle(tmp, { name: "bad-patch-digest" });
      NodeFS.writeFileSync(
        NodePath.join(badPatchBundle.bundleDir, "combined.patch"),
        "diff --git a/y b/y\n",
        "utf8",
      );
      const badPatchProof = JSON.parse(NodeFS.readFileSync(badPatchBundle.proofPath, "utf8"));
      badPatchProof.combinedPatchSha256 = "e".repeat(64);
      NodeFS.writeFileSync(
        badPatchBundle.proofPath,
        JSON.stringify(badPatchProof, null, 2),
        "utf8",
      );

      const badPatchRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: badPatchBundle.bundleDir, skipK3Code: true },
        deps,
      );
      NodeAssert.equal(badPatchRes.ok, false);
      NodeAssert.equal(badPatchRes.failedGate, "bundle_integrity");
      NodeAssert.match(badPatchRes.error, /proof\.json combinedPatchSha256 mismatch/i);
    },
  );

  NodeTest.it(
    "21. [P1] structured error handling for throwing probes, first-time 2x disk margin, and rollback_failed changed flags",
    () => {
      const tmp = makeTempDir("k3-recover-structured-errors-");
      const fakeHome = NodePath.join(tmp, "home");
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      const app = createSyntheticT3App(tmp);
      const bundle = createSyntheticBundle(tmp);

      // 21a. Throwing listProcesses returns structured failedGate="running_process" instead of uncaught exception
      const psThrowRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        makeCleanDeps(fakeHome, {
          listProcesses: () => {
            throw new Error("Simulated ps failure");
          },
        }),
      );
      NodeAssert.equal(psThrowRes.ok, false);
      NodeAssert.equal(psThrowRes.failedGate, "running_process");
      NodeAssert.match(psThrowRes.error, /Simulated ps failure/);

      // 21b. Throwing statfsSync returns structured failedGate="disk_space" instead of uncaught exception
      const statfsThrowRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        makeCleanDeps(fakeHome, {
          statfsSync: () => {
            throw new Error("Simulated statfs EIO");
          },
        }),
      );
      NodeAssert.equal(statfsThrowRes.ok, false);
      NodeAssert.equal(statfsThrowRes.failedGate, "disk_space");
      NodeAssert.match(statfsThrowRes.error, /Simulated statfs EIO/);

      // 21c. First-time apply requires 2 * origAsarSize + estimatedPatchedAsarSize + minFreeMarginBytes
      const origSize = NodeFS.statSync(app.asarPath).size;
      const dryDiskRes = runRecoverCommand(
        { appPath: app.appPath, bundlePath: bundle.bundleDir, dryRun: true, skipK3Code: true },
        makeCleanDeps(fakeHome, { minFreeMarginBytes: 1000 }),
      );
      NodeAssert.equal(dryDiskRes.ok, true, dryDiskRes.error);
      const expectedRequiredFirstTime =
        2 * origSize + (origSize + dryDiskRes.bundle.distTotalBytes) + 1000;
      NodeAssert.equal(dryDiskRes.preflight.diskSpace.requiredBytes, expectedRequiredFirstTime);

      // 21d. rollback_failed reports changed=true, asarChanged=true
      const appRbFail = createSyntheticT3App(NodePath.join(tmp, "rb-fail"));
      const rbFailRes = runRecoverCommand(
        { appPath: appRbFail.appPath, bundlePath: bundle.bundleDir, skipK3Code: true },
        makeCleanDeps(fakeHome, {
          patchAsarClientFiles: ({ asarPath }) => {
            // Delete the pre-apply snapshot so rollback cannot restore it, then corrupt app.asar and throw
            for (const name of NodeFS.readdirSync(appRbFail.backupDir)) {
              if (name.includes("k3-preapply")) {
                NodeFS.rmSync(NodePath.join(appRbFail.backupDir, name), { force: true });
              }
            }
            NodeFS.writeFileSync(asarPath, Buffer.from("CORRUPTED-NO-SNAPSHOT"));
            throw new Error("Simulated patch failure without snapshot");
          },
        }),
      );
      NodeAssert.equal(rbFailRes.ok, false);
      NodeAssert.equal(rbFailRes.status, "rollback_failed");
      NodeAssert.equal(rbFailRes.rollbackVerified, false);
      NodeAssert.equal(rbFailRes.changed, true);
      NodeAssert.equal(rbFailRes.asarChanged, true);
    },
  );
});
