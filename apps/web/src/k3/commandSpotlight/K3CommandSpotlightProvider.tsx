import { createContext, useState, type ReactNode } from "react";
import {
  indexSpotlightItemsByRunKey,
  type EnvironmentId,
  type K3SpotlightItem,
  type ThreadId,
  type TimelineEntry,
} from "./adapter";

export type K3DeferredWorkLoader = (input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workAnchorId: string;
}) => Promise<{ readonly ok: boolean }>;

export interface K3CommandSpotlightContextValue {
  readonly threadKey: string;
  readonly itemsByRunKey: ReadonlyMap<string, ReadonlyArray<K3SpotlightItem>>;
  readonly expandedTurnKeys: ReadonlySet<string>;
  readonly expandedItemIds: ReadonlySet<string>;
  readonly loadedDeferredTurnKeys: ReadonlySet<string>;
  readonly activeNavTurnKey: string | null;
  readonly setTurnExpanded: (turnKey: string, expanded: boolean) => void;
  readonly toggleTurn: (turnKey: string) => void;
  readonly toggleItem: (itemId: string) => void;
  readonly setActiveNavTurnKey: (turnKey: string | null) => void;
  readonly markDeferredLoaded: (turnKey: string, expectedThreadKey?: string) => void;
  readonly loadDeferredWork?: K3DeferredWorkLoader | undefined;
}

const EMPTY_MAP: ReadonlyMap<string, ReadonlyArray<K3SpotlightItem>> = new Map();
const EMPTY_SET: ReadonlySet<string> = new Set();
const NOOP = () => {};

export const K3CommandSpotlightCtx = createContext<K3CommandSpotlightContextValue>({
  threadKey: "",
  itemsByRunKey: EMPTY_MAP,
  expandedTurnKeys: EMPTY_SET,
  expandedItemIds: EMPTY_SET,
  loadedDeferredTurnKeys: EMPTY_SET,
  activeNavTurnKey: null,
  setTurnExpanded: NOOP,
  toggleTurn: NOOP,
  toggleItem: NOOP,
  setActiveNavTurnKey: NOOP,
  markDeferredLoaded: NOOP,
});

export interface K3CommandSpotlightProviderProps {
  readonly threadKey?: string | undefined;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly loadDeferredWork?: K3DeferredWorkLoader | undefined;
  readonly children: ReactNode;
}

export function K3CommandSpotlightProvider({
  threadKey = "",
  timelineEntries,
  loadDeferredWork,
  children,
}: K3CommandSpotlightProviderProps) {
  const itemsByRunKey = indexSpotlightItemsByRunKey(timelineEntries);
  const [identity, setIdentity] = useState(threadKey);
  const [expandedTurnKeys, setExpandedTurnKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemIds, setExpandedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeNavTurnKey, setActiveNavTurnKey] = useState<string | null>(null);
  const [loadedDeferred, setLoadedDeferred] = useState<{
    readonly threadKey: string;
    readonly keys: ReadonlySet<string>;
  }>(() => ({ threadKey, keys: new Set() }));

  let paintedExpandedTurnKeys = expandedTurnKeys;
  let paintedExpandedItemIds = expandedItemIds;
  let paintedLoadedDeferredTurnKeys = loadedDeferred.keys;
  let paintedActiveNavTurnKey = activeNavTurnKey;

  if (identity !== threadKey) {
    setIdentity(threadKey);
    paintedExpandedTurnKeys = EMPTY_SET;
    paintedExpandedItemIds = EMPTY_SET;
    paintedLoadedDeferredTurnKeys = EMPTY_SET;
    paintedActiveNavTurnKey = null;
    setExpandedTurnKeys(new Set());
    setExpandedItemIds(new Set());
    setActiveNavTurnKey(null);
    setLoadedDeferred({ threadKey, keys: new Set() });
  }

  const setTurnExpanded = (turnKey: string, expanded: boolean) => {
    setExpandedTurnKeys((previous) => {
      if (previous.has(turnKey) === expanded) return previous;
      const next = new Set(previous);
      if (expanded) next.add(turnKey);
      else next.delete(turnKey);
      return next;
    });
  };

  const toggleTurn = (turnKey: string) => {
    setExpandedTurnKeys((previous) => {
      const next = new Set(previous);
      if (next.has(turnKey)) next.delete(turnKey);
      else next.add(turnKey);
      return next;
    });
  };

  const toggleItem = (itemId: string) => {
    setExpandedItemIds((previous) => {
      const next = new Set(previous);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const markDeferredLoaded = (turnKey: string, expectedThreadKey?: string) => {
    setLoadedDeferred((previous) => {
      if (expectedThreadKey !== undefined && expectedThreadKey !== previous.threadKey) {
        return previous;
      }
      if (previous.keys.has(turnKey)) return previous;
      const next = new Set(previous.keys);
      next.add(turnKey);
      return { threadKey: previous.threadKey, keys: next };
    });
  };

  const value: K3CommandSpotlightContextValue = {
    threadKey,
    itemsByRunKey,
    expandedTurnKeys: paintedExpandedTurnKeys,
    expandedItemIds: paintedExpandedItemIds,
    loadedDeferredTurnKeys: paintedLoadedDeferredTurnKeys,
    activeNavTurnKey: paintedActiveNavTurnKey,
    setTurnExpanded,
    toggleTurn,
    toggleItem,
    setActiveNavTurnKey,
    markDeferredLoaded,
    loadDeferredWork,
  };

  return <K3CommandSpotlightCtx value={value}>{children}</K3CommandSpotlightCtx>;
}
