import { RegistryContext } from "@effect/atom-react";
import { sideThreadKindOf, type SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { use, type KeyboardEvent, type MouseEvent } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { isMacPlatform } from "../../lib/utils";
import { rightPanelHostRef } from "../../rightPanelStore";
import { isThreadPoppedOut } from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  applyThreadLinkOpenDecision,
  invalidatePendingThreadLinkClicks,
  openUnloadedThreadLink,
  readSourceParentThreadId,
  resolveThreadLinkOpenDecision,
  type ThreadLinkLineageSubject,
} from "./resolveThreadLinkOpen";

export interface ThreadLinkPanelHandlers {
  readonly onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly onMouseDown?: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly onAuxClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLAnchorElement>) => void;
  readonly onContextMenu?: (event: MouseEvent<HTMLAnchorElement>) => void;
}

export function useThreadLinkPanelTrigger(input: {
  readonly targetRef: ScopedThreadRef;
  readonly shell: ThreadLinkLineageSubject | null;
  readonly panelRef: ScopedThreadRef | null;
}): ThreadLinkPanelHandlers {
  const navigate = useNavigate();
  const router = useRouter();
  const view = useOwnerWindow();
  const registry = use(RegistryContext);
  const trigger = useSideThreadTrigger();

  const { targetRef, shell, panelRef } = input;
  const knownKind = sideThreadKindOf(shell);
  const canResolveInPanel = panelRef !== null && panelRef.environmentId === targetRef.environmentId;

  const navigateToThread = (ref: ScopedThreadRef) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const handleLegacySideChatClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (panelRef !== null) invalidatePendingThreadLinkClicks(panelRef);
    navigateToThread(resolveThreadOpenRoute(targetRef, shell, view !== window));
  };

  if (canResolveInPanel && (knownKind !== null || shell === null)) {
    const inspectSyncEligibility = () => {
      const fromPopout = view !== window;
      const panelHostRef = rightPanelHostRef(panelRef);
      const panelParentThreadId = readSourceParentThreadId(registry, panelRef, null);
      if (shell === null) {
        return {
          mode: "async" as const,
          fromPopout,
          panelHostRef,
          panelParentThreadId,
          canOpenInPanel:
            panelHostRef.environmentId === targetRef.environmentId &&
            panelHostRef.threadId !== targetRef.threadId &&
            !isThreadPoppedOut(panelHostRef),
        };
      }
      const decision = resolveThreadLinkOpenDecision({
        targetRef,
        targetThread: shell,
        panelRef,
        panelHostRef,
        panelParentThreadId,
        intent: "primary",
        fromPopout,
        targetPoppedOut: isThreadPoppedOut(targetRef),
      });
      if (decision.kind === "side-thread") {
        return {
          mode: "side-thread" as const,
          fromPopout,
          panelHostRef,
          panelParentThreadId,
          canOpenInPanel:
            panelHostRef.environmentId === targetRef.environmentId &&
            panelHostRef.threadId !== targetRef.threadId &&
            !isThreadPoppedOut(panelHostRef),
        };
      }
      if (decision.kind === "side-chat-parent") {
        return {
          mode: "legacy-side-chat" as const,
          fromPopout,
          panelHostRef,
          panelParentThreadId,
          canOpenInPanel: false,
        };
      }
      return {
        mode: "native-link" as const,
        fromPopout,
        panelHostRef,
        panelParentThreadId,
        canOpenInPanel: false,
      };
    };

    const open = (intent: SideThreadOpenIntent) => {
      const fromPopout = view !== window;
      if (shell !== null) {
        invalidatePendingThreadLinkClicks(panelRef);
        const decision = resolveThreadLinkOpenDecision({
          targetRef,
          targetThread: shell,
          panelRef,
          panelHostRef: rightPanelHostRef(panelRef),
          panelParentThreadId: readSourceParentThreadId(registry, panelRef, null),
          intent,
          fromPopout,
          targetPoppedOut: isThreadPoppedOut(targetRef),
        });
        applyThreadLinkOpenDecision({
          decision,
          targetRef,
          targetThread: shell,
          panelRef,
          intent,
          fromPopout,
          navigateToThread,
        });
        return;
      }

      const startHref = router.state.location.href;
      void openUnloadedThreadLink({
        registry,
        targetRef,
        panelRef,
        intent,
        fromPopout,
        isLocationUnchanged: () => router.state.location.href === startHref,
        navigateToThread,
      });
    };

    const triggerHandlers = trigger(open, { panel: true });
    if (triggerHandlers.onClick) {
      const mac = isMacPlatform(navigator.platform);
      return {
        onClick: (event) => {
          const state = inspectSyncEligibility();
          if (state.mode === "native-link") {
            invalidatePendingThreadLinkClicks(panelRef);
            return;
          }
          if (state.mode === "legacy-side-chat") {
            handleLegacySideChatClick(event);
            return;
          }
          if (
            event.button !== 0 ||
            event.shiftKey ||
            event.altKey ||
            (mac ? event.ctrlKey : event.metaKey)
          ) {
            return;
          }
          // Until the family read says the link is a side thread, only a plain click is ours.
          if (state.mode === "async" && (event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          triggerHandlers.onClick(event);
        },
        onMouseDown: (event) => {
          const state = inspectSyncEligibility();
          if (state.mode !== "side-thread") return;
          triggerHandlers.onMouseDown?.(event);
        },
        onAuxClick: (event) => {
          const state = inspectSyncEligibility();
          if (state.mode !== "side-thread") return;
          triggerHandlers.onAuxClick?.(event);
        },
        onKeyDown: (event) => {
          const state = inspectSyncEligibility();
          if (state.mode !== "side-thread") return;
          triggerHandlers.onKeyDown?.(event);
        },
        ...(knownKind !== null
          ? {
              onContextMenu: (event: MouseEvent<HTMLAnchorElement>) => {
                const state = inspectSyncEligibility();
                if (state.mode !== "side-thread") return;
                trigger(open, { panel: state.canOpenInPanel }).onContextMenu?.(event);
              },
            }
          : {}),
      };
    }
  }

  if (knownKind === "side-chat") {
    return { onClick: handleLegacySideChatClick };
  }

  return {};
}
