#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: scripts/referee-exec.sh <doctor|verify-fast|verify-gate|calibrate> [args...]" >&2
  exit 2
fi

CMD="$1"
shift
case "$CMD" in
  doctor|verify-fast|verify-gate|calibrate) ;;
  *)
    echo "referee-exec: unsupported command '$CMD'" >&2
    exit 2
    ;;
esac

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
REF_DIR="$REPO_ROOT/.referee"

# Invariant 1: Worktree fallback via git common dir when .referee/.git is missing.
if [[ ! -e "$REF_DIR/.git" ]]; then
  COMMON_DIR="$(git -C "$REPO_ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
  if [[ -n "$COMMON_DIR" ]]; then
    MAIN_ROOT="$(cd "$REPO_ROOT" && cd "$COMMON_DIR/.." && pwd -P)"
    if [[ -e "$MAIN_ROOT/.referee/.git" ]]; then
      REF_DIR="$MAIN_ROOT/.referee"
    fi
  fi
fi

if [[ ! -e "$REF_DIR/.git" ]]; then
  echo "referee-exec: .referee submodule is not initialized (run: git submodule update --init .referee)" >&2
  exit 2
fi

# Invariant 2: Reject dirty working tree or untracked files in .referee.
DIRTY="$(git -C "$REF_DIR" status --porcelain --untracked-files=all)"
if [[ -n "$DIRTY" ]]; then
  echo "referee-exec: REFUSED — .referee has uncommitted or untracked changes:" >&2
  echo "$DIRTY" >&2
  exit 2
fi

# Invariant 3: Reject skip-worktree (S) or assume-unchanged ([a-z]) flags in .referee.
FLAGS="$(git -C "$REF_DIR" ls-files -v | awk '/^[a-zS] / {print $0; exit 0}')"
if [[ -n "$FLAGS" ]]; then
  echo "referee-exec: REFUSED — .referee has skip-worktree or assume-unchanged index flags:" >&2
  echo "$FLAGS" >&2
  exit 2
fi

# Invariant 4: Reject HEAD gitlink SHA drift between repo HEAD:.referee and checked-out .referee HEAD.
PINNED_SHA="$({ git -C "$REPO_ROOT" ls-tree HEAD .referee 2>/dev/null || true; } | awk '{print $3}')"
if [[ -z "$PINNED_SHA" ]]; then
  echo "referee-exec: REFUSED — cannot resolve HEAD:.referee gitlink (create the initial commit first)" >&2
  exit 2
fi
ACTUAL_SHA="$(git -C "$REF_DIR" rev-parse HEAD)"
if [[ "$PINNED_SHA" != "$ACTUAL_SHA" ]]; then
  echo "referee-exec: REFUSED — .referee HEAD ($ACTUAL_SHA) drifts from HEAD:.referee ($PINNED_SHA)" >&2
  exit 2
fi

# Invariant 5: Disable Node compile cache and forward --repo-root read-only.
export NODE_DISABLE_COMPILE_CACHE=1
exec "$REF_DIR/bin/$CMD" --repo-root "$REPO_ROOT" "$@"
