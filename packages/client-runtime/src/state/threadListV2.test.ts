import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("keeps collapsed Working, Snoozed, and Settled shelves at zero rows even when the selected thread is inside", () => {
    const snoozedOpen = {
      ...previewThreads({
        environmentId: EnvironmentId.make("environment-1"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        now: Date.parse(NOW),
        random: null,
      })[0]!,
    }.thread;
    const snoozed = {
      ...snoozedOpen,
      id: "snoozed-open" as typeof snoozedOpen.id,
      pinnedAt: null,
      settledOverride: null,
      snoozedAt: "2026-06-01T12:00:00.000Z",
      snoozedUntil: "2026-06-03T09:00:00.000Z",
    };
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      snoozed,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];

    for (const selected of [working!, snoozed, settledOpen!]) {
      const layout = buildThreadListV2Items({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        workingShelfEnabled: true,
        isWorking: (thread) => thread.id === working!.id,
        workingShelfExpanded: false,
        snoozedShelfExpanded: false,
        settledShelfExpanded: false,
        selectedThreadKey: `${selected.environmentId}:${selected.id}`,
      });

      expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
        [pinned!.id, "card", true],
        [active!.id, "card", false],
      ]);
      expect(layout).toMatchObject({
        workingCount: 1,
        workingShelfHeaderIndex: 2,
        snoozedCount: 1,
        snoozedShelfHeaderIndex: 2,
        settledCount: 2,
        settledShelfHeaderIndex: 2,
      });

      const rows = buildThreadListV2ListItems({
        ...layout,
        pendingTasks: [],
        workingShelfExpanded: false,
        snoozedShelfExpanded: false,
        settledShelfExpanded: false,
      });
      expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual(
        [pinned!.id, active!.id, "v2-working-shelf", "v2-snoozed-shelf", "v2-settled-shelf"],
      );
    }

    const expanded = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });
    expect(expanded.items.map((item) => item.thread.id)).toEqual([
      pinned!.id,
      active!.id,
      working!.id,
      snoozed.id,
      settledOpen!.id,
      settledOther!.id,
    ]);
  });

  it("keeps collapsed project folders at zero rows and full hiddenCount even when the selected thread is inside", () => {
    const folderKey = `${active!.environmentId}:${active!.projectId}`;
    const threads = [active!, { ...working!, projectId: active!.projectId }];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${active!.environmentId}:${active!.id}`,
      projectFolders: {
        groups: [
          {
            key: folderKey,
            memberProjectRefs: [
              { environmentId: active!.environmentId, projectId: active!.projectId },
            ],
            keepEmpty: true,
          },
        ],
        collapsedKeys: new Set([folderKey]),
        showAllKeys: new Set(),
      },
    });

    expect(layout.items).toEqual([]);
    expect(layout.projectFolders).toMatchObject([
      {
        key: folderKey,
        collapsed: true,
        rowCount: 0,
        hiddenCount: 2,
        canShowLess: false,
      },
    ]);
  });
});
