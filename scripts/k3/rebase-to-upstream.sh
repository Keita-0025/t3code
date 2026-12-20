#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./scripts/k3/rebase-to-upstream.sh <upstream-tag-or-ref> [--remote <name>] [--skip-fetch] [--dry-run]

Rebases the current K3 branch onto an upstream tag or ref, verifies that the
diff surface stays strictly confined to K3-isolated paths, and runs K3 tests,
apps/web typecheck, and apps/web production build.

Options:
  --remote <name>   Git remote to fetch from (default: "upstream" if configured, else "origin")
  --skip-fetch      Skip fetching from the remote before resolving the target ref
  --dry-run         Validate preconditions and print planned actions without rebasing or building
  -h, --help        Show this help message
EOF
}

TARGET_REF=""
REMOTE=""
SKIP_FETCH=false
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --remote)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
        echo "Error: --remote requires a remote name." >&2
        exit 1
      fi
      REMOTE="$2"
      shift 2
      ;;
    --skip-fetch)
      SKIP_FETCH=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -*)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -n "$TARGET_REF" ]]; then
        echo "Error: unexpected positional argument: $1" >&2
        usage >&2
        exit 1
      fi
      TARGET_REF="$1"
      shift
      ;;
  esac
done

if [[ -z "$TARGET_REF" ]]; then
  echo "Error: missing required <upstream-tag-or-ref>." >&2
  usage >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [[ -z "$REMOTE" ]]; then
  if git remote get-url upstream >/dev/null 2>&1; then
    REMOTE="upstream"
  else
    REMOTE="origin"
  fi
fi

echo "==> [1/6] Checking git repository state and working tree cleanliness..."
GIT_DIR="$(git rev-parse --git-dir)"
if [[ -d "${GIT_DIR}/rebase-merge" || -d "${GIT_DIR}/rebase-apply" || -f "${GIT_DIR}/MERGE_HEAD" || -f "${GIT_DIR}/CHERRY_PICK_HEAD" ]]; then
  echo "Error: a git rebase, merge, or cherry-pick is already in progress. Finish or abort it before running this script." >&2
  exit 1
fi

if ! CURRENT_BRANCH_REF="$(git symbolic-ref --quiet HEAD 2>/dev/null)"; then
  echo "Error: HEAD is detached. Check out a K3 branch before rebasing." >&2
  exit 1
fi
CURRENT_BRANCH="${CURRENT_BRANCH_REF#refs/heads/}"

DIRTY_STATUS="$(git status --porcelain)"
if [[ -n "$DIRTY_STATUS" ]]; then
  echo "Error: git working tree is not clean. Commit or stash your changes before rebasing:" >&2
  echo "$DIRTY_STATUS" >&2
  exit 1
fi

echo "==> [2/6] Fetching target ref from remote (${REMOTE})..."
if [[ "$SKIP_FETCH" == true ]]; then
  echo "  Skipped (--skip-fetch)."
else
  if ! git remote get-url "$REMOTE" >/dev/null 2>&1; then
    echo "Error: git remote '${REMOTE}' is not configured." >&2
    exit 1
  fi
  if [[ "$DRY_RUN" == true ]]; then
    echo "  [dry-run] Would run: git fetch --tags ${REMOTE}"
  else
    git fetch --tags "$REMOTE"
    if ! git rev-parse --verify --end-of-options "${TARGET_REF}^{commit}" >/dev/null 2>&1; then
      if [[ "$TARGET_REF" == *:* ]]; then
        echo "Error: invalid target ref '${TARGET_REF}' (refspec with ':' is forbidden)." >&2
        exit 1
      fi
      if [[ "$TARGET_REF" == "${REMOTE}/"* ]]; then
        FETCH_SPEC="${TARGET_REF#"${REMOTE}/"}"
        if [[ -z "$FETCH_SPEC" || "$FETCH_SPEC" == -* ]]; then
          echo "Error: invalid remote tracking branch ref '${TARGET_REF}'." >&2
          exit 1
        fi
        git fetch -- "$REMOTE" "refs/heads/${FETCH_SPEC}:refs/remotes/${REMOTE}/${FETCH_SPEC}"
      else
        if [[ "$TARGET_REF" == -* ]]; then
          echo "Error: invalid target ref '${TARGET_REF}'." >&2
          exit 1
        fi
        git fetch -- "$REMOTE" "$TARGET_REF"
      fi
    fi
  fi
