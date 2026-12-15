#!/bin/sh
set -u

hook_name=$1
shift
guard_git_dir=$(git rev-parse --path-format=absolute --git-common-dir) || exit $?
guard_hook="$guard_git_dir/git-guard/hooks/$hook_name"
if [ ! -x "$guard_hook" ]; then
  echo '[git-guard] 请先运行 python3 git-guard/git_guard.py install --existing-hooks。' >&2
  exit 1
fi
exec "$guard_hook" "$@"
