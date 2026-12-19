export {
  buildGroupProjectRefKeys,
  buildThreadSwitchRouteKey,
  findProjectGroupForRef,
  isRefInProjectGroup,
  projectRefKey,
  resolveProjectSwitchTarget,
  threadCandidateKey,
  type ResolveProjectSwitchTargetInput,
} from "./resolver";
export {
  forgetProjectChat,
  getRememberedProjectChat,
  K3_PROJECT_LAST_THREAD_STORAGE_KEY,
  rememberProjectChat,
  resetK3ProjectLastThreadStorage,
} from "./storage";
export type {
  K3ProjectLastThreadCandidate,
  K3ProjectLastThreadDraftRecord,
  K3ProjectLastThreadGroup,
  K3ProjectLastThreadRef,
  K3ProjectSwitchAction,
  K3ProjectSwitchRouteState,
  K3RememberedProjectChat,
} from "./types";
export {
  useK3ProjectLastThreadController,
  useK3ProjectLastThreadSync,
  type K3ProjectLastThreadController,
  type UseK3ProjectLastThreadSyncInput,
} from "./useK3ProjectLastThread";