fi

echo "==> [3/6] Resolving target ref and current HEAD..."
HEAD_COMMIT="$(git rev-parse --verify HEAD^{commit})"

if ! TARGET_COMMIT="$(git rev-parse --verify "${TARGET_REF}^{commit}" 2>/dev/null)"; then
  if [[ "$DRY_RUN" == true && "$SKIP_FETCH" == false ]]; then
    echo "  Current branch: ${CURRENT_BRANCH} (${HEAD_COMMIT})"
    echo "  [dry-run] Target ref '${TARGET_REF}' is not yet present locally (would be fetched from '${REMOTE}')."
    echo "  [dry-run] Would rebase ${CURRENT_BRANCH} onto ${TARGET_REF}, verify K3 diff surface, run K3 tests, apps/web typecheck, and apps/web build."
    exit 0
  fi
  echo "Error: could not resolve target ref '${TARGET_REF}' to a commit." >&2
  exit 1
fi

echo "  Current branch: ${CURRENT_BRANCH} (${HEAD_COMMIT})"
echo "  Target ref:     ${TARGET_REF} (${TARGET_COMMIT})"

echo "==> [4/6] Rebasing onto ${TARGET_REF}..."
if [[ "$DRY_RUN" == true ]]; then
  echo "  [dry-run] Would run: git rebase ${TARGET_REF}"
else
  if ! git rebase "$TARGET_REF"; then
    echo "" >&2
    echo "ERROR: git rebase onto '${TARGET_REF}' failed (conflicts or rebase error)." >&2
    echo "To abort the rebase and return cleanly to your previous state, run:" >&2
    echo "  git rebase --abort" >&2
    echo "Or resolve the conflicts, stage the files, and continue with:" >&2
    echo "  git rebase --continue" >&2
    exit 1
  fi
fi

echo "==> [5/6] Verifying upstream diff surface..."
if [[ "$DRY_RUN" == true ]]; then
  if ! MERGE_BASE="$(git merge-base "$TARGET_COMMIT" HEAD 2>/dev/null)"; then
    echo "Error: could not find a common merge-base between '${TARGET_REF}' (${TARGET_COMMIT}) and HEAD (${HEAD_COMMIT})." >&2
    exit 1
  fi
  CHANGED_FILES="$(git -c core.quotePath=false diff --name-only "${MERGE_BASE}..HEAD")"
  echo "  [dry-run] Checking current diff surface against merge-base (${MERGE_BASE})..HEAD:"
else
  CHANGED_FILES="$(git -c core.quotePath=false diff --name-only "${TARGET_COMMIT}..HEAD")"
fi

