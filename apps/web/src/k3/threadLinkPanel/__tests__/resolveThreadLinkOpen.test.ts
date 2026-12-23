import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadLinkOpenDecision,
  type ThreadLinkLineageSubject,
} from "../resolveThreadLinkOpen";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PARENT = scopeThreadRef(ENV_A, ThreadId.make("parent"));
const OTHER = scopeThreadRef(ENV_A, ThreadId.make("other"));
const SUB_1 = scopeThreadRef(ENV_A, ThreadId.make("sub-1"));
const SIDE_1 = scopeThreadRef(ENV_A, ThreadId.make("side-1"));
const REMOTE_SUB = scopeThreadRef(ENV_B, ThreadId.make("remote-sub"));

function lineageOf(input: {
  parentThreadId?: ThreadId | null;
  rootThreadId?: ThreadId;
  relationshipToParent?: "subagent" | null;
  sideChat?: boolean;
  creationSource?: "provider" | "web";
}): ThreadLinkLineageSubject {
  return {
    lineage: {
      rootThreadId: input.rootThreadId ?? input.parentThreadId ?? PARENT.threadId,
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: input.relationshipToParent ?? null,
      ...(input.sideChat ? { sideChat: true } : {}),
    },
    ...(input.creationSource ? { creationSource: input.creationSource } : {}),
  };
}

describe("resolveThreadLinkOpenDecision", () => {
  it("routes subagents and provider-subagents to side-thread when panelRef is in the same environment", () => {
    for (const creationSource of ["web", "provider"] as const) {
      expect(
        resolveThreadLinkOpenDecision({
          targetRef: SUB_1,
          targetThread: lineageOf({
            parentThreadId: PARENT.threadId,
            relationshipToParent: "subagent",
            creationSource,
          }),
          panelRef: PARENT,
          panelHostRef: PARENT,
          panelParentThreadId: null,
          intent: "primary",
          fromPopout: false,
          targetPoppedOut: false,
        }),
      ).toEqual({ kind: "side-thread" });
    }
  });

  it("keeps normal threads and unknown threads on main", () => {
    expect(
      resolveThreadLinkOpenDecision({
        targetRef: OTHER,
        targetThread: lineageOf({}),
        panelRef: PARENT,
        panelHostRef: PARENT,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });

    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SUB_1,
        targetThread: null,
        panelRef: PARENT,
        panelHostRef: PARENT,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });
  });

  it("keeps links to the displayed thread's own parent on main even if parent is a subagent", () => {
    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SUB_1,
        targetThread: lineageOf({
          parentThreadId: PARENT.threadId,
          relationshipToParent: "subagent",
        }),
        panelRef: scopeThreadRef(ENV_A, ThreadId.make("grandchild")),
        panelHostRef: PARENT,
        panelParentThreadId: SUB_1.threadId,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });
  });

  it("keeps cross-environment subagent links and links without panelRef on main", () => {
    expect(
      resolveThreadLinkOpenDecision({
        targetRef: REMOTE_SUB,
        targetThread: lineageOf({
          parentThreadId: ThreadId.make("remote-parent"),
          relationshipToParent: "subagent",
        }),
        panelRef: PARENT,
        panelHostRef: PARENT,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });

    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SUB_1,
        targetThread: lineageOf({
          parentThreadId: PARENT.threadId,
          relationshipToParent: "subagent",
        }),
        panelRef: null,
        panelHostRef: null,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });
  });

  it("opens side chats via side-thread inside their own parent host and preserves side-chat-parent elsewhere", () => {
    const sideChatThread = lineageOf({
      parentThreadId: PARENT.threadId,
      sideChat: true,
    });

    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SIDE_1,
        targetThread: sideChatThread,
        panelRef: PARENT,
        panelHostRef: PARENT,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "side-thread" });

    // From a different thread or without a panel, primary click preserves parent-route behavior.
    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SIDE_1,
        targetThread: sideChatThread,
        panelRef: OTHER,
        panelHostRef: OTHER,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "side-chat-parent" });

    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SIDE_1,
        targetThread: sideChatThread,
        panelRef: OTHER,
        panelHostRef: OTHER,
        panelParentThreadId: null,
        intent: "alternate",
        fromPopout: false,
        targetPoppedOut: false,
      }),
    ).toEqual({ kind: "main" });

    // From a pop-out targeting a popped-out side chat, preserve resolveThreadOpenRoute behavior.
    expect(
      resolveThreadLinkOpenDecision({
        targetRef: SIDE_1,
        targetThread: sideChatThread,
        panelRef: PARENT,
        panelHostRef: PARENT,
        panelParentThreadId: null,
        intent: "primary",
        fromPopout: true,
        targetPoppedOut: true,
      }),
    ).toEqual({ kind: "side-chat-parent" });
  });
});
