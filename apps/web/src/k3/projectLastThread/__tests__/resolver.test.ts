import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { DraftId } from "../../../composerDraftStore";
import { resolveProjectSwitchTarget, threadCandidateKey } from "../resolver";
import {
  getRememberedProjectChat,
  K3_PROJECT_LAST_THREAD_STORAGE_KEY,
  rememberProjectChat,
  resetK3ProjectLastThreadStorage,
} from "../storage";
import type {
  K3ProjectLastThreadCandidate,
  K3ProjectLastThreadDraftRecord,
  K3ProjectLastThreadGroup,
} from "../types";

const envLocal = EnvironmentId.make("env-local");
const envRemote = EnvironmentId.make("env-remote");

function makeGroup(
  projectKey: string,
  projectId: string,
  environmentId: EnvironmentId = envLocal,
  extraMembers: ReadonlyArray<{ environmentId: EnvironmentId; projectId: ProjectId }> = [],
): K3ProjectLastThreadGroup {
  const id = ProjectId.make(projectId);
  return {
    projectKey,
    id,
    environmentId,
    memberProjectRefs: [{ environmentId, projectId: id }, ...extraMembers],
  };
}

function makeThread(
  id: string,
  projectId: string,
  options?: { environmentId?: EnvironmentId; archivedAt?: string | null },
): K3ProjectLastThreadCandidate {
  return {
    id: ThreadId.make(id),
    environmentId: options?.environmentId ?? envLocal,
    projectId: ProjectId.make(projectId),
    archivedAt: options?.archivedAt ?? null,
  };
}

function makeDraft(
  draftId: string,
  projectId: string,
  options?: {
    environmentId?: EnvironmentId;
    threadId?: string;
    createdAt?: string;
    hasUserContent?: boolean;
    promotedTo?: { environmentId: EnvironmentId; threadId: ThreadId } | null;
  },
): K3ProjectLastThreadDraftRecord {
  return {
    draftId: DraftId.make(draftId),
    threadId: ThreadId.make(options?.threadId ?? `thread-for-${draftId}`),
    environmentId: options?.environmentId ?? envLocal,
    projectId: ProjectId.make(projectId),
    createdAt: options?.createdAt ?? "2026-12-19T00:00:00.000Z",
    promotedTo: options?.promotedTo ?? null,
    hasUserContent: options?.hasUserContent ?? false,
  };
}

afterEach(() => {
  resetK3ProjectLastThreadStorage();
});

