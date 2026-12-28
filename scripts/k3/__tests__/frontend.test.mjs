import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { buildAsarArchive, computeFileIntegrity, sha256FileSync } from "../apply-web-patch.mjs";
import {
  STATE_FILENAME,
  STATE_KIND,
  formatHumanSummary,
  parseCliArgs,
  resolveSettingsPath,
  runFrontendCommand,
} from "../frontend.mjs";
import { K3_SYNC_ARTIFACT_KIND } from "../recover.mjs";

const TEST_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const K3_WRAPPER_PATH = NodePath.resolve(TEST_DIR, "..", "k3");

const V0118_VERSION = "0.1.18";
const V0118_COMMIT = "54edf6af83e72fefa86c2977afdd762b9075101c";
const TOOL_COMMIT_SHORT = "82ea466073";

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

function withTempDir(fn) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-frontend-test-"));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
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
    "  <key>CFBundleIdentifier</key>",
    `  <string>${bundleIdentifier}</string>`,
    "  <key>CFBundleShortVersionString</key>",
    `  <string>${shortVersion}</string>`,
    "  <key>CFBundleVersion</key>",
    `  <string>${bundleVersion}</string>`,
    "  <key>CFBundleExecutable</key>",
    `  <string>${executable}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function createSyntheticT3App(
  rootDir,
  {
    name = "T3 Code (Beta).app",
    version = V0118_VERSION,
    commit = V0118_COMMIT,
    plistVersion = version,
    includePlist = true,
  } = {},
) {
  const appPath = NodePath.join(rootDir, name);
  const contentsDir = NodePath.join(appPath, "Contents");
  const resourcesDir = NodePath.join(contentsDir, "Resources");
  const asarPath = NodePath.join(resourcesDir, "app.asar");
  NodeFS.mkdirSync(resourcesDir, { recursive: true });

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
  const oldIndexHtml = Buffer.from(
    "<!doctype html><html><body>OFFICIAL CLIENT</body></html>\n",
    "utf8",
  );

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
  addPacked("apps/server/dist/client/index.html", oldIndexHtml);

  buildAsarArchive({ header, sources, outPath: asarPath, mode: 0o644 });

  return {
    appPath,
    asarPath,
    origAsarSha256: sha256FileSync(asarPath),
  };
}

function createSyntheticBundle(
  rootDir,
  {
    name = "k3-bundle-v0.1.18",
    target = "v0.1.18",
    version = V0118_VERSION,
    commit = V0118_COMMIT,
    toolCommit = TOOL_COMMIT_SHORT,
    syncMode = "compat-patches",
    distFiles = {
      "index.html": "<!doctype html><html><body>K3 CUSTOM FRONTEND v0.1.18</body></html>\n",
      "assets/main.js": "export const k3 = 'all-14-features';\n",
      "assets/style.css": ".k3 { display: block; }\n",
    },
    featureIds = ALL_14_FEATURE_IDS,
    strict = true,
    overallStatus = "passed",
    heldFeatures = [],
    unverifiableFeatures = [],
    disabledFeatures = [],
    combinedVerification = { status: "passed", checks: ["unit", "typecheck", "build"] },
    artifactKind = K3_SYNC_ARTIFACT_KIND,
    schemaVersion = 1,
    includeProof = true,
    includeCombinedPatch = true,
    combinedPatchContent = "diff --git a/apps/web/src/a.ts b/apps/web/src/a.ts\n",
    proofOverrides = {},
    reportOverrides = {},
  } = {},
) {
  const bundleDir = NodePath.join(rootDir, name);
  const distDir = NodePath.join(bundleDir, "dist");
  NodeFS.mkdirSync(distDir, { recursive: true });

  const manifestEntries = [];
  const sortedPaths = Object.keys(distFiles).sort();
  for (const relPosix of sortedPaths) {
    const absPath = NodePath.join(distDir, ...relPosix.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
    const data = Buffer.isBuffer(distFiles[relPosix])
      ? distFiles[relPosix]
      : Buffer.from(distFiles[relPosix], "utf8");
    NodeFS.writeFileSync(absPath, data);
    manifestEntries.push({ relPath: `dist/${relPosix}`, sha256: sha256Buf(data) });
  }

  const syncReport = {
    artifactKind,
    schemaVersion,
    generatedAt: "2026-12-28T00:00:00.000Z",
    overallStatus,
    strict,
    syncMode,
    target,
    upstreamBase: {
      ref: `v${version}`,
      commit,
    },
    includedFeatures: featureIds.map((id) => ({
      id,
      name: id,
      applyMethod: "compat-patch",
    })),
    heldFeatures,
    unverifiableFeatures,
    ...(disabledFeatures !== undefined ? { disabledFeatures } : {}),
    combinedVerification,
    ...reportOverrides,
  };
  const syncReportPath = NodePath.join(bundleDir, "sync-report.json");
  const syncReportBuf = Buffer.from(`${JSON.stringify(syncReport, null, 2)}\n`, "utf8");
  NodeFS.writeFileSync(syncReportPath, syncReportBuf);
  const syncReportSha256 = sha256Buf(syncReportBuf);
  manifestEntries.push({ relPath: "sync-report.json", sha256: syncReportSha256 });

  let combinedPatchPath = null;
  let combinedPatchSha256 = null;
  if (includeCombinedPatch) {
    combinedPatchPath = NodePath.join(bundleDir, "combined.patch");
    const patchBuf = Buffer.from(combinedPatchContent, "utf8");
    NodeFS.writeFileSync(combinedPatchPath, patchBuf);
    combinedPatchSha256 = sha256Buf(patchBuf);
    manifestEntries.push({ relPath: "combined.patch", sha256: combinedPatchSha256 });
  }

  manifestEntries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const manifestPath = NodePath.join(bundleDir, "MANIFEST.sha256");
  const manifestText = `${manifestEntries.map((e) => `${e.sha256}  ${e.relPath}`).join("\n")}\n`;
  NodeFS.writeFileSync(manifestPath, manifestText, "utf8");
  const manifestSha256 = sha256FileSync(manifestPath);

  let proofPath = null;
  if (includeProof) {
    proofPath = NodePath.join(bundleDir, "proof.json");
    const proof = {
      schemaVersion: 1,
      generatedAt: "2026-12-28T00:00:00.000Z",
      target,
      upstreamCommit: commit,
      toolCommit,
      manifestSha256,
      distFileCount: sortedPaths.length,
      requiredFeatureIds: [...featureIds],
      includedFeatureIds: [...featureIds],
      syncMode,
      syncReportSha256,
      ...(combinedPatchSha256 ? { combinedPatchSha256 } : {}),
      ...proofOverrides,
    };
    NodeFS.writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`, "utf8");
  }

  return {
    bundleDir,
    distDir,
    manifestPath,
    manifestSha256,
    syncReportPath,
    syncReportSha256,
    combinedPatchPath,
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

function makeDeps(rootDir, extra = {}) {
  const fakeHome = NodePath.join(rootDir, "fake-home");
  NodeFS.mkdirSync(fakeHome, { recursive: true });
  return {
    homeDir: fakeHome,
    env: {},
    listProcesses: () => [],
    minFreeMarginBytes: 1024,
    ...extra,
  };
}

function makeBasePaths(rootDir) {
  const t3Home = NodePath.join(rootDir, "t3-home");
  const userdataDir = NodePath.join(t3Home, "userdata");
  const settingsPath = NodePath.join(userdataDir, "desktop-settings.json");
  const storeDir = NodePath.join(rootDir, "k3-store");
  return { t3Home, userdataDir, settingsPath, storeDir };
}

NodeTest.test(
  "parseCliArgs rejects invalid combinations, unknown flags, and missing values",
  () => {
    NodeAssert.throws(() => parseCliArgs([]), /Exactly one mode/);
    NodeAssert.throws(() => parseCliArgs(["--status", "--restore"]), /mutually exclusive/);
    NodeAssert.throws(() => parseCliArgs(["--bundle", "/tmp/b", "--status"]), /mutually exclusive/);
    NodeAssert.throws(
      () => parseCliArgs(["--bundle", "/tmp/b", "--restore"]),
      /mutually exclusive/,
    );
    NodeAssert.throws(() => parseCliArgs(["--status", "--dry-run"]), /cannot be combined/);
    NodeAssert.throws(() => parseCliArgs(["--status", "--unknown-flag"]), /Unknown option/);
    NodeAssert.throws(() => parseCliArgs(["--bundle"]), /Missing value/);
    NodeAssert.throws(() => parseCliArgs(["--bundle="]), /Missing value/);
    NodeAssert.throws(() => parseCliArgs(["--status=true"]), /does not accept a value/);

    const helpOpts = parseCliArgs(["--help"]);
    NodeAssert.equal(helpOpts.help, true);

    const okApply = parseCliArgs(["--bundle", "/tmp/b", "--dry-run", "--json"]);
    NodeAssert.equal(okApply.bundlePath, "/tmp/b");
    NodeAssert.equal(okApply.dryRun, true);
    NodeAssert.equal(okApply.json, true);
  },
);

NodeTest.test(
  "end-to-end unpacked bundle: dry-run -> apply -> perms -> status -> idempotent -> Desktop mutates unrelated keys -> restore",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { t3Home, userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      const initialSettings = {
        updateChannel: "latest",
        mainWindowBounds: { x: 10, y: 20, width: 1200, height: 800 },
        futureUnknownKey: { nested: [1, 2, 3] },
      };
      NodeFS.writeFileSync(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`, "utf8");
      const preSettingsSha = sha256FileSync(settingsPath);

      // 1. --dry-run produces zero writes
      const dryRes = runFrontendCommand(
        { bundlePath: bundle.bundleDir, dryRun: true, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(dryRes.ok, true, dryRes.error);
      NodeAssert.equal(dryRes.status, "dry_run_ok");
      NodeAssert.equal(dryRes.changed, false);
      NodeAssert.equal(sha256FileSync(settingsPath), preSettingsSha);
      NodeAssert.equal(NodeFS.existsSync(storeDir), false);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);

      // 2. Apply
      const applyRes = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(applyRes.ok, true, applyRes.error);
      NodeAssert.equal(applyRes.status, "applied");
      NodeAssert.equal(applyRes.changed, true);

      // Canonical path contract with DesktopCustomFrontend.ts (no symlinks)
      const appliedSettings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.ok(appliedSettings.customFrontend?.directory);
      NodeAssert.equal(
        appliedSettings.customFrontend.directory,
        NodeFS.realpathSync(appliedSettings.customFrontend.directory),
      );
      NodeAssert.equal(appliedSettings.updateChannel, "latest");
      NodeAssert.deepEqual(appliedSettings.mainWindowBounds, initialSettings.mainWindowBounds);
      NodeAssert.deepEqual(appliedSettings.futureUnknownKey, initialSettings.futureUnknownKey);

      // Permissions check: 0o700 dirs, 0o600 files
      NodeAssert.equal(NodeFS.statSync(storeDir).mode & 0o777, 0o700);
      NodeAssert.equal(NodeFS.statSync(NodePath.join(storeDir, "releases")).mode & 0o777, 0o700);
      NodeAssert.equal(
        NodeFS.statSync(NodePath.join(storeDir, STATE_FILENAME)).mode & 0o777,
        0o600,
      );
      NodeAssert.equal(NodeFS.statSync(applyRes.release.releaseDir).mode & 0o777, 0o700);
      NodeAssert.equal(NodeFS.statSync(applyRes.release.distDir).mode & 0o777, 0o700);
      NodeAssert.equal(
        NodeFS.statSync(NodePath.join(applyRes.release.distDir, "index.html")).mode & 0o777,
        0o600,
      );
      NodeAssert.equal(
        NodeFS.statSync(NodePath.join(applyRes.release.distDir, "assets")).mode & 0o777,
        0o700,
      );
      NodeAssert.equal(
        NodeFS.statSync(NodePath.join(applyRes.release.distDir, "assets", "main.js")).mode & 0o777,
        0o600,
      );

      // app.asar byte-for-byte untouched
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);

      // 3. --status
      const statusRes = runFrontendCommand(
        { status: true, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(statusRes.ok, true);
      NodeAssert.equal(statusRes.status, "active");
      NodeAssert.equal(statusRes.desktopRunning, false);
      NodeAssert.equal(statusRes.appVersionMismatch, false);
      NodeAssert.equal(statusRes.activeReleaseIntegrity.intact, true);
      NodeAssert.equal(statusRes.drift.hasDrift, false);

      // 4. Idempotent re-apply -> zero writes
      const settingsShaAfterApply = sha256FileSync(settingsPath);
      const stateShaAfterApply = sha256FileSync(NodePath.join(storeDir, STATE_FILENAME));
      const reApplyRes = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(reApplyRes.ok, true, reApplyRes.error);
      NodeAssert.equal(reApplyRes.status, "already_applied");
      NodeAssert.equal(reApplyRes.changed, false);
      NodeAssert.equal(sha256FileSync(settingsPath), settingsShaAfterApply);
      NodeAssert.equal(sha256FileSync(NodePath.join(storeDir, STATE_FILENAME)), stateShaAfterApply);

      // 5. Simulate T3 Desktop updating unrelated key (mainWindowBounds)
      const updatedBounds = { x: 99, y: 120, width: 1440, height: 900 };
      appliedSettings.mainWindowBounds = updatedBounds;
      NodeFS.writeFileSync(settingsPath, `${JSON.stringify(appliedSettings, null, 2)}\n`, "utf8");
      const settingsShaAfterDesktopEdit = sha256FileSync(settingsPath);

      // Re-apply still idempotent & preserves updated bounds
      const reApplyAfterBounds = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(reApplyAfterBounds.ok, true);
      NodeAssert.equal(reApplyAfterBounds.status, "already_applied");
      NodeAssert.equal(sha256FileSync(settingsPath), settingsShaAfterDesktopEdit);

      // 6. --restore --dry-run (zero writes)
      const restoreDry = runFrontendCommand(
        { restore: true, dryRun: true, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(restoreDry.ok, true, restoreDry.error);
      NodeAssert.equal(restoreDry.status, "dry_run_ok");
      NodeAssert.equal(restoreDry.changed, false);
      NodeAssert.equal(sha256FileSync(settingsPath), settingsShaAfterDesktopEdit);

      // 7. --restore preserves updated mainWindowBounds & unknown keys, removes customFrontend
      const restoreRes = runFrontendCommand(
        { restore: true, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(restoreRes.ok, true, restoreRes.error);
      NodeAssert.equal(restoreRes.status, "restored");
      NodeAssert.equal(restoreRes.changed, true);

      const restoredSettings = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.equal("customFrontend" in restoredSettings, false);
      NodeAssert.deepEqual(restoredSettings.mainWindowBounds, updatedBounds);
      NodeAssert.deepEqual(restoredSettings.futureUnknownKey, initialSettings.futureUnknownKey);
      NodeAssert.equal(restoredSettings.updateChannel, "latest");

      // 8. Idempotent --restore -> zero writes
      const restoredSettingsSha = sha256FileSync(settingsPath);
      const restoredStateSha = sha256FileSync(NodePath.join(storeDir, STATE_FILENAME));
      const reRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, t3Home, storeDir },
        deps,
      );
      NodeAssert.equal(reRestore.ok, true, reRestore.error);
      NodeAssert.equal(reRestore.status, "already_restored");
      NodeAssert.equal(reRestore.changed, false);
      NodeAssert.equal(sha256FileSync(settingsPath), restoredSettingsSha);
      NodeAssert.equal(sha256FileSync(NodePath.join(storeDir, STATE_FILENAME)), restoredStateSha);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
    });
  },
);

NodeTest.test(
  "existing v0.1.18 tool 82ea466073 split bundle end-to-end via real ./scripts/k3/k3 frontend CLI wrapper",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir, {
        version: V0118_VERSION,
        commit: V0118_COMMIT,
      });
      const bundle = createSyntheticBundle(rootDir, {
        target: "v0.1.18",
        version: V0118_VERSION,
        commit: V0118_COMMIT,
        toolCommit: TOOL_COMMIT_SHORT,
      });
      const split = createSplitHandoffFromBundle(rootDir, bundle.bundleDir);
      const { t3Home, settingsPath, storeDir } = makeBasePaths(rootDir);

      const runCli = (args, extraEnv = {}) => {
        const res = NodeChildProcess.spawnSync(K3_WRAPPER_PATH, ["frontend", ...args], {
          encoding: "utf8",
          env: { ...process.env, T3CODE_HOME: t3Home, ...extraEnv },
        });
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          json: res.stdout.trim() ? JSON.parse(res.stdout) : null,
        };
      };

      const dry = runCli([
        "--bundle",
        split.handoffDir,
        "--dry-run",
        "--app",
        app.appPath,
        "--store-dir",
        storeDir,
        "--json",
      ]);
      NodeAssert.equal(dry.status, 0, dry.stderr || dry.stdout);
      NodeAssert.equal(dry.json.status, "dry_run_ok");
      NodeAssert.equal(dry.json.bundle.mode, "split-archive-bundle");
      NodeAssert.equal(dry.json.bundle.toolCommit, TOOL_COMMIT_SHORT);

      const applied = runCli([
        "--bundle",
        split.handoffDir,
        "--app",
        app.appPath,
        "--store-dir",
        storeDir,
        "--json",
      ]);
      NodeAssert.equal(applied.status, 0, applied.stderr || applied.stdout);
      NodeAssert.equal(applied.json.status, "applied");
      NodeAssert.equal(applied.json.changed, true);

      const settingsDoc = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.equal(
        settingsDoc.customFrontend.directory,
        NodeFS.realpathSync(applied.json.release.distDir),
      );

      const st = runCli(["--status", "--app", app.appPath, "--store-dir", storeDir, "--json"]);
      NodeAssert.equal(st.status, 0, st.stderr || st.stdout);
      NodeAssert.equal(st.json.status, "active");
      NodeAssert.equal(st.json.activeReleaseIntegrity.intact, true);
      NodeAssert.equal(st.json.drift.hasDrift, false);

      const restored = runCli([
        "--restore",
        "--app",
        app.appPath,
        "--store-dir",
        storeDir,
        "--json",
      ]);
      NodeAssert.equal(restored.status, 0, restored.stderr || restored.stdout);
      NodeAssert.equal(restored.json.status, "restored");
      NodeAssert.equal(restored.json.deletedSettingsFile, true);
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
      NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
    });
  },
);

NodeTest.test(
  "previous value rollback: missing settings (delete vs keep), prior directory, prior server+publicKey, multi-release upgrade, and restore after official update to v0.1.19",
  () => {
    // Case 1: Missing desktop-settings.json -> T3 Desktop adds mainWindowBounds -> restore keeps file without customFrontend
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const applyRes = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applyRes.ok, true);
      const doc = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      doc.mainWindowBounds = { x: 1, y: 2, width: 800, height: 600 };
      NodeFS.writeFileSync(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");

      const restoreRes = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(restoreRes.ok, true);
      NodeAssert.equal(restoreRes.deletedSettingsFile, false);
      NodeAssert.equal(NodeFS.existsSync(settingsPath), true);
      const restored = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.equal("customFrontend" in restored, false);
      NodeAssert.deepEqual(restored.mainWindowBounds, { x: 1, y: 2, width: 800, height: 600 });
    });

    // Case 2: Prior { directory } + rebuilt upgrade preserves original pre-K3 directory + restore works after T3 updated to v0.1.19
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle1 = createSyntheticBundle(rootDir, { name: "bundle-1" });
      const bundle2 = createSyntheticBundle(rootDir, {
        name: "bundle-2",
        distFiles: {
          "index.html": "<!doctype html><html><body>K3 REBUILD #2</body></html>\n",
          "assets/main.js": "export const k3 = 'rebuild-2';\n",
        },
      });
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ customFrontend: { directory: "/previous/custom/dist" } }, null, 2)}\n`,
        "utf8",
      );

      const r1 = runFrontendCommand(
        { bundlePath: bundle1.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r1.ok, true);

      const r2 = runFrontendCommand(
        { bundlePath: bundle2.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r2.ok, true);
      NodeAssert.notEqual(r2.release.releaseId, r1.release.releaseId);
      NodeAssert.deepEqual(r2.previousCustomFrontend.value, { directory: "/previous/custom/dist" });

      // Official T3 Desktop updates to unknown v0.1.19
      const updatedApp = createSyntheticT3App(rootDir, {
        name: "T3 Code (Beta).app",
        version: "0.1.19",
        commit: "abcdef0123456789abcdef0123456789abcdef01",
      });
      const st = runFrontendCommand(
        { status: true, appPath: updatedApp.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.appVersionMismatch, true);
      NodeAssert.equal(st.drift.hasDrift, true);

      // --restore still succeeds!
      const rest = runFrontendCommand(
        { restore: true, appPath: updatedApp.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rest.ok, true, rest.error);
      const restoredDoc = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.deepEqual(restoredDoc.customFrontend, { directory: "/previous/custom/dist" });
    });

    // Case 3: Prior { server, publicKey }
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      const prevFrontend = { server: "http://127.0.0.1:5173", publicKey: "ed25519-pub-key-123" };
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ customFrontend: prevFrontend }, null, 2)}\n`,
        "utf8",
      );

      const r1 = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r1.ok, true);

      const rest = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rest.ok, true);
      const restoredDoc = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.deepEqual(restoredDoc.customFrontend, prevFrontend);
    });
  },
);

NodeTest.test(
  "running Desktop process refuses apply & restore, but --status succeeds with desktopRunning: true",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const idleDeps = makeDeps(rootDir);
      const runningDeps = makeDeps(rootDir, {
        listProcesses: () => [
          { pid: 4242, ppid: 1, command: `${app.appPath}/Contents/MacOS/T3 Code (Beta)` },
        ],
      });

      // Apply refused while running
      const badApply = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        runningDeps,
      );
      NodeAssert.equal(badApply.ok, false);
      NodeAssert.equal(badApply.failedGate, "running_process");
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
      NodeAssert.equal(NodeFS.existsSync(storeDir), false);

      // Apply when idle
      const okApply = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        idleDeps,
      );
      NodeAssert.equal(okApply.ok, true);
      const settingsSha = sha256FileSync(settingsPath);

      // Status succeeds while running
      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        runningDeps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.exitCode, 0);
      NodeAssert.equal(st.desktopRunning, true);
      NodeAssert.equal(st.runningProcesses.length, 1);

      // Restore refused while running
      const badRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        runningDeps,
      );
      NodeAssert.equal(badRestore.ok, false);
      NodeAssert.equal(badRestore.failedGate, "running_process");
      NodeAssert.equal(sha256FileSync(settingsPath), settingsSha);
    });
  },
);

NodeTest.test(
  "app version, official commit, and Info.plist mismatches are rejected fail-closed",
  () => {
    withTempDir((rootDir) => {
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      // Commit mismatch
      const wrongCommitApp = createSyntheticT3App(rootDir, {
        name: "WrongCommit.app",
        commit: "0000000000000000000000000000000000000000",
      });
      const r1 = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: wrongCommitApp.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "target_mismatch");
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);

      // Version mismatch
      const wrongVersionApp = createSyntheticT3App(rootDir, {
        name: "WrongVersion.app",
        version: "0.1.99",
        commit: V0118_COMMIT,
      });
      const r2 = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: wrongVersionApp.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "target_mismatch");

      // Info.plist mismatch
      const wrongPlistApp = createSyntheticT3App(rootDir, {
        name: "WrongPlist.app",
        version: V0118_VERSION,
        plistVersion: "0.1.17",
        commit: V0118_COMMIT,
      });
      const r3 = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: wrongPlistApp.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r3.ok, false);
      NodeAssert.equal(r3.failedGate, "app_verification");
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
      NodeAssert.equal(NodeFS.existsSync(storeDir), false);
    });
  },
);

NodeTest.test(
  "strict bundle gates reject non-strict reports, missing features, proof/manifest/patch/split/extra/index tampering",
  () => {
    const cases = [
      { label: "strict: false", opts: { strict: false } },
      { label: "partial_success", opts: { overallStatus: "partial_success" } },
      { label: "heldFeatures", opts: { heldFeatures: [{ id: "project-last-thread" }] } },
      {
        label: "unverifiableFeatures",
        opts: { unverifiableFeatures: [{ id: "project-last-thread" }] },
      },
      { label: "disabledFeatures", opts: { disabledFeatures: ["project-last-thread"] } },
      {
        label: "combinedVerification not passed",
        opts: { combinedVerification: { status: "failed" } },
      },
      { label: "missing 14th feature", opts: { featureIds: ALL_14_FEATURE_IDS.slice(0, 13) } },
      { label: "missing proof.json", opts: { includeProof: false } },
      { label: "invalid toolCommit", opts: { toolCommit: "not-a-sha" } },
      {
        label: "missing syncReportSha256",
        opts: { proofOverrides: { syncReportSha256: undefined } },
      },
      {
        label: "tampered syncReportSha256",
        opts: { proofOverrides: { syncReportSha256: "a".repeat(64) } },
      },
      {
        label: "tampered manifestSha256",
        opts: { proofOverrides: { manifestSha256: "b".repeat(64) } },
      },
      { label: "wrong distFileCount", opts: { proofOverrides: { distFileCount: 999 } } },
      { label: "target mismatch in report", opts: { target: "v0.1.16" } },
      { label: "syncMode mismatch in report", opts: { syncMode: "git-commits" } },
      {
        label: "missing dist/index.html",
        opts: { distFiles: { "assets/main.js": "console.log(1);\n" } },
      },
      {
        label: "empty dist/index.html",
        opts: { distFiles: { "index.html": "", "assets/main.js": "console.log(1);\n" } },
      },
      {
        label: "missing combined.patch when combinedPatchSha256 present",
        opts: {
          includeCombinedPatch: false,
          proofOverrides: { combinedPatchSha256: "c".repeat(64) },
        },
      },
    ];

    for (const tc of cases) {
      withTempDir((rootDir) => {
        const app = createSyntheticT3App(rootDir);
        const bundle = createSyntheticBundle(rootDir, tc.opts);
        const { settingsPath, storeDir } = makeBasePaths(rootDir);
        const deps = makeDeps(rootDir);

        const res = runFrontendCommand(
          { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
          deps,
        );
        NodeAssert.equal(res.ok, false, `Expected failure for case: ${tc.label}`);
        NodeAssert.equal(
          res.failedGate,
          "bundle_verification",
          `Wrong gate for ${tc.label}: ${res.failedGate}`,
        );
        NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
        NodeAssert.equal(NodeFS.existsSync(storeDir), false);
        NodeAssert.equal(sha256FileSync(app.asarPath), app.origAsarSha256);
      });
    }

    // Extra unlisted file in dist/, tampered combined.patch, tampered split part hash
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const extraBundle = createSyntheticBundle(rootDir, { name: "extra-bundle" });
      NodeFS.writeFileSync(NodePath.join(extraBundle.distDir, "injected.js"), "alert(1)\n");
      const rExtra = runFrontendCommand(
        { bundlePath: extraBundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rExtra.ok, false);
      NodeAssert.equal(rExtra.failedGate, "bundle_verification");

      const patchBundle = createSyntheticBundle(rootDir, { name: "patch-bundle" });
      NodeFS.appendFileSync(patchBundle.combinedPatchPath, "\n# tampered\n");
      const rPatch = runFrontendCommand(
        { bundlePath: patchBundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rPatch.ok, false);
      NodeAssert.equal(rPatch.failedGate, "bundle_verification");

      const goodBundle = createSyntheticBundle(rootDir, { name: "good-for-split" });
      const split = createSplitHandoffFromBundle(rootDir, goodBundle.bundleDir);
      NodeFS.appendFileSync(split.part0Path, Buffer.from([0x00]));
      const rSplit = runFrontendCommand(
        { bundlePath: split.handoffDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rSplit.ok, false);
      NodeAssert.equal(rSplit.failedGate, "bundle_verification");
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
    });
  },
);

NodeTest.test(
  "symlinks and path traversal are rejected across bundle, dist, settings, userdata, store, state, app, and archives",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const deps = makeDeps(rootDir);

      // 1. Symlink at --bundle
      const bundleLink = NodePath.join(rootDir, "bundle-link");
      NodeFS.symlinkSync(bundle.bundleDir, bundleLink);
      const p1 = makeBasePaths(NodePath.join(rootDir, "c1"));
      const r1 = runFrontendCommand(
        {
          bundlePath: bundleLink,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r1.ok, false);
      NodeAssert.equal(r1.failedGate, "bundle_verification");

      // 2. Symlink file inside dist/
      const symBundle = createSyntheticBundle(rootDir, { name: "sym-bundle" });
      const outsideFile = NodePath.join(rootDir, "outside.js");
      NodeFS.writeFileSync(outsideFile, "console.log('outside');\n");
      NodeFS.rmSync(NodePath.join(symBundle.distDir, "assets", "main.js"));
      NodeFS.symlinkSync(outsideFile, NodePath.join(symBundle.distDir, "assets", "main.js"));
      const r2 = runFrontendCommand(
        {
          bundlePath: symBundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r2.ok, false);
      NodeAssert.equal(r2.failedGate, "bundle_verification");

      // 3. Symlink desktop-settings.json
      const p3 = makeBasePaths(NodePath.join(rootDir, "c3"));
      NodeFS.mkdirSync(p3.userdataDir, { recursive: true });
      const realSettings = NodePath.join(rootDir, "real-settings.json");
      NodeFS.writeFileSync(realSettings, "{}\n");
      NodeFS.symlinkSync(realSettings, p3.settingsPath);
      const r3 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p3.settingsPath,
          storeDir: p3.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r3.ok, false);
      NodeAssert.equal(r3.failedGate, "settings_validation");

      // 4. Symlink userdata dir
      const p4 = makeBasePaths(NodePath.join(rootDir, "c4"));
      const realUserdata = NodePath.join(rootDir, "real-userdata");
      NodeFS.mkdirSync(realUserdata, { recursive: true });
      NodeFS.mkdirSync(p4.t3Home, { recursive: true });
      NodeFS.symlinkSync(realUserdata, p4.userdataDir);
      const r4 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p4.settingsPath,
          storeDir: p4.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r4.ok, false);
      NodeAssert.equal(r4.failedGate, "settings_validation");

      // 5. Symlink storeDir
      const p5 = makeBasePaths(NodePath.join(rootDir, "c5"));
      const realStore = NodePath.join(rootDir, "real-store");
      NodeFS.mkdirSync(realStore, { recursive: true, mode: 0o700 });
      NodeFS.mkdirSync(NodePath.dirname(p5.storeDir), { recursive: true });
      NodeFS.symlinkSync(realStore, p5.storeDir);
      const r5 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p5.settingsPath,
          storeDir: p5.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r5.ok, false);
      NodeAssert.equal(r5.failedGate, "store_dir");

      // 6. Symlink state.json
      const p6 = makeBasePaths(NodePath.join(rootDir, "c6"));
      NodeFS.mkdirSync(p6.storeDir, { recursive: true, mode: 0o700 });
      const realState = NodePath.join(rootDir, "real-state.json");
      NodeFS.writeFileSync(realState, "{}\n", { mode: 0o600 });
      NodeFS.symlinkSync(realState, NodePath.join(p6.storeDir, STATE_FILENAME));
      const r6 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p6.settingsPath,
          storeDir: p6.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r6.ok, false);
      NodeAssert.equal(r6.failedGate, "store_dir");

      // 7. Symlink app.asar & symlink Info.plist
      const symAsar = NodePath.join(rootDir, "sym-app.asar");
      NodeFS.symlinkSync(app.asarPath, symAsar);
      const r7 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          asarPath: symAsar,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r7.ok, false);
      NodeAssert.equal(r7.failedGate, "app_verification");

      const symPlistApp = createSyntheticT3App(rootDir, { name: "SymPlist.app" });
      const plistPath = NodePath.join(symPlistApp.appPath, "Contents", "Info.plist");
      const extPlist = NodePath.join(rootDir, "ext-info.plist");
      NodeFS.copyFileSync(plistPath, extPlist);
      NodeFS.rmSync(plistPath);
      NodeFS.symlinkSync(extPlist, plistPath);
      const r7b = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: symPlistApp.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(r7b.ok, false);
      NodeAssert.equal(r7b.failedGate, "app_verification");

      // 8. Tar symlink & tar path traversal (mocked via deps.runTar)
      const split = createSplitHandoffFromBundle(rootDir, bundle.bundleDir, {
        dirName: "tar-check-handoff",
      });
      const rTarSym = runFrontendCommand(
        {
          bundlePath: split.handoffDir,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        makeDeps(rootDir, {
          runTar: (args) =>
            args[0] === "-tzf"
              ? { ok: true, status: 0, stdout: "k3/dist/evil\n", stderr: "" }
              : {
                  ok: true,
                  status: 0,
                  stdout: "lrwxrwxrwx 0/0 0 2026-01-01 00:00 k3/dist/evil -> /etc/passwd\n",
                  stderr: "",
                },
        }),
      );
      NodeAssert.equal(rTarSym.ok, false);
      NodeAssert.equal(rTarSym.failedGate, "bundle_verification");

      const rTarHard = runFrontendCommand(
        {
          bundlePath: split.handoffDir,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        makeDeps(rootDir, {
          runTar: (args) =>
            args[0] === "-tzf"
              ? { ok: true, status: 0, stdout: "k3/dist/hard\n", stderr: "" }
              : {
                  ok: true,
                  status: 0,
                  stdout: "hrw-r--r-- 0/0 0 2026-01-01 00:00 k3/dist/hard link to /etc/passwd\n",
                  stderr: "",
                },
        }),
      );
      NodeAssert.equal(rTarHard.ok, false);
      NodeAssert.equal(rTarHard.failedGate, "bundle_verification");

      const rTarTrav = runFrontendCommand(
        {
          bundlePath: split.handoffDir,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        makeDeps(rootDir, {
          runTar: () => ({ ok: true, status: 0, stdout: "../escape.txt\n", stderr: "" }),
        }),
      );
      NodeAssert.equal(rTarTrav.ok, false);
      NodeAssert.equal(rTarTrav.failedGate, "bundle_verification");

      // 9. MANIFEST.sha256 path traversal
      const travBundle = createSyntheticBundle(rootDir, { name: "trav-manifest" });
      NodeFS.appendFileSync(travBundle.manifestPath, `${"a".repeat(64)}  dist/../escape.txt\n`);
      const rManTrav = runFrontendCommand(
        {
          bundlePath: travBundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rManTrav.ok, false);
      NodeAssert.equal(rManTrav.failedGate, "bundle_verification");

      // 10. Tampered state.json with active.distDir outside releases/
      const p10 = makeBasePaths(NodePath.join(rootDir, "c10"));
      const okApply = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: p10.settingsPath,
          storeDir: p10.storeDir,
        },
        deps,
      );
      NodeAssert.equal(okApply.ok, true);
      const statePath10 = NodePath.join(p10.storeDir, STATE_FILENAME);
      const state10 = JSON.parse(NodeFS.readFileSync(statePath10, "utf8"));
      state10.active.distDir = NodePath.join(p10.storeDir, "releases", "..", "..", "evil", "dist");
      NodeFS.writeFileSync(statePath10, `${JSON.stringify(state10, null, 2)}\n`, { mode: 0o600 });
      const rStateTrav = runFrontendCommand(
        {
          restore: true,
          appPath: app.appPath,
          settingsPath: p10.settingsPath,
          storeDir: p10.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rStateTrav.ok, false);
      NodeAssert.equal(rStateTrav.failedGate, "state_validation");
    });
  },
);

NodeTest.test(
  "corrupted desktop-settings.json, corrupted state.json, and unsafe --store-dir are rejected",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const deps = makeDeps(rootDir);

      // Corrupted settings payloads
      const badSettingsPayloads = [
        "{ invalid json",
        "[]\n",
        JSON.stringify({ customFrontend: {} }),
        JSON.stringify({ customFrontend: { directory: "" } }),
        JSON.stringify({ customFrontend: { directory: "/ok", extra: 1 } }),
        JSON.stringify({ customFrontend: { server: "http://localhost:5173" } }),
        JSON.stringify({ customFrontend: "string-not-object" }),
      ];

      for (let i = 0; i < badSettingsPayloads.length; i++) {
        const p = makeBasePaths(NodePath.join(rootDir, `bad-settings-${i}`));
        NodeFS.mkdirSync(p.userdataDir, { recursive: true });
        NodeFS.writeFileSync(p.settingsPath, badSettingsPayloads[i], "utf8");
        const origSha = sha256FileSync(p.settingsPath);
        const r = runFrontendCommand(
          {
            bundlePath: bundle.bundleDir,
            appPath: app.appPath,
            settingsPath: p.settingsPath,
            storeDir: p.storeDir,
          },
          deps,
        );
        NodeAssert.equal(r.ok, false, `Expected failure for payload #${i}`);
        NodeAssert.equal(r.failedGate, "settings_validation");
        NodeAssert.equal(sha256FileSync(p.settingsPath), origSha);
      }

      // Corrupted state.json
      const pState = makeBasePaths(NodePath.join(rootDir, "bad-state"));
      NodeFS.mkdirSync(pState.storeDir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(
        NodePath.join(pState.storeDir, STATE_FILENAME),
        JSON.stringify({ schemaVersion: 99, kind: STATE_KIND }),
        { mode: 0o600 },
      );
      const rBadState = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: pState.settingsPath,
          storeDir: pState.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rBadState.ok, false);
      NodeAssert.equal(rBadState.failedGate, "state_validation");

      // Group/world-writable storeDir
      const pPerm = makeBasePaths(NodePath.join(rootDir, "perm-store"));
      NodeFS.mkdirSync(pPerm.storeDir, { recursive: true, mode: 0o755 });
      NodeFS.chmodSync(pPerm.storeDir, 0o775);
      const rPerm = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: pPerm.settingsPath,
          storeDir: pPerm.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rPerm.ok, false);
      NodeAssert.equal(rPerm.failedGate, "store_dir");

      // Unsafe storeDir: root, $HOME, inside userdata
      for (const unsafeStore of [
        "/",
        deps.homeDir,
        NodePath.join(pPerm.userdataDir, "nested-store"),
      ]) {
        const rUnsafe = runFrontendCommand(
          {
            bundlePath: bundle.bundleDir,
            appPath: app.appPath,
            settingsPath: pPerm.settingsPath,
            storeDir: unsafeStore,
          },
          deps,
        );
        NodeAssert.equal(rUnsafe.ok, false, `Expected failure for storeDir=${unsafeStore}`);
        NodeAssert.equal(rUnsafe.failedGate, "store_dir");
      }
    });
  },
);

