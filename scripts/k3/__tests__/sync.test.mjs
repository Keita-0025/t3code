import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const assert = NodeAssert;
const { describe, it } = NodeTest;

import { computeFileIntegrity, encodeAsarHeader, runPatchCommand } from "../apply-web-patch.mjs";
import { loadTargetsRegistry, verifyBundleIntegrity } from "../recover.mjs";
import {
  applyFeatureToWorktree,
  assertSafeGitRef,
  assertSafeOutDir,
  buildDestackedFileTexts,
  classifyCommandOutcome,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_REPO_ROOT,
  ensureWithinDir,
  inspectFeatureDiff,
  isFormatOnlyEquivalent,
  K3_SYNC_ARTIFACT_KIND,
  loadCompatManifest,
  loadFeatureManifest,
  normalizeCodeFormattingTokens,
  parsePatchTouchedPaths,
  parseSyncCliArgs,
  publishArtifactAtomically,
  resolveVerifiedCompatPatch,
  rewriteNoIndexDiffHeaders,
  runK3Sync,
  selectRequestedFeatures,
  sortFeaturesTopologically,
} from "../sync.mjs";

const TEST_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const K3_CLI = NodePath.resolve(TEST_DIR, "..", "k3");
const V18_COMPAT_MANIFEST_PATH = NodePath.resolve(
  TEST_DIR,
  "..",
  "compat",
  "v0.1.18",
  "manifest.json",
);

function runGit(cwd, args) {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeFile(root, relPath, content) {
  const full = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

function commitAll(cwd, message) {
  runGit(cwd, ["add", "-A"]);
  runGit(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    message,
  ]);
  return runGit(cwd, ["rev-parse", "HEAD"]);
}

function createSyntheticAsar(asarPath, filesMap) {
  const rootFiles = {};
  const chunks = [];
  let offset = 0;

  const insertFile = (virtualPath, content) => {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const parts = virtualPath.split("/");
    let dir = rootFiles;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i];
      if (!dir[segment]) dir[segment] = { files: {} };
      dir = dir[segment].files;
    }
    const name = parts[parts.length - 1];
    dir[name] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeFileIntegrity(buf),
    };
    chunks.push(buf);
    offset += buf.length;
  };

  for (const [vPath, content] of Object.entries(filesMap)) {
    insertFile(vPath, content);
  }

  const encoded = encodeAsarHeader({ files: rootFiles });
  NodeFS.mkdirSync(NodePath.dirname(asarPath), { recursive: true });
  NodeFS.writeFileSync(asarPath, Buffer.concat([encoded.buffer, ...chunks]));
}

