import { type CSSProperties, memo } from "react";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { BotIcon } from "lucide-react";

import {
  ProviderInstanceIcon,
  providerTextColor,
} from "../../components/chat/ProviderInstanceIcon";
import type { SidebarProviderEntry } from "../../components/sidebar/SidebarThreadRow";
import { shouldShowInstanceBadge } from "../../providerInstances";
import { cn } from "~/lib/utils";

export interface K3ProviderAvatarProps {
  readonly providerInstanceId: string | null | undefined;
  readonly providerEntryByInstanceId?: ReadonlyMap<string, SidebarProviderEntry> | undefined;
}

export function resolveK3AccountInitials(
  entry: SidebarProviderEntry | null,
  allEntries: ReadonlyMap<string, SidebarProviderEntry> | undefined,
): string | null {
  if (entry === null) return null;
  const trimmedName = entry.displayName.trim();
  if (trimmedName.length === 0) return null;
  const defaultKindLabel = PROVIDER_DISPLAY_NAMES[entry.driverKind];
  const hasCustomAccountName =
    defaultKindLabel === undefined || trimmedName.toLowerCase() !== defaultKindLabel.toLowerCase();
  const hasMultipleOrAccented =
    allEntries !== undefined && shouldShowInstanceBadge(entry, allEntries.values());
  if (!hasCustomAccountName && !hasMultipleOrAccented) return null;
  const initials = providerInstanceInitials(trimmedName);
  return initials.length > 0 ? initials : null;
}

export const K3ProviderAvatar = memo(function K3ProviderAvatar(props: K3ProviderAvatarProps) {
  const entry =
    props.providerInstanceId != null && props.providerEntryByInstanceId !== undefined
      ? (props.providerEntryByInstanceId.get(props.providerInstanceId) ?? null)
      : null;
  const initials = resolveK3AccountInitials(entry, props.providerEntryByInstanceId);
  const accentColor = entry ? normalizeProviderAccentColor(entry.accentColor) : undefined;
  const badgeStyle = accentColor
    ? ({
        "--k3-avatar-badge-bg": accentColor,
        "--k3-avatar-badge-fg": providerAccentForegroundColor(accentColor),
      } as CSSProperties)
    : undefined;
  const logoColor = entry ? providerTextColor(entry.driverKind) : null;

  return (
    <span
      aria-hidden
      data-k3-shelf-part="avatar"
      className="relative inline-flex shrink-0 items-center justify-center rounded-full"
    >
      {entry ? (
        <span
          className={cn("inline-flex items-center justify-center", logoColor?.className)}
          style={logoColor?.style}
        >
          <ProviderInstanceIcon
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            accentColor={entry.accentColor}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            showBadge={false}
            iconClassName="size-[15px]"
          />
        </span>
      ) : (
        <BotIcon className="size-[15px] text-sidebar-muted-foreground opacity-70" />
      )}
      {initials !== null ? (
        <span
          data-k3-shelf-part="avatar-badge"
          data-testid="k3-provider-account-badge"
          data-k3-avatar-accent={accentColor ? "true" : "false"}
          style={badgeStyle}
        >
          {initials}
        </span>
      ) : null}
    </span>
  );
});
