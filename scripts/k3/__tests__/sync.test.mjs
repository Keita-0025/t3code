import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const assert = NodeAssert;
const { describe, it } = NodeTest;

import { computeFileIntegrity, encodeAsarHeader, runPatchCommand } from "../apply-web-patch.mjs";
import {
  assertSafeGitRef,
  assertSafeOutDir,
  buildDestackedFileTexts,
  classifyCommandOutcome,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_REPO_ROOT,
  ensureWithinDir,
  K3_SYNC_ARTIFACT_KIND,
  loadFeatureManifest,
  publishArtifactAtomically,
  rewriteNoIndexDiffHeaders,
  runK3Sync,
  selectRequestedFeatures,
  sortFeaturesTopologically,
} from "../sync.mjs";

const TEST_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const K3_CLI = NodePath.resolve(TEST_DIR, "..", "k3");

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
  it("1. validates real features.json, topological sorting, and real CLI --dry-run on v0.1.16", () => {
    const manifest = loadFeatureManifest(DEFAULT_MANIFEST_PATH);
    assert.equal(manifest.features.length, 10);
    const ordered = sortFeaturesTopologically(manifest.features);
    const ids = ordered.map((f) => f.id);
    assert.ok(ids.indexOf("command-spotlight") < ids.indexOf("command-detail-panel"));
    assert.ok(ids.indexOf("command-detail-panel") < ids.indexOf("skill-content-panel"));
    assert.ok(ids.indexOf("sidebar-inbox") < ids.indexOf("sidebar-inbox-default-collapsed"));
    assert.ok(
      ids.indexOf("sidebar-inbox-default-collapsed") < ids.indexOf("sidebar-unified-shelves"),
    );
    assert.ok(ids.indexOf("sidebar-unified-shelves") < ids.indexOf("strict-section-collapse"));
    assert.ok(ids.includes("project-last-thread"));
    assert.ok(ids.includes("thread-link-panel"));

    const { selected, disabled } = selectRequestedFeatures(manifest, {
      disable: ["sidebar-inbox"],
    });
    assert.equal(selected.length, 9);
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
    assert.equal(payload.selectedFeatures.length, 10);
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

      // Run 1 against v0.1.17: feat-timeline conflicts -> quarantined, feat-detail -> dependency_held, feat-follow -> passes!
      writeManifest(repo.v16Sha, repo.featTimelineSha);
      const run1 = runK3Sync({
        repoRoot: repo.dir,
        manifestPath,
        base: "v0.1.17",
        outDir,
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
});