NodeTest.test(
  "external modification of customFrontend refuses apply & restore and is reported by --status",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true);

      // Externally edit customFrontend while active
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ customFrontend: { directory: "/external/other/dist" } }, null, 2)}\n`,
        "utf8",
      );
      const extSha = sha256FileSync(settingsPath);

      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.drift.hasDrift, true);
      NodeAssert.equal(st.drift.externalSettingsModification, true);

      const badReapply = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(badReapply.ok, false);
      NodeAssert.equal(badReapply.failedGate, "external_modification");
      NodeAssert.equal(sha256FileSync(settingsPath), extSha);

      const badRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(badRestore.ok, false);
      NodeAssert.equal(badRestore.failedGate, "external_modification");
      NodeAssert.equal(sha256FileSync(settingsPath), extSha);
    });

    // External modification after restore refuses subsequent --restore
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeAssert.equal(
        runFrontendCommand(
          { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
          deps,
        ).ok,
        true,
      );
      NodeAssert.equal(
        runFrontendCommand({ restore: true, appPath: app.appPath, settingsPath, storeDir }, deps)
          .ok,
        true,
      );

      NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ customFrontend: { directory: "/user/manual/dist" } }, null, 2)}\n`,
        "utf8",
      );
      const manualSha = sha256FileSync(settingsPath);

      const badRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(badRestore.ok, false);
      NodeAssert.equal(badRestore.failedGate, "external_modification");
      NodeAssert.equal(sha256FileSync(settingsPath), manualSha);
    });
  },
);