describe("resolveProjectSwitchTarget", () => {
  const groupA = makeGroup("proj-a", "project-a");
  const groupB = makeGroup("proj-b", "project-b");
  const groupC = makeGroup("proj-c", "project-c");
  const scopeGroups = [groupA, groupB, groupC] as const;

  const threadA1 = makeThread("t-a1", "project-a");
  const threadA2 = makeThread("t-a2", "project-a");
  const threadB1 = makeThread("t-b1", "project-b");
  const threadB2 = makeThread("t-b2", "project-b");

  it("never navigates for All projects ([]) or multi-project selections", () => {
    const allThreads = [threadA1, threadB1];
    const validThreadKeys = new Set(allThreads.map(threadCandidateKey));

    expect(
      resolveProjectSwitchTarget({
        scopeKeys: [],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA1.id,
          projectId: threadA1.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads,
        validThreadKeys,
        inboxThreads: allThreads,
        drafts: [],
      }),
    ).toEqual({ kind: "stay", reason: "not-single-project" });

    expect(
      resolveProjectSwitchTarget({
        scopeKeys: ["proj-a", "proj-b"],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA1.id,
          projectId: threadA1.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads,
        validThreadKeys,
        inboxThreads: allThreads,
        drafts: [],
      }),
    ).toEqual({ kind: "stay", reason: "not-single-project" });
  });

  it("stays put when the user is already viewing a live thread or draft in the target project", () => {
    const allThreads = [threadA1, threadA2];
    const validThreadKeys = new Set(allThreads.map(threadCandidateKey));
    rememberProjectChat("proj-a", {
      kind: "thread",
      environmentId: envLocal,
      threadId: threadA1.id,
      projectId: threadA1.projectId,
      recordedAt: "2026-12-19T01:00:00.000Z",
    });

    expect(
      resolveProjectSwitchTarget({
        scopeKeys: ["proj-a"],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA2.id,
          projectId: threadA2.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads,
        validThreadKeys,
        inboxThreads: [threadA1, threadA2],
        drafts: [],
      }),
    ).toEqual({ kind: "stay", reason: "already-in-project" });
  });

  it("restores the remembered last thread on single-project switch (A -> B -> A)", () => {
    const allThreads = [threadA1, threadA2, threadB1, threadB2];
    const validThreadKeys = new Set(allThreads.map(threadCandidateKey));

    rememberProjectChat("proj-a", {
      kind: "thread",
      environmentId: envLocal,
      threadId: threadA2.id,
      projectId: threadA2.projectId,
      recordedAt: "2026-12-19T01:00:00.000Z",
    });

    const action = resolveProjectSwitchTarget({
      scopeKeys: ["proj-a"],
      scopeGroups,
      currentRoute: {
        kind: "thread",
        environmentId: envLocal,
        threadId: threadB1.id,
        projectId: threadB1.projectId,
      },
      rememberedByProjectKey: getRememberedProjectChat,
      allThreads,
      validThreadKeys,
      inboxThreads: [threadA1, threadA2],
      drafts: [],
    });

    expect(action).toEqual({
      kind: "thread",
      threadRef: { environmentId: envLocal, threadId: threadA2.id },
      source: "remembered",
    });
  });

  it("falls back to inbox top when the remembered thread is deleted, archived, or settled/hidden", () => {
    const archivedB2 = makeThread("t-b2", "project-b", {
      archivedAt: "2026-12-19T02:00:00.000Z",
    });
    const settledB3 = makeThread("t-b3", "project-b");
    const allThreads = [threadA1, threadB1, archivedB2, settledB3];
    // settledB3 is intentionally excluded from validThreadKeys (settled/snoozed).
    const validThreadKeys = new Set([threadCandidateKey(threadA1), threadCandidateKey(threadB1)]);

    for (const invalidId of ["t-deleted", "t-b2", "t-b3"]) {
      rememberProjectChat("proj-b", {
        kind: "thread",
        environmentId: envLocal,
        threadId: invalidId,
        projectId: "project-b",
        recordedAt: "2026-12-19T02:00:00.000Z",
      });

      const action = resolveProjectSwitchTarget({
        scopeKeys: ["proj-b"],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA1.id,
          projectId: threadA1.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads,
        validThreadKeys,
        inboxThreads: [threadB1],
        drafts: [],
      });

      expect(action).toEqual({
        kind: "thread",
        threadRef: { environmentId: envLocal, threadId: threadB1.id },
        source: "inbox-top",
      });
    }
  });

  it("opens a new draft for an empty project, or preserves an existing user-content draft", () => {
    const allThreads = [threadA1];
    const validThreadKeys = new Set([threadCandidateKey(threadA1)]);

    const emptyAction = resolveProjectSwitchTarget({
      scopeKeys: ["proj-c"],
      scopeGroups,
      currentRoute: {
        kind: "thread",
        environmentId: envLocal,
        threadId: threadA1.id,
        projectId: threadA1.projectId,
      },
      rememberedByProjectKey: getRememberedProjectChat,
      allThreads,
      validThreadKeys,
      inboxThreads: [],
      drafts: [],
    });

    expect(emptyAction).toEqual({
      kind: "new-draft",
      projectRef: { environmentId: envLocal, projectId: ProjectId.make("project-c") },
      source: "empty-project",
    });

    const userDraftC = makeDraft("draft-c-1", "project-c", { hasUserContent: true });
    const preservedAction = resolveProjectSwitchTarget({
      scopeKeys: ["proj-c"],
      scopeGroups,
      currentRoute: {
        kind: "thread",
        environmentId: envLocal,
        threadId: threadA1.id,
        projectId: threadA1.projectId,
      },
      rememberedByProjectKey: getRememberedProjectChat,
      allThreads,
      validThreadKeys,
      inboxThreads: [],
      drafts: [userDraftC],
    });

    expect(preservedAction).toEqual({
      kind: "draft",
      draftId: DraftId.make("draft-c-1"),
      source: "existing-user-draft",
    });
  });

  it("restores a remembered live draft and follows a promoted draft to its server thread", () => {
    const promotedThread = makeThread("t-c-promoted", "project-c");
    const liveDraft = makeDraft("draft-c-live", "project-c", { hasUserContent: true });
    const promotedDraft = makeDraft("draft-c-promoted", "project-c", {
      promotedTo: { environmentId: envLocal, threadId: promotedThread.id },
    });

    rememberProjectChat("proj-c", {
      kind: "draft",
      draftId: liveDraft.draftId,
      environmentId: envLocal,
      projectId: "project-c",
      recordedAt: "2026-12-19T02:00:00.000Z",
    });

    expect(
      resolveProjectSwitchTarget({
        scopeKeys: ["proj-c"],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA1.id,
          projectId: threadA1.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads: [threadA1, promotedThread],
        validThreadKeys: new Set([
          threadCandidateKey(threadA1),
          threadCandidateKey(promotedThread),
        ]),
        inboxThreads: [promotedThread],
        drafts: [liveDraft, promotedDraft],
      }),
    ).toEqual({
      kind: "draft",
      draftId: liveDraft.draftId,
      source: "remembered-draft",
    });

    rememberProjectChat("proj-c", {
      kind: "draft",
      draftId: promotedDraft.draftId,
      environmentId: envLocal,
      projectId: "project-c",
      recordedAt: "2026-12-19T03:00:00.000Z",
    });

    expect(
      resolveProjectSwitchTarget({
        scopeKeys: ["proj-c"],
        scopeGroups,
        currentRoute: {
          kind: "thread",
          environmentId: envLocal,
          threadId: threadA1.id,
          projectId: threadA1.projectId,
        },
        rememberedByProjectKey: getRememberedProjectChat,
        allThreads: [threadA1, promotedThread],
        validThreadKeys: new Set([
          threadCandidateKey(threadA1),
          threadCandidateKey(promotedThread),
        ]),
        inboxThreads: [],
        drafts: [promotedDraft],
      }),
    ).toEqual({
      kind: "thread",
      threadRef: { environmentId: envLocal, threadId: promotedThread.id },
      source: "promoted-draft",
    });
  });

  it("never confuses projects or threads sharing identical IDs across different environments", () => {
    const localSame = makeGroup("env-local:shared", "shared-project", envLocal);
    const remoteSame = makeGroup("env-remote:shared", "shared-project", envRemote);

    const localThread = makeThread("same-thread-id", "shared-project", {
      environmentId: envLocal,
    });
    const remoteThread = makeThread("same-thread-id", "shared-project", {
      environmentId: envRemote,
    });

    // Deliberately poison remoteSame's remembered entry with envLocal's thread.
    rememberProjectChat("env-remote:shared", {
      kind: "thread",
      environmentId: envLocal,
      threadId: "same-thread-id",
      projectId: "shared-project",
      recordedAt: "2026-12-19T03:00:00.000Z",
    });

    const action = resolveProjectSwitchTarget({
      scopeKeys: ["env-remote:shared"],
      scopeGroups: [localSame, remoteSame],
      currentRoute: {
        kind: "thread",
        environmentId: envLocal,
        threadId: localThread.id,
        projectId: localThread.projectId,
      },
      rememberedByProjectKey: getRememberedProjectChat,
      allThreads: [localThread, remoteThread],
      validThreadKeys: new Set([threadCandidateKey(localThread), threadCandidateKey(remoteThread)]),
      // Even if a caller passes mixed inbox threads, resolver filters strictly by environmentId+projectId.
      inboxThreads: [localThread, remoteThread],
      drafts: [],
    });

    expect(action).toEqual({
      kind: "thread",
      threadRef: { environmentId: envRemote, threadId: remoteThread.id },
      source: "inbox-top",
    });
  });

  it("persists and recovers gracefully from corrupted localStorage", () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { localStorage: fakeStorage };
    try {
      fakeStorage.setItem(K3_PROJECT_LAST_THREAD_STORAGE_KEY, "{not-valid-json");
      resetK3ProjectLastThreadStorage();
      expect(getRememberedProjectChat("proj-a")).toBeNull();

      rememberProjectChat("proj-a", {
        kind: "thread",
        environmentId: envLocal,
        threadId: "t-a1",
        projectId: "project-a",
        recordedAt: "2026-12-19T03:00:00.000Z",
      });
      expect(getRememberedProjectChat("proj-a")?.kind).toBe("thread");
      expect(backing.get(K3_PROJECT_LAST_THREAD_STORAGE_KEY)).toContain("t-a1");
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previousWindow;
      }
    }
  });
});
