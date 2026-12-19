import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { adaptLiveWorkRow, type MessagesTimelineRow } from "./adapter";
import type { K3SpotlightBadge } from "./classifier";
import { formatLiveSpotlightPreview } from "./liveLabel";

const BADGE_CLASS_BY_TYPE: Record<K3SpotlightBadge, string> = {
  AWS: "bg-warning/15 text-warning border-warning/30",
  QUERY: "bg-info/15 text-info border-info/30",
  CMD: "bg-muted text-foreground/80 border-border/70",
  SKILL: "bg-guest/15 text-guest border-guest/30",
  URL: "bg-success/15 text-success border-success/30",
  SEARCH: "bg-info/15 text-info border-info/30",
};

export function k3SpotlightBadgeClassName(badge: K3SpotlightBadge): string {
  return BADGE_CLASS_BY_TYPE[badge];
}

export interface K3LiveCommandDecoratorProps {
  readonly row: Extract<MessagesTimelineRow, { kind: "work-live" }>;
  readonly children: ReactNode;
}

export function K3LiveCommandDecorator({ row, children }: K3LiveCommandDecoratorProps) {
  const preview = formatLiveSpotlightPreview(adaptLiveWorkRow(row));
  const hasPreview = preview !== null;
  const [previewState, setPreviewState] = useState<{
    readonly hadPreview: boolean;
    readonly animate: boolean;
  }>(() => ({ hadPreview: hasPreview, animate: false }));

  let shouldAnimate = previewState.animate;
  if (previewState.hadPreview !== hasPreview) {
    shouldAnimate = hasPreview;
    setPreviewState({ hadPreview: hasPreview, animate: shouldAnimate });
  }

  return (
    <div className="min-w-0">
      {children}
      {preview !== null ? (
        <div
          data-k3-live-spotlight="true"
          data-k3-spotlight-category={preview.category}
          data-k3-fade-in={shouldAnimate ? "true" : undefined}
          className="ms-6 mt-0.5 flex min-w-0 items-center gap-1.5 rounded-md border border-border/50 bg-muted/25 px-2 py-0.5 text-xs transition-colors duration-150 ease-out"
        >
          <span
            className={cn(
              "shrink-0 rounded border px-1 py-px font-mono text-3xs leading-tight font-semibold tracking-wide transition-colors duration-150 ease-out",
              k3SpotlightBadgeClassName(preview.badge),
            )}
          >
            {preview.badge}
          </span>
          <code className="min-w-0 flex-1 truncate font-mono text-2xs leading-snug text-foreground/85">
            {preview.preview}
          </code>
        </div>
      ) : null}
    </div>
  );
}