function createSyntheticRepo() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-sync-repo-"));
  runGit(dir, ["init", "-b", "main"]);

  // Base upstream v0.1.16 commit
  writeFile(
    dir,
    "apps/web/src/components/Sidebar.tsx",
    [
      'import { routeReveal } from "./routeReveal";',
      'import { toast } from "./toast";',
      "",
      "export function Sidebar() {",
      '  return "base-sidebar";',
      "}",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "apps/web/src/components/Timeline.tsx",
    ["export function Timeline() {", '  return "base-timeline";', "}", ""].join("\n"),
  );
  writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  const v16Sha = commitAll(dir, "upstream v0.1.16");
  runGit(dir, ["tag", "v0.1.16", v16Sha]);

  // Feature 1: feat-follow (based on v0.1.16, inserts line right after routeReveal)
  runGit(dir, ["checkout", "-b", "k3/feat-follow", v16Sha]);
  writeFile(
    dir,
    "apps/web/src/components/Sidebar.tsx",
    [
      'import { routeReveal } from "./routeReveal";',
      'import { followScope } from "../k3/follow/follow";',
      'import { toast } from "./toast";',
      "",
      "export function Sidebar() {",
      '  return followScope("base-sidebar");',
      "}",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "apps/web/src/k3/follow/follow.ts",
    "export const followScope = (x: string) => x;\n",
  );
  const featFollowSha = commitAll(dir, "feat: follow");

  // Feature 2: feat-inbox (STACKED on top of feat-follow, inserts right after followScope!)
  runGit(dir, ["checkout", "-b", "k3/feat-inbox", featFollowSha]);
  writeFile(
    dir,
    "apps/web/src/components/Sidebar.tsx",
    [
      'import { routeReveal } from "./routeReveal";',
      'import { followScope } from "../k3/follow/follow";',
      'import { inboxHeader } from "../k3/inbox/inbox";',
      'import { toast } from "./toast";',
      "",
      "export function Sidebar() {",
      '  return followScope("base-sidebar");',
      "}",
      "export const inbox = inboxHeader;",
      "",
    ].join("\n"),
  );
  writeFile(dir, "apps/web/src/k3/inbox/inbox.ts", 'export const inboxHeader = "inbox";\n');
  const featInboxSha = commitAll(dir, "feat: inbox stacked on follow");

  // Feature 3: feat-timeline (cleanly on v0.1.16)
  runGit(dir, ["checkout", "-b", "k3/feat-timeline", v16Sha]);
  writeFile(
    dir,
    "apps/web/src/components/Timeline.tsx",
    [
      'import { spotlight } from "../k3/timeline/spotlight";',
      "export function Timeline() {",
      '  return spotlight("base-timeline");',
      "}",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "apps/web/src/k3/timeline/spotlight.ts",
    "export const spotlight = (x: string) => x;\n",
  );
  const featTimelineSha = commitAll(dir, "feat: timeline");

  // Feature 4: feat-detail (depends on feat-timeline)
  runGit(dir, ["checkout", "-b", "k3/feat-detail", featTimelineSha]);
  writeFile(dir, "apps/web/src/k3/detail/panel.ts", 'export const panel = "detail";\n');
  const featDetailSha = commitAll(dir, "feat: detail");

  // Upstream v0.1.17 commit: breaks Timeline.tsx so feat-timeline conflicts!
  runGit(dir, ["checkout", "main"]);
  writeFile(
    dir,
    "apps/web/src/components/Timeline.tsx",
    ["export function TimelineV2() {", '  return "completely-rewritten-v0.1.17";', "}", ""].join(
      "\n",
    ),
  );
  const v17Sha = commitAll(dir, "upstream v0.1.17 breaking Timeline");
  runGit(dir, ["tag", "v0.1.17", v17Sha]);

  // Fixed feat-timeline for v0.1.17 on a new commit
  runGit(dir, ["checkout", "-b", "k3/feat-timeline-v17", v17Sha]);
  writeFile(
    dir,
    "apps/web/src/components/Timeline.tsx",
    [
      'import { spotlight } from "../k3/timeline/spotlight";',
      "export function TimelineV2() {",
      '  return spotlight("completely-rewritten-v0.1.17");',
      "}",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "apps/web/src/k3/timeline/spotlight.ts",
    "export const spotlight = (x: string) => x;\n",
  );
  const featTimelineFixedSha = commitAll(dir, "feat: timeline rebased for v0.1.17");

  // Contaminated feature touching unauthorized server file
  runGit(dir, ["checkout", "-b", "k3/feat-contaminated", v16Sha]);
  writeFile(dir, "apps/web/src/k3/bad/bad.ts", "export const bad = 1;\n");
  writeFile(dir, "apps/server/src/sneaky.ts", "export const sneaky = true;\n");
  const featContaminatedSha = commitAll(dir, "feat: contaminated with server change");

  runGit(dir, ["checkout", "main"]);

  return {
    dir,
    v16Sha,
    v17Sha,
    featFollowSha,
    featInboxSha,
    featTimelineSha,
    featTimelineFixedSha,
    featDetailSha,
    featContaminatedSha,
  };
}

function makeFakeDepsOk() {
  return () => ({ ok: true, mode: "fake" });
}

function makeFakePassTests() {
  return (_wt, feature) => ({
    status: "passed",
    reason: null,
    runs: [{ name: `${feature.id}-test`, status: "passed", reason: null, exitCode: 0 }],
  });
}

function makeFakePassCombined() {
  return (wt, survivingFeatures) => {
    const distDir = NodePath.join(wt, "apps", "web", "dist");
    NodeFS.mkdirSync(distDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(distDir, "index.html"),
      `<!doctype html><!-- features:${survivingFeatures.map((f) => f.id).join(",")} -->\n`,
      "utf8",
    );
    return {
      status: "passed",
      reason: null,
      checks: [
        { name: "combined-vitest", status: "passed", reason: null, exitCode: 0 },
        { name: "web-typecheck", status: "passed", reason: null, exitCode: 0 },
        { name: "web-build", status: "passed", reason: null, exitCode: 0 },
      ],
    };
  };
}

describe("K3 manual sync tool (scripts/k3/sync.mjs)", () => {
  it("1. validates real 14-feature features.json, topological sorting, default strict CLI args, and real CLI --dry-run on v0.1.16", () => {
    const manifest = loadFeatureManifest(DEFAULT_MANIFEST_PATH);
    assert.equal(manifest.features.length, 14);
    const ordered = sortFeaturesTopologically(manifest.features);
    const ids = ordered.map((f) => f.id);
    assert.ok(ids.indexOf("command-spotlight") < ids.indexOf("command-detail-panel"));
    assert.ok(ids.indexOf("command-detail-panel") < ids.indexOf("skill-content-panel"));
    assert.ok(ids.indexOf("skill-content-panel") < ids.indexOf("spotlight-jk-window-nav"));
    assert.ok(ids.indexOf("sidebar-inbox") < ids.indexOf("sidebar-inbox-default-collapsed"));
    assert.ok(
      ids.indexOf("sidebar-inbox-default-collapsed") < ids.indexOf("sidebar-unified-shelves"),
    );
    assert.ok(ids.indexOf("sidebar-unified-shelves") < ids.indexOf("strict-section-collapse"));
    assert.ok(ids.indexOf("sidebar-unified-shelves") < ids.indexOf("sidebar-scope-header"));
    assert.ok(ids.indexOf("sidebar-unified-shelves") < ids.indexOf("sidebar-scoped-empty-state"));
    assert.ok(ids.indexOf("sidebar-unified-shelves") < ids.indexOf("sidebar-empty-inbox-align"));
    assert.ok(ids.includes("project-last-thread"));
    assert.ok(ids.includes("thread-link-panel"));

    // Verify CLI strict default and --allow-partial opt-out
    assert.equal(parseSyncCliArgs([]).strict, true);
    assert.equal(parseSyncCliArgs(["--strict"]).strict, true);
    assert.equal(parseSyncCliArgs(["--allow-partial"]).strict, false);

    const { selected, disabled } = selectRequestedFeatures(manifest, {
      disable: ["sidebar-inbox"],
    });
    assert.equal(selected.length, 13);
    assert.deepEqual(
      disabled.map((f) => f.id),
      ["sidebar-inbox"],
    );

    const cliRes = NodeChildProcess.spawnSync(
      K3_CLI,
      ["sync", "--base", "v0.1.16", "--dry-run", "--json"],
      {
        cwd: DEFAULT_REPO_ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
    const payload = JSON.parse(cliRes.stdout);
    assert.equal(payload.overallStatus, "dry_run_ok");
    assert.equal(payload.reflected, false);
    assert.equal(payload.strict, true);
    assert.equal(payload.syncMode, "git-commits");
    assert.equal(payload.selectedFeatures.length, 14);
    assert.ok(payload.selectedFeatures.every((f) => f.valid));
  });

  it("2. de-stacks real legacy origin/k3/sidebar-inbox cleanly onto bare v0.1.16 with zero project-scope-follow contamination", () => {
    const destacked = buildDestackedFileTexts(
      DEFAULT_REPO_ROOT,
      "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
      "5a625425be831dd46239fe776b7c0cd04c5fed13",
      "927a02f31df3b30118a9dd70f2624debf8e6c489",
      "apps/web/src/components/Sidebar.tsx",
    );
    assert.ok(destacked !== null, "Expected exact de-stacking of Sidebar.tsx to succeed");
    assert.ok(destacked.cleanTip.includes("K3SidebarInboxHeader"));
    assert.ok(
      !destacked.cleanTip.includes("resolveFollowScope"),
      "must not leak projectScopeFollow",
    );
  });

  it("3. detaches ancestor feature cleanly, prevents stacked contamination, and supports --from-asar + apply-web-patch round-trip", () => {
    const repo = createSyntheticRepo();
    const outDir = NodePath.join(repo.dir, ".out-artifact");
    const manifestPath = NodePath.join(repo.dir, "features.json");
    const asarPath = NodePath.join(repo.dir, "app", "Contents", "Resources", "app.asar");
    try {
      createSyntheticAsar(asarPath, {
        "package.json": JSON.stringify({ version: "0.1.16", t3codeCommitHash: repo.v16Sha }),
        "apps/server/dist/client/index.html": "<!doctype html>original\n",
      });
      const originalAsarBytes = NodeFS.readFileSync(asarPath);

      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            defaultUpstreamBase: { ref: "v0.1.16", commit: repo.v16Sha },
            features: [
              {
                id: "feat-follow",
                name: "Follow",
                branch: "k3/feat-follow",
                originUpstreamSha: repo.v16Sha,
                baseSha: repo.v16Sha,
                pinnedSha: repo.featFollowSha,
                dependsOn: [],
                allowedPaths: ["apps/web/src/components/Sidebar.tsx", "apps/web/src/k3/follow/**"],
                exclusiveMarkers: ["k3/follow", "followScope"],
                tests: [],
              },
              {
                id: "feat-inbox",
                name: "Inbox (stacked)",
                branch: "k3/feat-inbox",
                originUpstreamSha: repo.v16Sha,
                baseSha: repo.featFollowSha,
                pinnedSha: repo.featInboxSha,
                dependsOn: [],
                allowedPaths: ["apps/web/src/components/Sidebar.tsx", "apps/web/src/k3/inbox/**"],
                exclusiveMarkers: ["k3/inbox", "inboxHeader"],
                tests: [],
              },
            ],
          },
          null,
          2,
        ),
      );

      // Run with ONLY feat-inbox enabled (feat-follow detached!), resolving base from ASAR read-only.
      const res = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        fromAsar: asarPath,
        features: ["feat-inbox"],
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });

      assert.equal(res.overallStatus, "passed");
      assert.equal(res.reflected, true);
      assert.equal(res.upstreamBase.commit, repo.v16Sha);
      assert.equal(res.upstreamBase.appVersion, "0.1.16");
      // Verify --from-asar never modified the ASAR!
      assert.deepEqual(NodeFS.readFileSync(asarPath), originalAsarBytes);

      // Verify combined.patch contains inbox and ZERO followScope contamination!
      const patchText = NodeFS.readFileSync(res.artifact.patchPath, "utf8");
      assert.ok(patchText.includes("inboxHeader"));
      assert.ok(!patchText.includes("followScope"));

      // Verify artifact dist works seamlessly with apply-web-patch.mjs and --restore!
      const patchResult = runPatchCommand({
        asarPath,
        distDir: res.artifact.distDir,
        baseCommit: res.upstreamBase.commit,
        repoRoot: repo.dir,
      });
      assert.equal(patchResult.mode, "patch");
      assert.equal(patchResult.verification.ok, true);

      const restoreResult = runPatchCommand({ asarPath, restore: true });
      assert.equal(restoreResult.mode, "restore");
      assert.deepEqual(NodeFS.readFileSync(asarPath), originalAsarBytes);
    } finally {
      NodeFS.rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("4. quarantines broken feature + cascades dependent hold, publishes healthy subset, and passes full set after fix & re-run", () => {
    const repo = createSyntheticRepo();
    const outDir = NodePath.join(repo.dir, ".out-quarantine");
    const manifestPath = NodePath.join(repo.dir, "features.json");
    try {
      const writeManifest = (timelineBaseSha, timelinePinnedSha) => {
        NodeFS.writeFileSync(
          manifestPath,
          JSON.stringify(
            {
              schemaVersion: 1,
              defaultUpstreamBase: { ref: "v0.1.17", commit: repo.v17Sha },
              features: [
                {
                  id: "feat-follow",
                  name: "Follow",
                  branch: "k3/feat-follow",
                  originUpstreamSha: repo.v16Sha,
                  baseSha: repo.v16Sha,
                  pinnedSha: repo.featFollowSha,
                  dependsOn: [],
                  allowedPaths: [
                    "apps/web/src/components/Sidebar.tsx",
                    "apps/web/src/k3/follow/**",
                  ],
                  exclusiveMarkers: ["k3/follow"],
                  tests: [],
                  fixHint: "k3/feat-follow Sidebar.tsx",
                },
                {
                  id: "feat-timeline",
                  name: "Timeline",
                  branch: "k3/feat-timeline",
                  originUpstreamSha: repo.v16Sha,
                  baseSha: timelineBaseSha,
                  pinnedSha: timelinePinnedSha,
                  dependsOn: [],
                  allowedPaths: [
                    "apps/web/src/components/Timeline.tsx",
                    "apps/web/src/k3/timeline/**",
                  ],
                  exclusiveMarkers: ["k3/timeline"],
                  tests: [],
                  fixHint: "k3/feat-timeline Timeline.tsx",
                },
                {
                  id: "feat-detail",
                  name: "Detail",
                  branch: "k3/feat-detail",
                  originUpstreamSha: repo.v16Sha,
                  baseSha: repo.featTimelineSha,
                  pinnedSha: repo.featDetailSha,
                  dependsOn: ["feat-timeline"],
                  allowedPaths: ["apps/web/src/k3/detail/**"],
                  exclusiveMarkers: ["k3/detail"],
                  tests: [],
                  fixHint: "k3/feat-detail panel.ts",
                },
              ],
            },
            null,
            2,
          ),
        );
      };

      // Run 0 (default strict mode): partial failure MUST fail closed with exitCode 1 and zero artifact writes!
      writeManifest(repo.v16Sha, repo.featTimelineSha);
      const strictDefaultRun = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.17",
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });
      assert.equal(strictDefaultRun.overallStatus, "failed");
      assert.equal(strictDefaultRun.exitCode, 1);
      assert.equal(strictDefaultRun.reflected, false);
      assert.equal(strictDefaultRun.strict, true);
      assert.equal(
        NodeFS.existsSync(outDir),
        false,
        "Default strict failure must not touch outDir",
      );

      // Run 1 against v0.1.17 with explicit strict: false (--allow-partial):
      // feat-timeline conflicts -> quarantined, feat-detail -> dependency_held, feat-follow -> passes!
      const run1 = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.17",
        outDir,
        strict: false,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });

      assert.equal(run1.overallStatus, "partial_success");
      assert.equal(run1.exitCode, 0);
      assert.equal(run1.reflected, true);
      const byId1 = new Map(run1.featureResults.map((r) => [r.id, r]));
      assert.equal(byId1.get("feat-follow").status, "passed");
      assert.equal(byId1.get("feat-timeline").status, "failed");
      assert.ok(byId1.get("feat-timeline").fixHint.includes("Timeline.tsx"));
      assert.equal(byId1.get("feat-detail").status, "dependency_held");
      const report1 = JSON.parse(NodeFS.readFileSync(run1.artifact.reportPath, "utf8"));
      assert.deepEqual(
        report1.includedFeatures.map((f) => f.id),
        ["feat-follow"],
      );
      assert.equal(report1.heldFeatures.length, 2);

      // Run 2 after fixing feat-timeline for v0.1.17: all 3 features pass!
      writeManifest(repo.v17Sha, repo.featTimelineFixedSha);
      const run2 = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.17",
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });
      assert.equal(run2.overallStatus, "passed");
      assert.equal(run2.reflected, true);
      const report2 = JSON.parse(NodeFS.readFileSync(run2.artifact.reportPath, "utf8"));
      assert.deepEqual(
        report2.includedFeatures.map((f) => f.id),
        ["feat-follow", "feat-timeline", "feat-detail"],
      );
      assert.equal(report2.heldFeatures.length, 0);
    } finally {
      NodeFS.rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("5. rejects unauthorized file contamination, distinguishes unverifiable from failed, and never overwrites artifacts on overall failure", () => {
    // Classifier checks: unverifiable vs failed
    assert.equal(
      classifyCommandOutcome({
        command: "pnpm",
        status: 1,
        stdout: "",
        stderr: "browserType.launch: Executable doesn't exist at /opt/ms-playwright/chromium",
        error: null,
      }).status,
      "unverifiable",
    );
    assert.equal(
      classifyCommandOutcome({
        command: "pnpm",
        status: 1,
        stdout: "AssertionError: expected 1 to be 2",
        stderr: "",
        error: null,
      }).status,
      "failed",
    );
    assert.equal(
      classifyCommandOutcome({
        command: "missing-bin",
        status: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawnSync ENOENT"), { code: "ENOENT" }),
      }).status,
      "unverifiable",
    );

    const repo = createSyntheticRepo();
    const outDir = NodePath.join(repo.dir, ".out-sentinel");
    const manifestPath = NodePath.join(repo.dir, "features.json");
    try {
      // Seed an existing verified k3-sync artifact that MUST remain untouched on failure/unverifiable.
      NodeFS.mkdirSync(NodePath.join(outDir, "dist"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(outDir, "dist", "sentinel.txt"), "keep-me", "utf8");
      NodeFS.writeFileSync(NodePath.join(outDir, "combined.patch"), "", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(outDir, "sync-report.json"),
        JSON.stringify({
          artifactKind: K3_SYNC_ARTIFACT_KIND,
          schemaVersion: 1,
          upstreamBase: { commit: repo.v16Sha },
          includedFeatures: [],
        }),
        "utf8",
      );

      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            defaultUpstreamBase: { ref: "v0.1.16", commit: repo.v16Sha },
            features: [
              {
                id: "feat-follow",
                name: "Follow",
                branch: "k3/feat-follow",
                originUpstreamSha: repo.v16Sha,
                baseSha: repo.v16Sha,
                pinnedSha: repo.featFollowSha,
                dependsOn: [],
                allowedPaths: ["apps/web/src/components/Sidebar.tsx", "apps/web/src/k3/follow/**"],
                exclusiveMarkers: ["k3/follow"],
                tests: [],
              },
              {
                id: "feat-contaminated",
                name: "Contaminated",
                branch: "k3/feat-contaminated",
                originUpstreamSha: repo.v16Sha,
                baseSha: repo.v16Sha,
                pinnedSha: repo.featContaminatedSha,
                dependsOn: [],
                allowedPaths: ["apps/web/src/k3/bad/**"],
                exclusiveMarkers: ["k3/bad"],
                tests: [],
                fixHint: "Remove apps/server/src/sneaky.ts",
              },
            ],
          },
          null,
          2,
        ),
      );

      // A. Contaminated feature rejected + --strict causes overall fail with zero reflection!
      const strictFail = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.16",
        outDir,
        strict: true,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });
      assert.equal(strictFail.overallStatus, "failed");
      assert.equal(strictFail.exitCode, 1);
      assert.equal(strictFail.reflected, false);
      const badRes = strictFail.featureResults.find((r) => r.id === "feat-contaminated");
      assert.equal(badRes.status, "failed");
      assert.ok(badRes.conflictFiles.includes("apps/server/src/sneaky.ts"));
      assert.equal(
        NodeFS.readFileSync(NodePath.join(outDir, "dist", "sentinel.txt"), "utf8"),
        "keep-me",
      );

      // B. Unverifiable feature -> exitCode 2, overallStatus "unverifiable", zero reflection!
      const unverifiableRes = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.16",
        features: ["feat-follow"],
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: () => ({
          status: "unverifiable",
          reason: "Playwright browser missing",
          runs: [],
        }),
        _runCombinedVerification: makeFakePassCombined(),
      });
      assert.equal(unverifiableRes.overallStatus, "unverifiable");
      assert.equal(unverifiableRes.exitCode, 2);
      assert.equal(unverifiableRes.reflected, false);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(outDir, "dist", "sentinel.txt"), "utf8"),
        "keep-me",
      );

      // C. Combined build fails -> exitCode 1, overallStatus "failed", zero reflection!
      const combinedFail = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.16",
        features: ["feat-follow"],
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: () => ({
          status: "failed",
          reason: "web-build failed",
          checks: [{ name: "web-build", status: "failed", reason: "vite build error" }],
        }),
      });
      assert.equal(combinedFail.overallStatus, "failed");
      assert.equal(combinedFail.exitCode, 1);
      assert.equal(combinedFail.reflected, false);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(outDir, "dist", "sentinel.txt"), "utf8"),
        "keep-me",
      );
    } finally {
      NodeFS.rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("6. enforces refspec/outDir/cwd safety guards, classifies TS import breaks as failed, handles $-paths, and detects missing deps in dry-run", () => {
    // Refspec injection & option injection rejected
    assert.throws(() => assertSafeGitRef("+HEAD:refs/heads/main"), /forbidden/i);
    assert.throws(() => assertSafeGitRef("--upload-pack=evil"), /forbidden/i);
    assert.equal(assertSafeGitRef("v0.1.16"), "v0.1.16");

    // Path traversal rejected
    assert.throws(() => ensureWithinDir("/tmp/wt", "../../etc"), /escapes/i);
    assert.throws(() => ensureWithinDir("/tmp/wt", "/etc"), /relative/i);
    assert.equal(ensureWithinDir("/tmp/wt", "apps/web"), "/tmp/wt/apps/web");

    // Unsafe --out-dir rejected
    assert.throws(() => assertSafeOutDir(DEFAULT_REPO_ROOT, DEFAULT_REPO_ROOT), /Refusing unsafe/i);
    assert.throws(() => assertSafeOutDir(NodeOS.homedir(), DEFAULT_REPO_ROOT), /Refusing unsafe/i);

    // Real TS/import break is classified as failed (quarantinable), NEVER unverifiable!
    assert.equal(
      classifyCommandOutcome({
        command: "pnpm",
        status: 1,
        stdout:
          "error TS2307: Cannot find module '../moved/Sidebar' or its corresponding type declarations.",
        stderr: "",
        error: null,
      }).status,
      "failed",
    );

    // $-containing TanStack route file paths must not be corrupted by String.replace
    const rawDiff =
      "diff --git a/tmp/left b/tmp/right\nindex 111..222 100644\n--- a/tmp/left\n+++ b/tmp/right\n@@ -1 +1 @@\n-a\n+b\n";
    const rewritten = rewriteNoIndexDiffHeaders(
      rawDiff,
      "apps/web/src/routes/$environmentId.$threadId.tsx",
    );
    assert.ok(
      rewritten.includes(
        "diff --git a/apps/web/src/routes/$environmentId.$threadId.tsx b/apps/web/src/routes/$environmentId.$threadId.tsx\n",
      ),
    );
    assert.ok(rewritten.includes("--- a/apps/web/src/routes/$environmentId.$threadId.tsx\n"));
    assert.ok(rewritten.includes("+++ b/apps/web/src/routes/$environmentId.$threadId.tsx\n"));

    // Dry-run flags missing dependency when command-detail-panel is selected without command-spotlight
    const dryMissingDep = runK3Sync({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
      base: "v0.1.16",
      features: ["command-detail-panel"],
      dryRun: true,
    });
    assert.equal(dryMissingDep.overallStatus, "failed");
    assert.equal(dryMissingDep.exitCode, 1);
    assert.deepEqual(dryMissingDep.selectedFeatures[0].missingDependencies, ["command-spotlight"]);
  });

  it("7. prevents data loss on foreign dist-only dirs, mixed files, fake reports, files/symlinks, concurrent tampering, and restore failure", () => {
    const tmpBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-outdir-guard-"));
    const fakeRepo = NodePath.join(tmpBase, "repo");
    const distSrc = NodePath.join(tmpBase, "src-dist");
    NodeFS.mkdirSync(fakeRepo, { recursive: true });
    NodeFS.mkdirSync(distSrc, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(distSrc, "index.html"), "<!doctype html>new\n", "utf8");

    const validSha = "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff";
    const genuineReport = {
      artifactKind: K3_SYNC_ARTIFACT_KIND,
      schemaVersion: 1,
      upstreamBase: { commit: validSha },
      includedFeatures: [{ id: "project-last-thread" }],
    };

    const seedGenuineArtifact = (dir, markerText) => {
      NodeFS.mkdirSync(NodePath.join(dir, "dist"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "dist", "index.html"), markerText, "utf8");
      NodeFS.writeFileSync(NodePath.join(dir, "combined.patch"), "diff\n", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(dir, "sync-report.json"),
        JSON.stringify(genuineReport),
        "utf8",
      );
    };

    try {
      // 1. Foreign project with only dist/ -> MUST be rejected, original file preserved!
      const foreignDistOnly = NodePath.join(tmpBase, "foreign-dist-only");
      NodeFS.mkdirSync(NodePath.join(foreignDistOnly, "dist"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(foreignDistOnly, "dist", "app.js"), "foreign-app", "utf8");
      assert.throws(
        () => publishArtifactAtomically(foreignDistOnly, fakeRepo, distSrc, genuineReport, ""),
        /does not contain complete k3-sync artifact/i,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(foreignDistOnly, "dist", "app.js"), "utf8"),
        "foreign-app",
      );

      // 2. Genuine sync-report.json MIXED with an unrelated user file -> MUST be rejected, both preserved!
      const mixedDir = NodePath.join(tmpBase, "mixed-dir");
      seedGenuineArtifact(mixedDir, "prev-good-build");
      NodeFS.writeFileSync(NodePath.join(mixedDir, "notes.txt"), "important-user-notes", "utf8");
      assert.throws(
        () => publishArtifactAtomically(mixedDir, fakeRepo, distSrc, genuineReport, ""),
        /unrelated entries.*notes\.txt/i,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(mixedDir, "notes.txt"), "utf8"),
        "important-user-notes",
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(mixedDir, "dist", "index.html"), "utf8"),
        "prev-good-build",
      );

      // 3. Fake/unverified sync-report.json (missing artifactKind) -> MUST be rejected, preserved!
      const fakeReportDir = NodePath.join(tmpBase, "fake-report");
      NodeFS.mkdirSync(NodePath.join(fakeReportDir, "dist"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(fakeReportDir, "dist", "index.html"),
        "other-dist",
        "utf8",
      );
      NodeFS.writeFileSync(NodePath.join(fakeReportDir, "combined.patch"), "other", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(fakeReportDir, "sync-report.json"),
        JSON.stringify({ schemaVersion: 1, other: true }),
        "utf8",
      );
      assert.throws(
        () => publishArtifactAtomically(fakeReportDir, fakeRepo, distSrc, genuineReport, ""),
        /not a verified k3-sync artifact manifest/i,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(fakeReportDir, "dist", "index.html"), "utf8"),
        "other-dist",
      );

      // 4. Regular file at --out-dir -> MUST be rejected, file intact!
      const regularFile = NodePath.join(tmpBase, "important.txt");
      NodeFS.writeFileSync(regularFile, "do-not-delete", "utf8");
      assert.throws(
        () => publishArtifactAtomically(regularFile, fakeRepo, distSrc, genuineReport, ""),
        /real directory \(not a file or symlink\)/i,
      );
      assert.equal(NodeFS.readFileSync(regularFile, "utf8"), "do-not-delete");

      // 5. Symlink (both valid and dangling) at --out-dir -> MUST be rejected, symlink & target intact!
      const targetDir = NodePath.join(tmpBase, "real-target");
      seedGenuineArtifact(targetDir, "target-good");
      const validLink = NodePath.join(tmpBase, "link-to-dir");
      NodeFS.symlinkSync(targetDir, validLink, "dir");
      assert.throws(
        () => publishArtifactAtomically(validLink, fakeRepo, distSrc, genuineReport, ""),
        /real directory \(not a file or symlink\)/i,
      );
      assert.ok(NodeFS.lstatSync(validLink).isSymbolicLink());
      assert.equal(
        NodeFS.readFileSync(NodePath.join(targetDir, "dist", "index.html"), "utf8"),
        "target-good",
      );

      const danglingLink = NodePath.join(tmpBase, "dangling-link");
      NodeFS.symlinkSync(NodePath.join(tmpBase, "nonexistent-target"), danglingLink);
      assert.throws(
        () => publishArtifactAtomically(danglingLink, fakeRepo, distSrc, genuineReport, ""),
        /real directory \(not a file or symlink\)/i,
      );
      assert.ok(NodeFS.lstatSync(danglingLink).isSymbolicLink());

      // 6. Symlink inside outDir (dist is a symlink) -> MUST be rejected!
      const symlinkInsideDir = NodePath.join(tmpBase, "symlink-inside");
      const externalDist = NodePath.join(tmpBase, "external-dist");
      NodeFS.mkdirSync(symlinkInsideDir, { recursive: true });
      NodeFS.mkdirSync(externalDist, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(externalDist, "keep.txt"), "external-keep", "utf8");
      NodeFS.symlinkSync(externalDist, NodePath.join(symlinkInsideDir, "dist"), "dir");
      NodeFS.writeFileSync(NodePath.join(symlinkInsideDir, "combined.patch"), "diff\n", "utf8");
      NodeFS.writeFileSync(
        NodePath.join(symlinkInsideDir, "sync-report.json"),
        JSON.stringify(genuineReport),
        "utf8",
      );
      assert.throws(
        () => publishArtifactAtomically(symlinkInsideDir, fakeRepo, distSrc, genuineReport, ""),
        /dist must be a real directory/i,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(externalDist, "keep.txt"), "utf8"),
        "external-keep",
      );

      // 7. Genuine previous artifact IS safely replaced; if swap fails and restore succeeds, previous artifact stays!
      const goodOut = NodePath.join(tmpBase, "good-out");
      seedGenuineArtifact(goodOut, "previous-verified-build");
      let renameCall = 0;
      assert.throws(() => {
        publishArtifactAtomically(goodOut, fakeRepo, distSrc, genuineReport, "new-patch\n", {
          renameSync(src, dst) {
            renameCall += 1;
            if (renameCall === 2) {
              throw new Error("Simulated EACCES during stage->out swap");
            }
            NodeFS.renameSync(src, dst);
          },
        });
      }, /Simulated EACCES/);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(goodOut, "dist", "index.html"), "utf8"),
        "previous-verified-build",
      );

      // 8. If BOTH swap AND restore fail, error MUST explicitly include prevBackupDir path and backup MUST remain!
      let callCount = 0;
      let capturedBackupPath = null;
      assert.throws(
        () => {
          publishArtifactAtomically(goodOut, fakeRepo, distSrc, genuineReport, "new-patch\n", {
            renameSync(src, dst) {
              callCount += 1;
              if (callCount === 1) {
                capturedBackupPath = dst;
                NodeFS.renameSync(src, dst);
                return;
              }
              throw new Error(`Simulated rename failure #${callCount}`);
            },
          });
        },
        (error) => {
          assert.ok(capturedBackupPath !== null);
          assert.ok(error.message.includes(capturedBackupPath));
          assert.ok(error.message.includes("Previous artifact backup is preserved at:"));
          return true;
        },
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(capturedBackupPath, "dist", "index.html"), "utf8"),
        "previous-verified-build",
      );

      // 9. Concurrent tampering during build: user drops a file into outDir mid-sync -> re-check right before swap rejects & preserves both!
      const repo = createSyntheticRepo();
      try {
        const liveOut = NodePath.join(tmpBase, "live-tamper-out");
        seedGenuineArtifact(liveOut, "prev-artifact-before-tamper");
        const manifestPath = NodePath.join(repo.dir, "tamper-features.json");
        NodeFS.writeFileSync(
          manifestPath,
          JSON.stringify({
            schemaVersion: 1,
            defaultUpstreamBase: { ref: "v0.1.16", commit: repo.v16Sha },
            features: [
              {
                id: "feat-follow",
                name: "Follow",
                branch: "k3/feat-follow",
                originUpstreamSha: repo.v16Sha,
                baseSha: repo.v16Sha,
                pinnedSha: repo.featFollowSha,
                dependsOn: [],
                allowedPaths: ["apps/web/src/components/Sidebar.tsx", "apps/web/src/k3/follow/**"],
                exclusiveMarkers: ["k3/follow"],
                tests: [],
              },
            ],
          }),
        );
        assert.throws(() => {
          runK3Sync({
            repoRoot: repo.dir,
            manifestPath,
            base: "v0.1.16",
            outDir: liveOut,
            _ensureWorktreeDependencies: makeFakeDepsOk(),
            _runFeatureTests: makeFakePassTests(),
            _runCombinedVerification: (wt, features) => {
              // Simulate user creating an unrelated file in outDir while the build is running!
              NodeFS.writeFileSync(
                NodePath.join(liveOut, "mid-build-note.txt"),
                "keep-mid-build",
                "utf8",
              );
              return makeFakePassCombined()(wt, features);
            },
          });
        }, /unrelated entries.*mid-build-note\.txt/i);
        assert.equal(
          NodeFS.readFileSync(NodePath.join(liveOut, "mid-build-note.txt"), "utf8"),
          "keep-mid-build",
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(liveOut, "dist", "index.html"), "utf8"),
          "prev-artifact-before-tamper",
        );
      } finally {
        NodeFS.rmSync(repo.dir, { recursive: true, force: true });
      }
    } finally {
      NodeFS.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("8. v0.1.16 omission-detection regression: 14-feature sync reconstructs k3/v0.1.16 product tree with 0 diffs and detects omitting any of #9/#11/#12/#13", () => {
    const V16_BASE_SHA = "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff";
    const K3_V16_TIP_SHA = "8f4e33e88bce73afcadf3051a7e6fb25926a800a";
    const isNonTestProductFile = (relPath) =>
      !/\/__tests__\//.test(relPath) && !/\.(?:browser\.)?test\.[cm]?[jt]sx?$/.test(relPath);

    const listProductDiffsAgainstTip = (worktreeDir) => {
      const diffOut = runGit(worktreeDir, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--name-only",
        K3_V16_TIP_SHA,
        "--",
        "apps/web/src",
        "packages/client-runtime/src",
        "apps/mobile/src",
      ]);
      return diffOut
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .filter(isNonTestProductFile);
    };

    const tmpOut = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-v16-omission-out-"));
    const outDir = NodePath.join(tmpOut, "bundle");
    let capturedProductDiffs = null;
    try {
      // Positive check: full 14-feature runK3Sync on bare v0.1.16 (Phase 1 isolated + Phase 2 combined + real contamination check)
      const syncRes = runK3Sync({
        repoRoot: DEFAULT_REPO_ROOT,
        base: V16_BASE_SHA,
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: (wt, survivingFeatures) => {
          capturedProductDiffs = listProductDiffsAgainstTip(wt);
          return makeFakePassCombined()(wt, survivingFeatures);
        },
      });
      assert.equal(syncRes.overallStatus, "passed", syncRes.reason || "");
      assert.equal(syncRes.exitCode, 0);
      assert.equal(syncRes.reflected, true);
      assert.equal(syncRes.syncMode, "git-commits");
      assert.equal(syncRes.featureResults.length, 14);
      assert.ok(syncRes.featureResults.every((r) => r.status === "passed"));
      assert.deepEqual(
        capturedProductDiffs,
        [],
        `Expected 0 product code omissions vs k3/v0.1.16 (${K3_V16_TIP_SHA}), found: ${(capturedProductDiffs || []).join(", ")}`,
      );

      // Verify generated v0.1.16 bundle also passes recover.mjs verifyBundleIntegrity!
      const registry = loadTargetsRegistry();
      const verified = verifyBundleIntegrity({
        bundleDir: syncRes.artifact.artifactDir,
        distDir: syncRes.artifact.distDir,
        targetEntry: registry.targets["v0.1.16"],
        appCommit: V16_BASE_SHA,
      });
      assert.equal(verified.verified, true);
      assert.equal(verified.syncReport.includedFeatureIds.length, 14);
      assert.ok(verified.proof !== null);

      // Negative check: omitting any of #9/#11/#12/#13 MUST produce non-zero product file diffs!
      const manifest = loadFeatureManifest(DEFAULT_MANIFEST_PATH);
      const ordered = sortFeaturesTopologically(manifest.features);
      const inspectedMap = new Map();
      for (const f of ordered) {
        const ins = inspectFeatureDiff(DEFAULT_REPO_ROOT, f);
        assert.equal(ins.ok, true, `inspect failed for ${f.id}: ${ins.reason}`);
        inspectedMap.set(f.id, ins);
      }

      const wtParent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-v16-neg-"));
      const wt = NodePath.join(wtParent, "wt");
      try {
        runGit(DEFAULT_REPO_ROOT, ["worktree", "add", "--detach", wt, V16_BASE_SHA]);
        for (const omittedId of [
          "sidebar-scope-header",
          "sidebar-scoped-empty-state",
          "sidebar-empty-inbox-align",
          "spotlight-jk-window-nav",
        ]) {
          runGit(wt, ["reset", "--hard", V16_BASE_SHA]);
          runGit(wt, ["clean", "-fd"]);
          for (const f of ordered) {
            if (f.id === omittedId) continue;
            const applied = applyFeatureToWorktree(
              DEFAULT_REPO_ROOT,
              wt,
              f,
              inspectedMap.get(f.id),
            );
            assert.equal(applied.ok, true, `Failed applying ${f.id} when omitting ${omittedId}`);
            commitAll(wt, `apply ${f.id}`);
          }
          const diffs = listProductDiffsAgainstTip(wt);
          assert.ok(
            diffs.length > 0,
            `Negative check failed: omitting "${omittedId}" must report non-zero product diffs`,
          );
        }
      } finally {
        NodeChildProcess.spawnSync("git", ["worktree", "remove", "--force", wt], {
          cwd: DEFAULT_REPO_ROOT,
        });
        NodeFS.rmSync(wtParent, { recursive: true, force: true });
      }
    } finally {
      NodeFS.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("9. v0.1.18 compat-patches: validates manifest/SHA-256, dry-run, full 14-feature sync -> recover.mjs verifyBundleIntegrity, and tamper fail-closed", () => {
    const V18_BASE_SHA = "54edf6af83e72fefa86c2977afdd762b9075101c";
    const registry = loadTargetsRegistry();
    const v18Target = registry.targets["v0.1.18"];

    // 1. Validate compat manifest schema + all 14 feature IDs & SHA-256 digests
    const compatManifest = loadCompatManifest(V18_COMPAT_MANIFEST_PATH, V18_BASE_SHA);
    assert.equal(compatManifest.mode, "compat-patches");
    assert.equal(compatManifest.features.length, 14);
    assert.deepEqual(
      new Set(compatManifest.features.map((f) => f.id)),
      new Set(v18Target.requiredFeatureIds),
    );
    for (const f of compatManifest.features) {
      const ins = inspectFeatureDiff(DEFAULT_REPO_ROOT, f);
      assert.equal(ins.ok, true, `v0.1.18 compat inspect failed for ${f.id}: ${ins.reason}`);
      assert.equal(ins.patchSha256, f.patchSha256);
    }

    // 2. Real CLI --base v0.1.18 --dry-run --json auto-switches to compat-patches via targets.json
    const cliRes = NodeChildProcess.spawnSync(
      K3_CLI,
      ["sync", "--base", "v0.1.18", "--dry-run", "--json"],
      {
        cwd: DEFAULT_REPO_ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
    const dryPayload = JSON.parse(cliRes.stdout);
    assert.equal(dryPayload.overallStatus, "dry_run_ok");
    assert.equal(dryPayload.syncMode, "compat-patches");
    assert.equal(dryPayload.target, "v0.1.18");
    assert.equal(dryPayload.strict, true);
    assert.equal(dryPayload.selectedFeatures.length, 14);
    assert.ok(dryPayload.selectedFeatures.every((f) => f.valid && f.patchFile && f.patchSha256));

    // 3. Full Phase 1 + Phase 2 apply + real contamination check + MANIFEST.sha256 + proof.json -> verifyBundleIntegrity!
    const tmpBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-v18-compat-"));
    const outDir = NodePath.join(tmpBase, "v18-bundle");
    let capturedTouchedFiles = null;
    try {
      const syncRes = runK3Sync({
        repoRoot: DEFAULT_REPO_ROOT,
        base: "v0.1.18",
        outDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: (wt, survivingFeatures, opts) => {
          capturedTouchedFiles = opts._touchedFiles;
          return makeFakePassCombined()(wt, survivingFeatures);
        },
      });
      assert.equal(syncRes.overallStatus, "passed", syncRes.reason || "");
      assert.equal(syncRes.exitCode, 0);
      assert.equal(syncRes.reflected, true);
      assert.equal(syncRes.syncMode, "compat-patches");
      assert.equal(syncRes.target, "v0.1.18");
      assert.equal(syncRes.featureResults.length, 14);
      assert.ok(
        syncRes.featureResults.every(
          (r) => r.status === "passed" && r.applyMethod === "compat-patch-3way",
        ),
      );
      assert.ok(
        Array.isArray(capturedTouchedFiles) &&
          capturedTouchedFiles.includes("packages/client-runtime/src/state/threadListLayout.ts"),
        "Expected v0.1.18 strict-section-collapse to touch packages/client-runtime/src/state/threadListLayout.ts",
      );
      assert.ok(syncRes.commands.dryRunRecover.includes("k3 recover --bundle"));
      assert.ok(syncRes.commands.applyRecover.includes("k3 recover --bundle"));
      assert.ok(NodeFS.existsSync(syncRes.artifact.manifestPath));
      assert.ok(NodeFS.existsSync(syncRes.artifact.proofPath));

      const verified = verifyBundleIntegrity({
        bundleDir: syncRes.artifact.artifactDir,
        distDir: syncRes.artifact.distDir,
        targetEntry: v18Target,
        appCommit: V18_BASE_SHA,
      });
      assert.equal(verified.verified, true);
      assert.equal(verified.distFileCount, 1);
      assert.equal(verified.syncReport.includedFeatureIds.length, 14);
      assert.ok(verified.proof !== null);
      assert.equal(verified.proof.upstreamCommit, V18_BASE_SHA);
      assert.equal(verified.proof.requiredFeatureCount, 14);

      // 4. Tamper test: mutate 1 byte of a compat .patch file -> runK3Sync MUST fail closed with SHA-256 mismatch!
      const tamperedCompatDir = NodePath.join(tmpBase, "tampered-v18");
      const tamperedPatchesDir = NodePath.join(tamperedCompatDir, "patches");
      NodeFS.mkdirSync(tamperedPatchesDir, { recursive: true });
      const origCompatDir = NodePath.dirname(V18_COMPAT_MANIFEST_PATH);
      NodeFS.copyFileSync(
        V18_COMPAT_MANIFEST_PATH,
        NodePath.join(tamperedCompatDir, "manifest.json"),
      );
      for (const file of NodeFS.readdirSync(NodePath.join(origCompatDir, "patches"))) {
        NodeFS.copyFileSync(
          NodePath.join(origCompatDir, "patches", file),
          NodePath.join(tamperedPatchesDir, file),
        );
      }
      const victimPatch = NodePath.join(tamperedPatchesDir, "sidebar-empty-inbox-align.patch");
      NodeFS.appendFileSync(victimPatch, " ", "utf8");

      const tamperOutDir = NodePath.join(tmpBase, "tamper-out");
      const tamperRes = runK3Sync({
        repoRoot: DEFAULT_REPO_ROOT,
        manifestPath: NodePath.join(tamperedCompatDir, "manifest.json"),
        manifestPathExplicit: true,
        base: "v0.1.18",
        outDir: tamperOutDir,
        _ensureWorktreeDependencies: makeFakeDepsOk(),
        _runFeatureTests: makeFakePassTests(),
        _runCombinedVerification: makeFakePassCombined(),
      });
      assert.equal(tamperRes.overallStatus, "failed");
      assert.equal(tamperRes.exitCode, 1);
      assert.equal(tamperRes.reflected, false);
      assert.equal(NodeFS.existsSync(tamperOutDir), false);
      const victimRes = tamperRes.featureResults.find((r) => r.id === "sidebar-empty-inbox-align");
      assert.equal(victimRes.status, "failed");
      assert.match(victimRes.reason, /SHA-256/);
    } finally {
      NodeFS.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("10. parsePatchTouchedPaths ignores hunk-body ---/+++ lines and supports copy from / copy to headers", () => {
    const patchWithTrickyHunk = [
      "From: someone",
      "--- a/should-be-ignored-preamble.ts",
      "+++ b/also-ignored-preamble.ts",
      "diff --git a/apps/web/src/k3/demo.ts b/apps/web/src/k3/demo.ts",
      "index 1111111..2222222 100644",
      "--- a/apps/web/src/k3/demo.ts",
      "+++ b/apps/web/src/k3/demo.ts",
      "@@ -1,4 +1,4 @@",
      " const keep = 1;",
      "--- a/apps/server/src/fake-deleted-hunk-line.ts",
      "+++ b/apps/server/src/fake-added-hunk-line.ts",
      "-rename from apps/server/src/not-a-header.ts",
      "+copy to apps/server/src/not-a-header-either.ts",
      "diff --git a/apps/web/src/k3/template.ts b/apps/web/src/k3/copied.ts",
      "similarity index 100%",
      "copy from apps/web/src/k3/template.ts",
      "copy to apps/web/src/k3/copied.ts",
      "diff --git a/apps/web/src/k3/icon.bin b/apps/web/src/k3/icon.bin",
      "GIT binary patch",
      "--- a/apps/server/src/fake-binary-body.ts",
      "+++ b/apps/server/src/fake-binary-body.ts",
      "",
    ].join("\n");

    const touched = parsePatchTouchedPaths(patchWithTrickyHunk);
    assert.deepEqual(touched, [
      "apps/web/src/k3/demo.ts",
      "apps/web/src/k3/template.ts",
      "apps/web/src/k3/copied.ts",
      "apps/web/src/k3/icon.bin",
    ]);

    // Copy headers with a path distinct from diff --git or referencing source/dest are captured cleanly
    const copyHeaderOnly = [
      "diff --git a/apps/web/src/k3/a.ts b/apps/web/src/k3/b.ts",
      "copy from apps/web/src/k3/origin.ts",
      "copy to apps/web/src/k3/dest.ts",
      "",
    ].join("\n");
    const copyTouched = parsePatchTouchedPaths(copyHeaderOnly);
    assert.ok(copyTouched.includes("apps/web/src/k3/origin.ts"));
    assert.ok(copyTouched.includes("apps/web/src/k3/dest.ts"));
  });

  it("11. normalizeCodeFormattingTokens protects string/comment literals, preserves ASI newlines, and skips non-JS/TS files like .css", () => {
    // 1. String literals (single, double, template, $-escapes) and comments MUST remain verbatim
    assert.notEqual(
      normalizeCodeFormattingTokens('const msg = "a, b";'),
      normalizeCodeFormattingTokens('const msg = "a,b";'),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("const s = 'a, ]';"),
      normalizeCodeFormattingTokens("const s = 'a]';"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("const t = `a, b`;"),
      normalizeCodeFormattingTokens("const t = `a,b`;"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("// keep, space\nconst x = 1;"),
      normalizeCodeFormattingTokens("// keep,space\nconst x = 1;"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("/* keep, space */ const x = 1;"),
      normalizeCodeFormattingTokens("/* keep,space */ const x = 1;"),
    );
    // Replacer must not corrupt $1 / $& inside protected strings
    assert.ok(normalizeCodeFormattingTokens('const r = "$1 $& , ";').includes('"$1 $& , "'));

    // 2. ASI-sensitive keywords MUST preserve separating line breaks
    assert.notEqual(
      normalizeCodeFormattingTokens("function f() {\n  return\n  x;\n}"),
      normalizeCodeFormattingTokens("function f() {\n  return x;\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("function f() {\n  return\n  (a + b);\n}"),
      normalizeCodeFormattingTokens("function f() {\n  return (a + b);\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("function f() {\n  return /* c */\n  x;\n}"),
      normalizeCodeFormattingTokens("function f() {\n  return /* c */ x;\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("function f() {\n  throw\n  err;\n}"),
      normalizeCodeFormattingTokens("function f() {\n  throw err;\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("outer: for (;;) {\n  break\n  outer;\n}"),
      normalizeCodeFormattingTokens("outer: for (;;) {\n  break outer;\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("outer: for (;;) {\n  continue\n  outer;\n}"),
      normalizeCodeFormattingTokens("outer: for (;;) {\n  continue outer;\n}"),
    );
    assert.notEqual(
      normalizeCodeFormattingTokens("function* g() {\n  yield\n  val;\n}"),
      normalizeCodeFormattingTokens("function* g() {\n  yield val;\n}"),
    );

    // 3. Non-JS/TS files (.css, .json, .md) MUST NEVER use formatting-only equivalence
    assert.equal(
      isFormatOnlyEquivalent(
        "apps/web/src/styles/app.css",
        ".foo [bar] { color: red; }",
        ".foo[bar] { color: red; }",
      ),
      false,
    );
    assert.equal(isFormatOnlyEquivalent("apps/web/package.json", '{ "a": 1 }', '{"a":1}'), false);

    // 4. Genuine import formatting whitespace & trailing-comma differences in .ts/.tsx STILL match
    assert.equal(
      isFormatOnlyEquivalent(
        "apps/web/src/components/Sidebar.tsx",
        'import { alpha, beta } from "./mod";\nexport const x = [1, 2];\n',
        'import {\n  alpha,\n  beta,\n} from "./mod";\nexport const x = [\n  1,\n  2,\n];\n',
      ),
      true,
    );
  });

  it("12. rejects compat patch inside symlinked parent directory escaping compatDir and rejects symlinks inside artifact dist dir", () => {
    const tmpBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "k3-symlink-guard-"));
    try {
      // A. Symlinked parent directory (compatDir/patches -> outsideDir) MUST be rejected fail-closed!
      const compatDir = NodePath.join(tmpBase, "compat");
      const outsideDir = NodePath.join(tmpBase, "outside-patches");
      NodeFS.mkdirSync(compatDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });

      const patchBody = [
        "diff --git a/apps/web/src/k3/escaped.ts b/apps/web/src/k3/escaped.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/apps/web/src/k3/escaped.ts",
        "@@ -0,0 +1 @@",
        "+export const escaped = true;",
        "",
      ].join("\n");
      const outsidePatchFile = NodePath.join(outsideDir, "escaped.patch");
      NodeFS.writeFileSync(outsidePatchFile, patchBody, "utf8");
      const patchSha256 = NodeCrypto.createHash("sha256").update(patchBody, "utf8").digest("hex");

      // Symlink parent dir `patches` -> `outsideDir` so leaf `lstatSync` sees a regular file!
      NodeFS.symlinkSync(outsideDir, NodePath.join(compatDir, "patches"), "dir");

      const feature = {
        id: "escaped-feat",
        name: "Escaped Patch Feature",
        patchFile: "patches/escaped.patch",
        patchSha256,
        allowedPaths: ["apps/web/src/k3/**"],
        tests: [],
        _compatDir: compatDir,
      };

      const verified = resolveVerifiedCompatPatch(feature);
      assert.equal(verified.ok, false);
      assert.match(verified.reason, /compatDir 外へ脱出|シンボリックリンク/);

      const inspected = inspectFeatureDiff(DEFAULT_REPO_ROOT, feature);
      assert.equal(inspected.ok, false);
      assert.equal(inspected.status, "failed");
      assert.match(inspected.reason, /compatDir 外へ脱出|シンボリックリンク/);

      const applyRes = applyFeatureToWorktree(DEFAULT_REPO_ROOT, tmpBase, feature, {
        compatDir,
        patchPath: NodePath.join(compatDir, "patches", "escaped.patch"),
        targetFiles: ["apps/web/src/k3/escaped.ts"],
      });
      assert.equal(applyRes.ok, false);
      assert.equal(applyRes.status, "failed");
      assert.match(applyRes.reason, /compatDir 外へ脱出|シンボリックリンク/);

      // B. Symlink inside distSrcDir passed to publishArtifactAtomically MUST throw explicitly!
      const fakeRepo = NodePath.join(tmpBase, "repo");
      const distSrc = NodePath.join(tmpBase, "dist-with-symlink");
      const externalSecret = NodePath.join(tmpBase, "external-secret.txt");
      const outDir = NodePath.join(tmpBase, "out-artifact");
      NodeFS.mkdirSync(fakeRepo, { recursive: true });
      NodeFS.mkdirSync(distSrc, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(distSrc, "index.html"), "<!doctype html>\n", "utf8");
      NodeFS.writeFileSync(externalSecret, "secret", "utf8");
      NodeFS.symlinkSync(externalSecret, NodePath.join(distSrc, "leak.txt"));

      assert.throws(
        () =>
          publishArtifactAtomically(
            outDir,
            fakeRepo,
            distSrc,
            {
              artifactKind: K3_SYNC_ARTIFACT_KIND,
              schemaVersion: 1,
              upstreamBase: { commit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff" },
              includedFeatures: [],
            },
            "",
          ),
        /Refusing symlink inside artifact dist directory/i,
      );
      assert.equal(NodeFS.existsSync(outDir), false);
    } finally {
      NodeFS.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
