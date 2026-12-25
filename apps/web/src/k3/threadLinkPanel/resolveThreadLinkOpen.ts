import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf, type SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import type {
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads";
import { isThreadPoppedOut } from "../../threadPopoutStore";

export type ThreadLinkLineageSubject = Pick<OrchestrationV2ThreadShell, "lineage"> &
  Partial<Pick<OrchestrationV2ThreadShell, "creationSource">>;

export type ThreadLinkOpenDecision =
  | { readonly kind: "side-thread" }
  | { readonly kind: "side-chat-parent" }
  | { readonly kind: "main" };

const FAMILY_READ_TIMEOUT_MS = 5_000;

export function resolveThreadLinkOpenDecision(input: {
  readonly targetRef: ScopedThreadRef;
  readonly targetThread: ThreadLinkLineageSubject | null;
  readonly panelRef: ScopedThreadRef | null;
  readonly panelHostRef: ScopedThreadRef | null;
  readonly panelParentThreadId: ThreadId | null;
  readonly intent: SideThreadOpenIntent;
  readonly fromPopout: boolean;
  readonly targetPoppedOut: boolean;
}): ThreadLinkOpenDecision {
  const sideThreadKind = sideThreadKindOf(input.targetThread);
  if (sideThreadKind === null) {
    return { kind: "main" };
  }

  if (sideThreadKind === "side-chat") {
    const parentThreadId = input.targetThread?.lineage.parentThreadId ?? null;
    const inOwnParentHost =
      input.panelRef !== null &&
      input.panelHostRef !== null &&
      input.panelParentThreadId !== input.targetRef.threadId &&
      input.panelHostRef.environmentId === input.targetRef.environmentId &&
      input.panelHostRef.threadId === parentThreadId &&
      !(input.fromPopout && input.targetPoppedOut);
    if (inOwnParentHost) {
      return { kind: "side-thread" };
    }
    return input.intent === "primary" ? { kind: "side-chat-parent" } : { kind: "main" };
  }

  if (
    input.panelRef === null ||
    input.panelHostRef === null ||
    input.panelParentThreadId === input.targetRef.threadId ||
    input.panelHostRef.environmentId !== input.targetRef.environmentId
  ) {
    return { kind: "main" };
  }

  return { kind: "side-thread" };
}

function readShellForRegistry(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
): ThreadLinkLineageSubject | null {
  const fromApp = readThreadShell(ref);
  if (fromApp !== null) return fromApp;
  if (registry !== appAtomRegistry) {
    return registry.get(environmentThreadShells.threadShellAtom(ref));
  }
  return null;
}

export function readSourceParentThreadId(
  registry: AtomRegistry.AtomRegistry,
  panelRef: ScopedThreadRef,
  family: OrchestrationV2ThreadFamily | null,
): ThreadId | null {
  const fromShell = readShellForRegistry(registry, panelRef);
  if (fromShell !== null) {
    return fromShell.lineage.parentThreadId;
  }
  const fromDetail = registry.get(environmentThreadDetails.quietThreadAtom(panelRef))?.projection
    .thread;
  if (fromDetail !== undefined) {
    return fromDetail.lineage.parentThreadId;
  }
  return (
    family?.threads.find((row) => row.id === panelRef.threadId)?.lineage.parentThreadId ?? null
  );
}

function readThreadFamilyOnClick(
  registry: AtomRegistry.AtomRegistry,
  ref: ScopedThreadRef,
  timeoutMs = FAMILY_READ_TIMEOUT_MS,
): Promise<OrchestrationV2ThreadFamily | null> {
  const atom = threadFamilies.familyAtom(ref.environmentId, ref.threadId);
  if (threadFamilyRead(registry.get(atom)) === "failed") {
    threadFamilies.refresh(registry, ref.environmentId, ref.threadId);
  }
  return Effect.runPromise(
    AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout(`${timeoutMs} millis`),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
  );
}

export function applyThreadLinkOpenDecision(input: {
  readonly decision: ThreadLinkOpenDecision;
  readonly targetRef: ScopedThreadRef;
  readonly targetThread: ThreadLinkLineageSubject | null;
  readonly panelRef: ScopedThreadRef | null;
  readonly intent: SideThreadOpenIntent;
  readonly fromPopout: boolean;
  readonly navigateToThread: (ref: ScopedThreadRef) => void;
}): void {
  if (input.decision.kind === "side-thread" && input.panelRef !== null) {
    openSideThread({
      threadRef: input.targetRef,
      panelRef: input.panelRef,
      intent: input.intent,
      navigate: input.navigateToThread,
    });
    return;
  }
  if (input.decision.kind === "side-chat-parent") {
    input.navigateToThread(
      resolveThreadOpenRoute(input.targetRef, input.targetThread, input.fromPopout),
    );
    return;
  }
  input.navigateToThread(input.targetRef);
}

// Keyed by right-panel host so a newer click (sync or async) in the same panel cancels earlier unloaded lookups.
// Generations come from one counter so a settled entry's deletion never lets a number repeat.
const pendingHostClicks = new Map<string, number>();
let lastClickGeneration = 0;

export function invalidatePendingThreadLinkClicks(panelRef: ScopedThreadRef): void {
  const hostKey = scopedThreadKey(rightPanelHostRef(panelRef));
  if (!pendingHostClicks.has(hostKey)) return;
  pendingHostClicks.set(hostKey, ++lastClickGeneration);
}

export async function openUnloadedThreadLink(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly targetRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef;
  readonly intent: SideThreadOpenIntent;
  readonly fromPopout: boolean;
  readonly isLocationUnchanged: () => boolean;
  readonly navigateToThread: (ref: ScopedThreadRef) => void;
}): Promise<void> {
  const startHostRef = rightPanelHostRef(input.panelRef);
  const startHostKey = scopedThreadKey(startHostRef);
  const startPanelRevision = useRightPanelStore.getState().getUserActionRevision(startHostRef);
  const generation = ++lastClickGeneration;
  pendingHostClicks.set(startHostKey, generation);

  try {
    const family = await readThreadFamilyOnClick(input.registry, input.targetRef);
    const isLatest = pendingHostClicks.get(startHostKey) === generation;
    const currentHostRef = rightPanelHostRef(input.panelRef);
    const hostUnchanged = scopedThreadKey(currentHostRef) === startHostKey;
    const panelUnchanged =
      useRightPanelStore.getState().getUserActionRevision(startHostRef) === startPanelRevision;
    if (!isLatest || !hostUnchanged || !panelUnchanged || !input.isLocationUnchanged()) {
      return;
    }

    const removedAt = input.registry
      .get(environmentShell.stateValueAtom(input.targetRef.environmentId))
      .removedAt.get(input.targetRef.threadId);
    const targetFromFamily =
      family !== null && (removedAt ?? -1) <= family.snapshotSequence
        ? (family.threads.find(
            (row) => row.id === input.targetRef.threadId && row.deletedAt == null,
          ) ?? null)
        : null;
    const targetThread = readShellForRegistry(input.registry, input.targetRef) ?? targetFromFamily;
    const panelParentThreadId = readSourceParentThreadId(input.registry, input.panelRef, family);
    const decision = resolveThreadLinkOpenDecision({
      targetRef: input.targetRef,
      targetThread,
      panelRef: input.panelRef,
      panelHostRef: currentHostRef,
      panelParentThreadId,
      intent: input.intent,
      fromPopout: input.fromPopout,
      targetPoppedOut: isThreadPoppedOut(input.targetRef),
    });
    applyThreadLinkOpenDecision({
      decision,
      targetRef: input.targetRef,
      targetThread,
      panelRef: input.panelRef,
      intent: input.intent,
      fromPopout: input.fromPopout,
      navigateToThread: input.navigateToThread,
    });
  } finally {
    if (pendingHostClicks.get(startHostKey) === generation) {
      pendingHostClicks.delete(startHostKey);
    }
  }
}
