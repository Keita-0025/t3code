import { ExternalLinkIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { V2ItemInspector } from "../../components/chat/V2ItemInspector";
import { cn } from "../../lib/utils";
import type { K3SpotlightItem } from "../commandSpotlight/adapter";
import type { K3SpotlightBadge } from "../commandSpotlight/classifier";
import { k3SpotlightBadgeClassName } from "../commandSpotlight/K3LiveCommandDecorator";
import { normalizeSingleLine } from "../commandSpotlight/liveLabel";
import { k3UrlLinks } from "./selection";

export type K3InspectorProps = Omit<ComponentProps<typeof V2ItemInspector>, "projectedItem">;

export function K3BadgeChip({ badge }: { readonly badge: K3SpotlightBadge }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded border px-1 py-px font-mono text-3xs leading-tight font-semibold tracking-wide transition-colors duration-150 ease-out",
        k3SpotlightBadgeClassName(badge),
      )}
    >
      {badge}
    </span>
  );
}

function formatFallbackArgs(item: K3SpotlightItem): string | null {
  if (item.input === undefined || item.input === null) return null;
  if (typeof item.input === "string") {
    const trimmed = item.input.trim();
    if (!trimmed || trimmed === item.rawCommand?.trim() || trimmed === item.commandText?.trim()) {
      return null;
    }
    return trimmed;
  }
  try {
    return JSON.stringify(item.input, null, 2);
  } catch {
    return String(item.input);
  }
}

export function K3SpotlightItemFallbackDetail({ item }: { readonly item: K3SpotlightItem }) {
  const commandText = item.rawCommand ?? item.commandText;
  const argsText = formatFallbackArgs(item);
  const outputText = item.outputText ?? item.detailText;

  return (
    <div className="space-y-1.5 font-mono text-2xs leading-relaxed">
      {commandText ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 px-2 py-1 text-foreground select-text">
          {commandText}
        </pre>
      ) : null}
      {argsText ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/30 px-2 py-1 text-foreground/85 select-text">
          {argsText}
        </pre>
      ) : null}
      {outputText ? (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/20 px-2 py-1 text-muted-foreground select-text">
          {outputText}
        </pre>
      ) : null}
    </div>
  );
}

export function K3SkillDetail({ item }: { readonly item: K3SpotlightItem }) {
  return (
    <>
      <div>{item.skillName ?? normalizeSingleLine(item.summary)}</div>
      {item.skillArgs ? (
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-muted-foreground select-text">
          {item.skillArgs}
        </pre>
      ) : null}
    </>
  );
}

export function K3UrlDetail({
  item,
  inspector,
}: {
  readonly item: K3SpotlightItem;
  readonly inspector: K3InspectorProps;
}) {
  const { safeLinks } = k3UrlLinks(item);
  return (
    <>
      {safeLinks.length > 0 ? (
        <ul className="space-y-1">
          {safeLinks.map((link) => (
            <li key={link.url} className="min-w-0">
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex max-w-full items-center gap-1 font-medium text-foreground transition-colors duration-150 ease-out hover:underline"
              >
                <span className="truncate">{link.title ?? link.url}</span>
                <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
              </a>
              {link.snippet ? (
                <p className="mt-0.5 text-2xs text-muted-foreground">{link.snippet}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {item.projectedItem && safeLinks.length === 0 ? (
        <V2ItemInspector projectedItem={item.projectedItem} {...inspector} />
      ) : null}
      {!item.projectedItem && safeLinks.length === 0 ? (
        <K3SpotlightItemFallbackDetail item={item} />
      ) : null}
    </>
  );
}

export function K3CommandItemDetail({
  item,
  inspector,
}: {
  readonly item: K3SpotlightItem;
  readonly inspector: K3InspectorProps;
}) {
  return (
    <>
      {item.exitCode !== undefined && (!item.projectedItem || item.exitCode === 0) ? (
        <div className="flex items-center gap-1.5">
          <code
            className={cn(
              "rounded px-1.5 py-0.5 font-mono text-3xs font-medium transition-colors duration-150 ease-out",
              item.exitCode === 0
                ? "bg-success/15 text-success"
                : "bg-destructive/15 text-destructive",
            )}
          >
            {`exit ${item.exitCode}`}
          </code>
        </div>
      ) : null}
      {item.projectedItem ? (
        <V2ItemInspector projectedItem={item.projectedItem} {...inspector} />
      ) : (
        <K3SpotlightItemFallbackDetail item={item} />
      )}
    </>
  );
}

export function K3SpotlightDetailBody({
  item,
  inspector,
}: {
  readonly item: K3SpotlightItem;
  readonly inspector: K3InspectorProps;
}) {
  switch (item.category) {
    case "skill":
      return <K3SkillDetail item={item} />;
    case "url":
      return <K3UrlDetail item={item} inspector={inspector} />;
    default:
      return <K3CommandItemDetail item={item} inspector={inspector} />;
  }
}