NodeTest.test(
  "external tampering or deletion of managed release files fails re-apply and reports drift in --status, while --restore still succeeds",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true);
      const settingsSha = sha256FileSync(settingsPath);

      // Tamper with a file inside the deployed release dist/
      NodeFS.writeFileSync(
        NodePath.join(applied.release.distDir, "assets", "main.js"),
        "// TAMPERED\n",
      );

      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.activeReleaseIntegrity.intact, false);
      NodeAssert.equal(st.drift.activeReleaseCorrupted, true);
      NodeAssert.equal(st.drift.hasDrift, true);

      // Re-apply refuses fail-closed
      const badReapply = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(badReapply.ok, false);
      NodeAssert.equal(badReapply.failedGate, "managed_release_tampered");
      NodeAssert.equal(sha256FileSync(settingsPath), settingsSha);

      // Even if the entire active release directory is deleted, --restore STILL succeeds!
      NodeFS.rmSync(applied.release.releaseDir, { recursive: true, force: true });
      const restored = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(restored.ok, true, restored.error);
      NodeAssert.equal(restored.status, "restored");
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
    });
  },
);

NodeTest.test("TOCTOU concurrent edit of desktop-settings.json aborts without clobbering", () => {
  withTempDir((rootDir) => {
    const app = createSyntheticT3App(rootDir);
    const bundle = createSyntheticBundle(rootDir);
    const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);

    NodeFS.mkdirSync(userdataDir, { recursive: true });
    NodeFS.writeFileSync(settingsPath, `${JSON.stringify({ updateChannel: "latest" }, null, 2)}\n`);

    const concurrentPayload = `${JSON.stringify({ updateChannel: "nightly", mainWindowMaximized: true }, null, 2)}\n`;
    const deps = makeDeps(rootDir, {
      beforeSettingsWrite: () => {
        NodeFS.writeFileSync(settingsPath, concurrentPayload, "utf8");
      },
    });

    const res = runFrontendCommand(
      { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
      deps,
    );
    NodeAssert.equal(res.ok, false);
    NodeAssert.equal(res.failedGate, "settings_toctou");
    NodeAssert.equal(NodeFS.readFileSync(settingsPath, "utf8"), concurrentPayload);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(storeDir, STATE_FILENAME)), false);
  });
});

