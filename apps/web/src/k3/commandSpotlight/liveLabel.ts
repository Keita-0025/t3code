import {
  classifySpotlightCandidate,
  type K3RawSpotlightCandidate,
  type K3SpotlightBadge,
  type K3SpotlightCategory,
} from "./classifier";

export interface K3LiveSpotlightPreview {
  readonly category: K3SpotlightCategory;
  readonly badge: K3SpotlightBadge;
  readonly preview: string;
}

export function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

export function truncatePreviewText(text: string, maxLength: number): string {
  const normalized = normalizeSingleLine(text);
  if (maxLength <= 0) return "";
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return "…";
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function formatLiveSpotlightPreview(
  candidate: K3RawSpotlightCandidate | null | undefined,
  maxLength = 96,
): K3LiveSpotlightPreview | null {
  if (!candidate) return null;
  const classified = classifySpotlightCandidate(candidate);
  if (!classified) return null;

  let rawPreview: string;
  switch (classified.category) {
    case "aws":
    case "cmd":
      rawPreview = classified.commandText ?? classified.summary;
      break;
    case "skill":
      rawPreview = classified.skillArgs
        ? `${classified.skillName ?? classified.summary} ${classified.skillArgs}`
        : (classified.skillName ?? classified.summary);
      break;
    case "query":
      if (classified.commandText) {
        rawPreview = classified.commandText;
      } else if (classified.toolName && classified.queryText) {
        rawPreview = classified.queryText.startsWith(classified.toolName)
          ? classified.queryText
          : `${classified.toolName}: ${classified.queryText}`;
      } else {
        rawPreview = classified.queryText ?? classified.toolName ?? classified.summary;
      }
      break;
    case "url":
      rawPreview = classified.queryText ?? classified.links[0]?.url ?? classified.summary;
      break;
  }

  const preview = truncatePreviewText(rawPreview, maxLength);
  if (!preview) return null;

  return {
    category: classified.category,
    badge: classified.badge,
    preview,
  };
}