VIOLATIONS=()
while IFS= read -r file; do
  [[ -z "$file" ]] && continue
  case "$file" in
    "apps/mobile/src/features/threads/threadListV2.ts"|\
    "apps/web/src/components/ComposerPromptEditorTiptap.tsx"|\
    "apps/web/src/components/RightPanelTabs.tsx"|\
    "apps/web/src/components/Sidebar.browser.test.tsx"|\
    "apps/web/src/components/Sidebar.drag.ts"|\
    "apps/web/src/components/Sidebar.logic.ts"|\
    "apps/web/src/components/Sidebar.shiftGuard.ts"|\
    "apps/web/src/components/Sidebar.shortcuts.browser.test.tsx"|\
    "apps/web/src/components/Sidebar.tsx"|\
    "apps/web/src/components/chat/MessagesTimeline.tsx"|\
    "apps/web/src/components/chat/RightPanelSurfaceContent.tsx"|\
    "apps/web/src/components/chat/SkillInlineText.tsx"|\
    "apps/web/src/components/chat/TimelineWorkEntryRow.tsx"|\
    "apps/web/src/components/chat/UserMessageContextChips.tsx"|\
    "apps/web/src/components/sidebar/SidebarThreadGroup.tsx"|\
    "apps/web/src/components/sidebar/routeReveal.ts"|\
    "apps/web/src/reopenClosedView.ts"|\
    "apps/web/src/rightPanelStore.ts"|\
    "packages/client-runtime/src/state/threadList.ts"|\
    "packages/client-runtime/src/state/threadListV2.test.ts"|\
    "packages/client-runtime/src/state/threadListV2.ts"|\
    apps/web/src/k3/*|scripts/k3/*)
      ;;
    *)
      VIOLATIONS+=("$file")
      ;;
  esac
done <<< "$CHANGED_FILES"

if [[ ${#VIOLATIONS[@]} -gt 0 ]]; then
  echo "Error: diff surface violation detected! Files outside allowed K3 paths:" >&2
  for v in "${VIOLATIONS[@]}"; do
    echo "  - $v" >&2
  done
  echo "Allowed paths: apps/web/src/k3/*, scripts/k3/*, and the explicit K3 integration files in apps/web, packages/client-runtime/src/state/threadList*.ts, and apps/mobile/src/features/threads/threadListV2.ts" >&2
  exit 1
fi

echo "  Diff surface OK (all changed files are within allowed K3 paths)."

echo "==> [6/6] Running K3 regression tests, apps/web typecheck, and apps/web production build..."
if [[ "$DRY_RUN" == true ]]; then
  echo "  [dry-run] Would run: pnpm --filter @t3tools/client-runtime exec vp test run src/state/threadListV2.test.ts"
  echo "  [dry-run] Would run: pnpm --filter @t3tools/web exec vp test run src/k3/commandSpotlight/__tests__ src/k3/commandDetail/__tests__ src/k3/projectScopeFollow/__tests__ src/k3/sidebarInbox/__tests__ src/k3/projectLastThread/__tests__"
  echo "  [dry-run] Would run: node --test scripts/k3/__tests__/apply-web-patch.test.mjs scripts/k3/__tests__/sync.test.mjs"
  echo "  [dry-run] Would run: pnpm exec effect-tsgo vp check --no-fmt --no-error-on-unmatched-pattern apps/web"
  echo "  [dry-run] Would run: pnpm --filter @t3tools/web build"
  echo ""
  echo "[dry-run] Complete. No repository changes were made."
  exit 0
fi

if [[ ! -d "apps/web/src/k3/commandSpotlight/__tests__" ]]; then
  echo "Error: K3 commandSpotlight test directory not found: apps/web/src/k3/commandSpotlight/__tests__" >&2
  exit 1
fi

echo "  -> Running client-runtime threadListV2 unit tests..."
pnpm --filter @t3tools/client-runtime exec vp test run src/state/threadListV2.test.ts

echo "  -> Running K3 unit and browser tests..."
K3_TEST_DIRS=("src/k3/commandSpotlight/__tests__" "src/k3/commandDetail/__tests__" "src/k3/sidebarInbox/__tests__")
if [[ -d "apps/web/src/k3/projectScopeFollow/__tests__" ]]; then
  K3_TEST_DIRS+=("src/k3/projectScopeFollow/__tests__")
fi
if [[ -d "apps/web/src/k3/projectLastThread/__tests__" ]]; then
  K3_TEST_DIRS+=("src/k3/projectLastThread/__tests__")
fi
pnpm --filter @t3tools/web exec vp test run "${K3_TEST_DIRS[@]}"

echo "  -> Running K3 script unit tests..."
node --test scripts/k3/__tests__/apply-web-patch.test.mjs scripts/k3/__tests__/sync.test.mjs

echo "  -> Running apps/web typecheck..."
pnpm exec effect-tsgo vp check --no-fmt --no-error-on-unmatched-pattern apps/web

echo "  -> Running apps/web production build..."
pnpm --filter @t3tools/web build

echo ""
echo "All K3 rebase checks and production build passed!"
echo "Next step (verify hot-patch plan before modifying the installed app):"
echo "  node scripts/k3/apply-web-patch.mjs --dry-run"