NodeTest.test(
  "state.json write failure triggers automatic verified rollback of desktop-settings.json",
  () => {
    // Rollback when desktop-settings.json existed before apply
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      const origBytes = Buffer.from(
        '{\n  "updateChannel": "latest",\n  "customKey": 123\n}\n',
        "utf8",
      );
      NodeFS.writeFileSync(settingsPath, origBytes);
      const origSha = sha256Buf(origBytes);

      const deps = makeDeps(rootDir, {
        beforeStateWrite: () => {
          throw new Error("Simulated ENOSPC while writing state.json");
        },
      });

      const res = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(res.ok, false);
      NodeAssert.equal(res.failedGate, "state_write");
      NodeAssert.equal(res.status, "rolled_back");
      NodeAssert.equal(res.rolledBack, true);
      NodeAssert.equal(res.rollbackVerified, true);
      NodeAssert.equal(res.changed, false);
      NodeAssert.equal(sha256FileSync(settingsPath), origSha);
    });

    // Rollback when desktop-settings.json did NOT exist before apply
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);

      const deps = makeDeps(rootDir, {
        beforeStateWrite: () => {
          throw new Error("Simulated state write failure");
        },
      });

      const res = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(res.ok, false);
      NodeAssert.equal(res.status, "rolled_back");
      NodeAssert.equal(res.rolledBack, true);
      NodeAssert.equal(res.rollbackVerified, true);
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
    });

    // Rollback during --restore if state.json update fails
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const idleDeps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        idleDeps,
      );
      NodeAssert.equal(applied.ok, true);
      const appliedSettingsSha = sha256FileSync(settingsPath);

      const failRestoreDeps = makeDeps(rootDir, {
        beforeStateWrite: () => {
          throw new Error("Simulated restore state write failure");
        },
      });

      const res = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        failRestoreDeps,
      );
      NodeAssert.equal(res.ok, false);
      NodeAssert.equal(res.failedGate, "state_write");
      NodeAssert.equal(res.status, "rolled_back");
      NodeAssert.equal(res.rolledBack, true);
      NodeAssert.equal(res.rollbackVerified, true);
      NodeAssert.equal(sha256FileSync(settingsPath), appliedSettingsSha);
    });
  },
);

