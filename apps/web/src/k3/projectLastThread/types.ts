import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { DraftId } from "../../composerDraftStore";

export interface K3ProjectLastThreadRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface K3ProjectLastThreadGroup {
  readonly projectKey: string;
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly memberProjectRefs: readonly K3ProjectLastThreadRef[];
}

export interface K3ProjectLastThreadCandidate {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
}

export interface K3ProjectLastThreadDraftRecord {
  readonly draftId: DraftId;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly createdAt: string;
  readonly promotedTo?: ScopedThreadRef | null;
  readonly hasUserContent: boolean;
}

export type K3RememberedProjectChat =
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly recordedAt: string;
    }
  | {
      readonly kind: "draft";
      readonly draftId: string;
      readonly environmentId: string;
      readonly projectId: string;
      readonly recordedAt: string;
    };

export type K3ProjectSwitchRouteState =
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
    }
  | {
      readonly kind: "draft";
      readonly draftId: DraftId;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly promotedTo?: ScopedThreadRef | null;
    }
  | {
      readonly kind: "other";
    };

export type K3ProjectSwitchAction =
  | {
      readonly kind: "stay";
      readonly reason: "already-in-project" | "not-single-project" | "project-not-found";
    }
  | {
      readonly kind: "thread";
      readonly threadRef: ScopedThreadRef;
      readonly source: "remembered" | "promoted-draft" | "inbox-top";
    }
  | {
      readonly kind: "draft";
      readonly draftId: DraftId;
      readonly source: "remembered-draft" | "existing-user-draft";
    }
  | {
      readonly kind: "new-draft";
      readonly projectRef: ScopedProjectRef;
      readonly source: "empty-project";
    };
