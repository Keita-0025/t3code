import type { EnvironmentId } from "@t3tools/contracts";
import { TerminalIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { normalizeSingleLine } from "../commandSpotlight/liveLabel";
import { useLiveK3SpotlightItem } from "./liveItem";
import { K3BadgeChip, K3SpotlightDetailBody } from "./K3SpotlightDetailBody";
import type { K3CommandDetailSurface } from "./surface";

export function k3CommandDetailTitle(): string {
  return "コマンド詳細";
}

export function K3CommandDetailTabIcon() {
  return <TerminalIcon className="size-3 shrink-0" />;
}

export function K3CommandDetailPanel({
  surface,
  workspaceRoot,
}: {
  readonly surface: K3CommandDetailSurface;
  readonly workspaceRoot: string | undefined;
}) {
  const item = useLiveK3SpotlightItem(surface);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const surfaceKey = `${surface.environmentId}\0${surface.threadId}\0${surface.itemId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets scroll offset of the reused detail container when switching to a different command item
  useLayoutEffect(() => {
    if (surfaceKey && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [surfaceKey]);

  return (
    <div
      ref={scrollContainerRef}
      data-k3-command-detail={surface.itemId}
      className="h-full min-h-0 overflow-auto p-3 text-xs"
    >
      <div key={surfaceKey} data-k3-fade-in="true" className="space-y-2">
        {item === null ? (
          <p className="text-muted-foreground">
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- K3 Japanese command detail label */}
            この項目は読み込まれていません。チャットで選び直してください。
          </p>
        ) : (
          <>
            <div className="flex items-center gap-1.5">
              <K3BadgeChip badge={item.badge} />
              <code className="min-w-0 flex-1 break-words font-mono text-2xs text-foreground/90">
                {normalizeSingleLine(item.summary)}
              </code>
              {item.exitCode !== undefined && item.exitCode !== 0 ? (
                <code className="shrink-0 rounded bg-destructive/15 px-1 py-px font-mono text-3xs text-destructive transition-colors duration-150 ease-out">
                  {`exit ${item.exitCode}`}
                </code>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <K3SpotlightDetailBody
                item={item}
                inspector={{
                  environmentId: surface.environmentId as EnvironmentId,
                  cwd: workspaceRoot,
                  workspaceRoot,
                }}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