NodeTest.test(
  "finding #1: empty/whitespace CLI values, duplicate single-value options, --bundle --json detection, and fail-closed programmatic empty options",
  () => {
    // Whitespace-only inline and space-separated values rejected
    NodeAssert.throws(() => parseCliArgs(["--bundle=   "]), /Missing value for option --bundle/);
    NodeAssert.throws(() => parseCliArgs(["--bundle", ""]), /Missing value for option --bundle/);
    NodeAssert.throws(() => parseCliArgs(["--bundle", "   "]), /Missing value for option --bundle/);
    NodeAssert.throws(
      () => parseCliArgs(["--bundle", "--json"]),
      /Missing value for option --bundle/,
    );
    NodeAssert.throws(
      () => parseCliArgs(["--status", "--t3-home", ""]),
      /Missing value for option --t3-home/,
    );
    NodeAssert.throws(
      () => parseCliArgs(["--status", "--settings=  "]),
      /Missing value for option --settings/,
    );

    // Duplicate single-value flags rejected
    for (const [args, flag] of [
      [["--bundle", "/a", "--bundle", "/b"], "--bundle"],
      [["--status", "--app", "/a", "--app", "/b"], "--app"],
      [["--status", "--asar", "/a", "--asar", "/b"], "--asar"],
      [["--status", "--target", "v0.1.18", "--target", "v0.1.16"], "--target"],
      [["--status", "--targets-file", "/a", "--targets-file", "/b"], "--targets-file"],
      [["--status", "--settings", "/a", "--settings", "/b"], "--settings"],
      [["--status", "--t3-home", "/a", "--t3-home", "/b"], "--t3-home"],
      [["--status", "--store-dir", "/a", "--store-dir", "/b"], "--store-dir"],
    ]) {
      NodeAssert.throws(() => parseCliArgs(args), new RegExp(`Duplicate option: ${flag}`));
    }

    // Real CLI: `--bundle --json` must NOT emit JSON stdout (since --json was in value position)
    const resPlain = NodeChildProcess.spawnSync(
      K3_WRAPPER_PATH,
      ["frontend", "--bundle", "--json"],
      {
        encoding: "utf8",
      },
    );
    NodeAssert.equal(resPlain.status, 1);
    NodeAssert.equal(resPlain.stdout.trim(), "");
    NodeAssert.match(resPlain.stderr, /Missing value for option --bundle/);

    // Real CLI: `--bundle= --json` DOES have --json as a standalone flag and emits JSON error
    const resJson = NodeChildProcess.spawnSync(
      K3_WRAPPER_PATH,
      ["frontend", "--bundle=", "--json"],
      {
        encoding: "utf8",
      },
    );
    NodeAssert.equal(resJson.status, 1);
    const parsedJson = JSON.parse(resJson.stdout);
    NodeAssert.equal(parsedJson.ok, false);
    NodeAssert.equal(parsedJson.status, "cli_error");
    NodeAssert.match(parsedJson.error, /Missing value for option --bundle/);

    // resolveSettingsPath fails closed on empty string instead of falling back to T3CODE_HOME / $HOME/.t3
    NodeAssert.throws(
      () => resolveSettingsPath({ settingsPath: "", env: { T3CODE_HOME: "/should/not/fallback" } }),
      /Invalid --settings/,
    );
    NodeAssert.throws(
      () => resolveSettingsPath({ t3Home: "", env: { T3CODE_HOME: "/should/not/fallback" } }),
      /Invalid --t3-home/,
    );

    // runFrontendCommand fails closed on empty string for every single-value option
    withTempDir((rootDir) => {
      const deps = makeDeps(rootDir, {
        env: { T3CODE_HOME: NodePath.join(rootDir, "fallback-t3") },
      });
      const emptyCases = [
        { bundlePath: "" },
        { status: true, settingsPath: "" },
        { status: true, settingsPath: "   " },
        { status: true, t3Home: "" },
        { status: true, asarPath: "" },
        { status: true, targetRef: "" },
        { status: true, appPath: "" },
        { status: true, storeDir: "" },
        { status: true, targetsPath: "" },
      ];
      for (const opts of emptyCases) {
        const r = runFrontendCommand(opts, deps);
        NodeAssert.equal(r.ok, false, `Expected failure for ${JSON.stringify(opts)}`);
        NodeAssert.equal(r.status, "cli_error");
        NodeAssert.equal(r.failedGate, "cli_options");
      }
    });
  },
);

NodeTest.test(
  "finding #2: strict .app structure & Info.plist verification rejects missing/corrupted Info.plist and symlinked .app/Contents/Resources",
  () => {
    withTempDir((rootDir) => {
      const bundle = createSyntheticBundle(rootDir);
      const deps = makeDeps(rootDir);

      // Missing Info.plist
      const noPlistApp = createSyntheticT3App(rootDir, {
        name: "NoPlist.app",
        includePlist: false,
      });
      const p1 = makeBasePaths(NodePath.join(rootDir, "np"));
      const rNoPlist = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: noPlistApp.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rNoPlist.ok, false);
      NodeAssert.equal(rNoPlist.failedGate, "app_verification");
      NodeAssert.match(rNoPlist.error, /Info\.plist not found/);

      // Corrupted XML Info.plist (no CFBundleShortVersionString)
      const badXmlApp = createSyntheticT3App(rootDir, { name: "BadXml.app" });
      NodeFS.writeFileSync(
        NodePath.join(badXmlApp.appPath, "Contents", "Info.plist"),
        "<<< not valid plist xml >>>",
        "utf8",
      );
      const rBadXml = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: badXmlApp.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rBadXml.ok, false);
      NodeAssert.equal(rBadXml.failedGate, "app_verification");
      NodeAssert.match(rBadXml.error, /CFBundleShortVersionString/);

      // Info.plist with empty CFBundleShortVersionString
      const emptyVerApp = createSyntheticT3App(rootDir, {
        name: "EmptyVer.app",
        plistVersion: "   ",
      });
      const rEmptyVer = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: emptyVerApp.appPath,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rEmptyVer.ok, false);
      NodeAssert.equal(rEmptyVer.failedGate, "app_verification");

      // Symlinked .app bundle
      const realApp = createSyntheticT3App(rootDir, { name: "Real.app" });
      const symApp = NodePath.join(rootDir, "Sym.app");
      NodeFS.symlinkSync(realApp.appPath, symApp);
      const rSymApp = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: symApp,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rSymApp.ok, false);
      NodeAssert.equal(rSymApp.failedGate, "app_verification");

      // Symlinked Contents/
      const symContentsApp = NodePath.join(rootDir, "SymContents.app");
      NodeFS.mkdirSync(symContentsApp, { recursive: true });
      NodeFS.symlinkSync(
        NodePath.join(realApp.appPath, "Contents"),
        NodePath.join(symContentsApp, "Contents"),
      );
      const rSymContents = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: symContentsApp,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rSymContents.ok, false);
      NodeAssert.equal(rSymContents.failedGate, "app_verification");

      // Symlinked Resources/
      const symResApp = NodePath.join(rootDir, "SymRes.app");
      NodeFS.mkdirSync(NodePath.join(symResApp, "Contents"), { recursive: true });
      NodeFS.copyFileSync(
        NodePath.join(realApp.appPath, "Contents", "Info.plist"),
        NodePath.join(symResApp, "Contents", "Info.plist"),
      );
      NodeFS.symlinkSync(
        NodePath.join(realApp.appPath, "Contents", "Resources"),
        NodePath.join(symResApp, "Contents", "Resources"),
      );
      const rSymRes = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: symResApp,
          settingsPath: p1.settingsPath,
          storeDir: p1.storeDir,
        },
        deps,
      );
      NodeAssert.equal(rSymRes.ok, false);
      NodeAssert.equal(rSymRes.failedGate, "app_verification");
    });
  },
);

NodeTest.test(
  "finding #3: symlinked --t3-home, symlinked storeDir parent, and bidirectional storeDir/t3Home/settingsDir overlap are rejected",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const deps = makeDeps(rootDir);

      // Symlinked --t3-home
      const realT3Home = NodePath.join(rootDir, "real-t3-home");
      NodeFS.mkdirSync(NodePath.join(realT3Home, "userdata"), { recursive: true });
      const symT3Home = NodePath.join(rootDir, "sym-t3-home");
      NodeFS.symlinkSync(realT3Home, symT3Home);
      const storeOk = NodePath.join(rootDir, "store-ok");
      const rSymT3 = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          t3Home: symT3Home,
          storeDir: storeOk,
        },
        deps,
      );
      NodeAssert.equal(rSymT3.ok, false);
      NodeAssert.equal(rSymT3.failedGate, "settings_validation");

      // Symlinked parent of --store-dir
      const realParent = NodePath.join(rootDir, "real-parent");
      NodeFS.mkdirSync(realParent, { recursive: true });
      const symParent = NodePath.join(rootDir, "sym-parent");
      NodeFS.symlinkSync(realParent, symParent);
      const pBase = makeBasePaths(NodePath.join(rootDir, "base"));
      const rSymStoreParent = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          t3Home: pBase.t3Home,
          storeDir: NodePath.join(symParent, "store"),
        },
        deps,
      );
      NodeAssert.equal(rSymStoreParent.ok, false);
      NodeAssert.equal(rSymStoreParent.failedGate, "store_dir");

      // Bidirectional overlap checks:
      // 1) storeDir inside t3Home
      // 2) storeDir === t3Home
      // 3) storeDir is an ancestor containing t3Home/settingsDir
      const overlapDir = NodePath.join(rootDir, "overlap-case");
      NodeFS.mkdirSync(overlapDir, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(overlapDir, 0o700);
      const overlapPaths = makeBasePaths(overlapDir);
      for (const badStore of [
        NodePath.join(overlapPaths.t3Home, "nested-store"),
        overlapPaths.t3Home,
        overlapDir,
      ]) {
        const rOverlap = runFrontendCommand(
          {
            bundlePath: bundle.bundleDir,
            appPath: app.appPath,
            t3Home: overlapPaths.t3Home,
            storeDir: badStore,
          },
          deps,
        );
        NodeAssert.equal(rOverlap.ok, false, `Expected overlap rejection for storeDir=${badStore}`);
        NodeAssert.equal(rOverlap.failedGate, "store_dir");
      }

      // Same bidirectional overlap when --settings is passed explicitly
      const rOverlapSettings = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: app.appPath,
          settingsPath: overlapPaths.settingsPath,
          storeDir: NodePath.join(overlapPaths.t3Home, "store-under-t3"),
        },
        deps,
      );
      NodeAssert.equal(rOverlapSettings.ok, false);
      NodeAssert.equal(rOverlapSettings.failedGate, "store_dir");
    });
  },
);

NodeTest.test(
  "finding #4: customFrontend: null aligns with DesktopAppSettings.ts by omitting key on restore with zero drift",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ updateChannel: "latest", customFrontend: null }, null, 2)}\n`,
        "utf8",
      );

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true, applied.error);

      const restored = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(restored.ok, true, restored.error);
      NodeAssert.equal(restored.deletedSettingsFile, false);
      const restoredDoc = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      NodeAssert.equal("customFrontend" in restoredDoc, false);
      NodeAssert.equal(restoredDoc.updateChannel, "latest");

      // --status sees zero drift and --restore is idempotent
      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.status, "restored");
      NodeAssert.equal(st.drift.hasDrift, false);

      const reRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(reRestore.ok, true);
      NodeAssert.equal(reRestore.status, "already_restored");
      NodeAssert.equal(reRestore.changed, false);

      // If desktop writes explicit customFrontend: null later, still matches unset with zero drift
      NodeFS.writeFileSync(
        settingsPath,
        `${JSON.stringify({ updateChannel: "latest", customFrontend: null }, null, 2)}\n`,
        "utf8",
      );
      const stNull = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(stNull.ok, true);
      NodeAssert.equal(stNull.drift.hasDrift, false);
    });
  },
);

NodeTest.test(
  "finding #5: --asar always overrides --app for Info.plist verification and process inspection",
  () => {
    withTempDir((rootDir) => {
      const validApp = createSyntheticT3App(rootDir, { name: "Valid.app" });
      const brokenApp = createSyntheticT3App(rootDir, {
        name: "Broken.app",
        plistVersion: "0.0.1",
      });
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);

      // A process is running under Broken.app (ignored because --asar overrides --app!)
      const deps = makeDeps(rootDir, {
        listProcesses: () => [
          { pid: 7777, ppid: 1, command: `${brokenApp.appPath}/Contents/MacOS/T3 Code (Beta)` },
        ],
      });

      const res = runFrontendCommand(
        {
          bundlePath: bundle.bundleDir,
          appPath: brokenApp.appPath,
          asarPath: validApp.asarPath,
          settingsPath,
          storeDir,
        },
        deps,
      );
      NodeAssert.equal(res.ok, true, res.error);
      NodeAssert.equal(res.status, "applied");
      NodeAssert.equal(res.appPath, validApp.appPath);
      NodeAssert.equal(res.asarPath, validApp.asarPath);
    });
  },
);

NodeTest.test(
  "finding #6: --status human-readable error output prints Error [gate] with no undefined fields",
  () => {
    const errResult = {
      ok: false,
      mode: "status",
      status: "invalid_store_dir",
      failedGate: "store_dir",
      changed: false,
      exitCode: 1,
      error: 'Refusing unsafe --store-dir "/": filesystem root is forbidden',
    };
    const formatted = formatHumanSummary(errResult);
    NodeAssert.match(formatted, /Error \[store_dir\]: Refusing unsafe --store-dir/);
    NodeAssert.equal(
      formatted.includes("undefined"),
      false,
      `Unexpected "undefined" in:\n${formatted}`,
    );

    // Also verify end-to-end via real CLI without --json
    const cliRes = NodeChildProcess.spawnSync(
      K3_WRAPPER_PATH,
      ["frontend", "--status", "--store-dir", "/"],
      { encoding: "utf8" },
    );
    NodeAssert.equal(cliRes.status, 1);
    NodeAssert.match(cliRes.stderr, /Error \[store_dir\]:/);
    NodeAssert.equal(cliRes.stderr.includes("undefined"), false, cliRes.stderr);
  },
);

NodeTest.test(
  "finding #7: --status detects drift when installed app becomes invalid (symlinked or corrupted Info.plist)",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true, applied.error);

      // Replace Info.plist with a symlink
      const plistPath = NodePath.join(app.appPath, "Contents", "Info.plist");
      const extPlist = NodePath.join(rootDir, "external-info.plist");
      NodeFS.copyFileSync(plistPath, extPlist);
      NodeFS.rmSync(plistPath);
      NodeFS.symlinkSync(extPlist, plistPath);

      const stSym = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(stSym.ok, true);
      NodeAssert.equal(stSym.status, "active_with_drift");
      NodeAssert.equal(stSym.installedApp.valid, false);
      NodeAssert.equal(stSym.appVersionMismatch, true);
      NodeAssert.equal(stSym.drift.hasDrift, true);
      NodeAssert.ok(stSym.drift.reasons.some((r) => r.startsWith("app_invalid:")));

      // Replace with corrupted XML Info.plist
      NodeFS.rmSync(plistPath);
      NodeFS.writeFileSync(plistPath, "<corrupted/>", "utf8");
      const stBad = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(stBad.ok, true);
      NodeAssert.equal(stBad.status, "active_with_drift");
      NodeAssert.equal(stBad.installedApp.valid, false);
      NodeAssert.equal(stBad.appVersionMismatch, true);
      NodeAssert.equal(stBad.drift.hasDrift, true);
      NodeAssert.ok(stBad.drift.reasons.some((r) => r.startsWith("app_invalid:")));
    });
  },
);

NodeTest.test(
  "finding #8: 0o755 storeDir is rejected across --bundle, --status, and --restore",
  () => {
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(storeDir, { recursive: true, mode: 0o755 });
      NodeFS.chmodSync(storeDir, 0o755);

      const rBundle = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rBundle.ok, false);
      NodeAssert.equal(rBundle.failedGate, "store_dir");

      const rStatus = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rStatus.ok, false);
      NodeAssert.equal(rStatus.failedGate, "store_dir");

      const rRestore = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(rRestore.ok, false);
      NodeAssert.equal(rRestore.failedGate, "store_dir");
    });
  },
);

NodeTest.test(
  "finding #9: --dry-run writability check, state.json TOCTOU protection, and post-deploy release cleanup",
  () => {
    // 9A. Read-only userdata dir fails closed in --bundle --dry-run AND --restore --dry-run
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(userdataDir, 0o500);
      try {
        const dryApply = runFrontendCommand(
          {
            bundlePath: bundle.bundleDir,
            dryRun: true,
            appPath: app.appPath,
            settingsPath,
            storeDir,
          },
          deps,
        );
        NodeAssert.equal(dryApply.ok, false);
        NodeAssert.equal(dryApply.failedGate, "write_permission");
      } finally {
        NodeFS.chmodSync(userdataDir, 0o700);
      }

      // Apply while writable, then lock userdata to 0o500 and verify --restore --dry-run fails closed
      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true, applied.error);

      NodeFS.chmodSync(userdataDir, 0o500);
      try {
        const dryRestore = runFrontendCommand(
          { restore: true, dryRun: true, appPath: app.appPath, settingsPath, storeDir },
          deps,
        );
        NodeAssert.equal(dryRestore.ok, false);
        NodeAssert.equal(dryRestore.failedGate, "write_permission");
      } finally {
        NodeFS.chmodSync(userdataDir, 0o700);
      }
    });

    // 9B. state.json TOCTOU on apply (concurrently created) and restore (concurrently modified) rolls back settings
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);

      const statePath = NodePath.join(storeDir, STATE_FILENAME);
      const concurrentState = '{"concurrent":true}\n';
      const rApplyToctou = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir, {
          beforeStateWrite: () => {
            NodeFS.writeFileSync(statePath, concurrentState, { mode: 0o600 });
          },
        }),
      );
      NodeAssert.equal(rApplyToctou.ok, false);
      NodeAssert.equal(rApplyToctou.failedGate, "state_write");
      NodeAssert.equal(rApplyToctou.status, "rolled_back");
      NodeAssert.equal(rApplyToctou.rollbackVerified, true);
      NodeAssert.equal(rApplyToctou.changed, false);
      NodeAssert.equal(NodeFS.existsSync(settingsPath), false);
      NodeAssert.equal(NodeFS.readFileSync(statePath, "utf8"), concurrentState);
      // Newly deployed release dir was cleaned up while concurrent state.json remained untouched
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(storeDir, "releases")), false);
    });

    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const idleDeps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        idleDeps,
      );
      NodeAssert.equal(applied.ok, true);
      const appliedSettingsSha = sha256FileSync(settingsPath);

      const statePath = NodePath.join(storeDir, STATE_FILENAME);
      const rRestoreToctou = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir, {
          beforeStateWrite: () => {
            const doc = JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
            doc.updatedAt = "2099-01-01T00:00:00.000Z";
            NodeFS.writeFileSync(statePath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
          },
        }),
      );
      NodeAssert.equal(rRestoreToctou.ok, false);
      NodeAssert.equal(rRestoreToctou.failedGate, "state_write");
      NodeAssert.equal(rRestoreToctou.status, "rolled_back");
      NodeAssert.equal(rRestoreToctou.rollbackVerified, true);
      NodeAssert.equal(sha256FileSync(settingsPath), appliedSettingsSha);
    });

    // 9C. Post-deploy failure (settings_toctou / late running_process / state_write rollback) cleans up newly deployed release & empty dirs
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      NodeFS.mkdirSync(userdataDir, { recursive: true });
      NodeFS.writeFileSync(settingsPath, '{"updateChannel":"latest"}\n', "utf8");

      // Trigger settings_toctou after deploy
      const rToctou = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir, {
          beforeSettingsWrite: () => {
            NodeFS.writeFileSync(settingsPath, '{"updateChannel":"beta"}\n', "utf8");
          },
        }),
      );
      NodeAssert.equal(rToctou.ok, false);
      NodeAssert.equal(rToctou.failedGate, "settings_toctou");
      NodeAssert.equal(rToctou.changed, false);
      NodeAssert.equal(
        NodeFS.existsSync(storeDir),
        false,
        "Newly created empty storeDir should be cleaned up",
      );

      // Trigger late running_process after deploy
      let procCalls = 0;
      const rLateProc = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir, {
          listProcesses: () => {
            procCalls += 1;
            return procCalls === 1
              ? []
              : [{ pid: 9999, ppid: 1, command: `${app.appPath}/Contents/MacOS/T3 Code (Beta)` }];
          },
        }),
      );
      NodeAssert.equal(rLateProc.ok, false);
      NodeAssert.equal(rLateProc.failedGate, "running_process");
      NodeAssert.equal(rLateProc.changed, false);
      NodeAssert.equal(
        NodeFS.existsSync(storeDir),
        false,
        "Newly created empty storeDir should be cleaned up on late running_process",
      );

      // Trigger state_write failure on upgrade: removes only new release, preserves prior release & state
      const applied1 = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir),
      );
      NodeAssert.equal(applied1.ok, true);
      const bundle2 = createSyntheticBundle(rootDir, {
        name: "bundle-upgrade-fail",
        distFiles: {
          "index.html": "<!doctype html><html><body>UPGRADE FAIL</body></html>\n",
        },
      });
      const rUpgradeFail = runFrontendCommand(
        { bundlePath: bundle2.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        makeDeps(rootDir, {
          beforeStateWrite: () => {
            throw new Error("Simulated state write failure on upgrade");
          },
        }),
      );
      NodeAssert.equal(rUpgradeFail.ok, false);
      NodeAssert.equal(rUpgradeFail.status, "rolled_back");
      NodeAssert.equal(rUpgradeFail.changed, false);
      const remainingReleases = NodeFS.readdirSync(NodePath.join(storeDir, "releases"));
      NodeAssert.deepEqual(remainingReleases, [applied1.release.releaseId]);
    });
  },
);

NodeTest.test(
  "finding #10: releaseId includes proofSha256 fragment and verifyStrictBundleGates requires target/syncMode/includedFeatureIds",
  () => {
    // Proof fragment distinguishes two bundles with identical dist/MANIFEST but different proof.json
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const b1 = createSyntheticBundle(rootDir, { name: "b1", toolCommit: "1111111111" });
      const b2 = createSyntheticBundle(rootDir, { name: "b2", toolCommit: "2222222222" });
      NodeAssert.equal(b1.manifestSha256, b2.manifestSha256);

      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);
      const r1 = runFrontendCommand(
        { bundlePath: b1.bundleDir, dryRun: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      const r2 = runFrontendCommand(
        { bundlePath: b2.bundleDir, dryRun: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(r1.ok, true, r1.error);
      NodeAssert.equal(r2.ok, true, r2.error);
      NodeAssert.ok(r1.release.releaseId.endsWith(`-${r1.bundle.proofSha256.slice(0, 8)}`));
      NodeAssert.ok(r2.release.releaseId.endsWith(`-${r2.bundle.proofSha256.slice(0, 8)}`));
      NodeAssert.notEqual(r1.release.releaseId, r2.release.releaseId);
    });

    // Omitting required target / syncMode / includedFeatureIds fields fails closed
    const missingFieldCases = [
      { label: "missing syncReport.target", opts: { reportOverrides: { target: undefined } } },
      { label: "missing syncReport.syncMode", opts: { reportOverrides: { syncMode: undefined } } },
      { label: "missing proof.target", opts: { proofOverrides: { target: undefined } } },
      { label: "missing proof.syncMode", opts: { proofOverrides: { syncMode: undefined } } },
      {
        label: "missing proof.includedFeatureIds",
        opts: { proofOverrides: { includedFeatureIds: undefined } },
      },
      {
        label: "incomplete proof.includedFeatureIds",
        opts: { proofOverrides: { includedFeatureIds: ALL_14_FEATURE_IDS.slice(0, 13) } },
      },
    ];
    for (const tc of missingFieldCases) {
      withTempDir((rootDir) => {
        const app = createSyntheticT3App(rootDir);
        const bundle = createSyntheticBundle(rootDir, tc.opts);
        const { settingsPath, storeDir } = makeBasePaths(rootDir);
        const deps = makeDeps(rootDir);
        const res = runFrontendCommand(
          { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
          deps,
        );
        NodeAssert.equal(res.ok, false, `Expected failure for ${tc.label}`);
        NodeAssert.equal(
          res.failedGate,
          "bundle_verification",
          `Wrong gate for ${tc.label}: ${res.failedGate}`,
        );
      });
    }
  },
);

NodeTest.test(
  "finding #11 (re-review #3): explicit --settings under symlink ancestor works, --status handles ELOOP/EACCES safely, and Info.plist error keeps installedApp.exists=true",
  () => {
    // 11A. Explicit --settings under a symlinked grandparent (e.g. macOS /tmp -> /private/tmp) succeeds
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const privateTmp = NodePath.join(rootDir, "private-tmp");
      NodeFS.mkdirSync(NodePath.join(privateTmp, "foo"), { recursive: true });
      const macTmp = NodePath.join(rootDir, "mac-tmp");
      NodeFS.symlinkSync(privateTmp, macTmp);
      const settingsPath = NodePath.join(macTmp, "foo", "desktop-settings.json");
      const storeDir = NodePath.join(rootDir, "store-11a");
      const deps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true, applied.error);
      NodeAssert.equal(applied.status, "applied");

      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.status, "active");
      NodeAssert.equal(st.drift.hasDrift, false);

      const restored = runFrontendCommand(
        { restore: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(restored.ok, true, restored.error);
      NodeAssert.equal(restored.status, "restored");
    });

    // 11B. --status never throws uncaught ELOOP or EACCES on circular symlink or unreadable userdata
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const { userdataDir, settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      NodeFS.mkdirSync(userdataDir, { recursive: true });
      NodeFS.symlinkSync("desktop-settings.json", settingsPath);

      const stEloop = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(stEloop.ok, true);
      NodeAssert.equal(stEloop.status, "corrupted_settings");
      NodeAssert.equal(stEloop.settings.valid, false);
      NodeAssert.equal(stEloop.drift.settingsCorrupted, true);

      NodeFS.rmSync(settingsPath, { force: true });
      NodeFS.writeFileSync(settingsPath, '{"updateChannel":"latest"}\n', "utf8");
      NodeFS.chmodSync(userdataDir, 0o000);
      try {
        const stEacces = runFrontendCommand(
          { status: true, appPath: app.appPath, settingsPath, storeDir },
          deps,
        );
        NodeAssert.equal(stEacces.ok, true);
        NodeAssert.equal(stEacces.status, "corrupted_settings");
        NodeAssert.equal(stEacces.settings.valid, false);
      } finally {
        NodeFS.chmodSync(userdataDir, 0o700);
      }
    });

    // 11C. Missing Info.plist still reports installedApp.exists=true while flagging active_with_drift
    withTempDir((rootDir) => {
      const app = createSyntheticT3App(rootDir);
      const bundle = createSyntheticBundle(rootDir);
      const { settingsPath, storeDir } = makeBasePaths(rootDir);
      const deps = makeDeps(rootDir);

      const applied = runFrontendCommand(
        { bundlePath: bundle.bundleDir, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(applied.ok, true, applied.error);

      NodeFS.rmSync(NodePath.join(app.appPath, "Contents", "Info.plist"));
      const st = runFrontendCommand(
        { status: true, appPath: app.appPath, settingsPath, storeDir },
        deps,
      );
      NodeAssert.equal(st.ok, true);
      NodeAssert.equal(st.status, "active_with_drift");
      NodeAssert.equal(st.installedApp.exists, true);
      NodeAssert.equal(st.installedApp.valid, false);
      NodeAssert.equal(st.drift.hasDrift, true);
    });
  },
);
