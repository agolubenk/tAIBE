#!/usr/bin/env bash
# TB-322 / R-004: the mechanical part of the bi-monthly kaneo upstream check.
# Read-only: never edits this checkout, never pushes anywhere. Clones a
# blobless mirror into the scratch dir and reports the fork base version
# (boards/package.json), the newest upstream tag, the release span, the commit
# and line delta, and the collision surface — files both sides changed.
# Usage: boards/tools/kaneo-upstream-check.sh [scratch-dir]
set -euo pipefail

boards="$(cd "$(dirname "$0")/.." && pwd)"
scratch="${1:-${TMPDIR:-/tmp}/kaneo-upstream-check}"
mirror="$scratch/upstream.git"
base="$(sed -n 's/^[[:space:]]*"version": "\([^"]*\)".*/\1/p' "$boards/package.json" | head -1)"
[ -n "$base" ] || {
  echo "no version in $boards/package.json" >&2
  exit 1
}

mkdir -p "$scratch"
if [ ! -d "$mirror" ]; then
  git clone --quiet --bare --filter=blob:none https://github.com/usekaneo/kaneo.git "$mirror"
fi
git -C "$mirror" fetch --quiet --tags origin
latest="$(git -C "$mirror" tag -l 'v*' | sort -V | tail -1)"
base_tag="v$base"
git -C "$mirror" rev-parse -q --verify "refs/tags/$base_tag" >/dev/null || base_tag="$base"

echo "base $base · latest $latest"
[ "$base_tag" != "$latest" ] || {
  echo "upstream has no newer tag"
  exit 0
}
git -C "$mirror" log -1 --format='base released %ad' --date=short "$base_tag"
git -C "$mirror" log -1 --format='latest released %ad' --date=short "$latest"
echo "commits $(git -C "$mirror" log --oneline --no-merges "$base_tag..$latest" | wc -l | tr -d ' ') (feat $(git -C "$mirror" log --format='%s' --no-merges "$base_tag..$latest" | grep -c '^feat') · fix $(git -C "$mirror" log --format='%s' --no-merges "$base_tag..$latest" | grep -c '^fix'))"
git -C "$mirror" diff --shortstat "$base_tag" "$latest"

base_dir="$scratch/base-$base"
if [ ! -d "$base_dir" ]; then
  mkdir -p "$base_dir"
  git -C "$mirror" archive "$base_tag" | tar -x -C "$base_dir"
fi

python3 - "$boards" "$base_dir" "$mirror" "$base_tag" "$latest" <<'PY'
import os
import subprocess
import sys

boards, base_dir, mirror, base, latest = sys.argv[1:6]
skip = {"node_modules", ".git", ".turbo", "dist"}


def walk(root):
    out = set()
    for top, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in skip]
        for name in files:
            out.add(os.path.relpath(os.path.join(top, name), root))
    return out


ours = walk(boards)
base_files = walk(base_dir)
changed = set()
for rel in ours & base_files:
    with open(os.path.join(boards, rel), "rb") as a, open(os.path.join(base_dir, rel), "rb") as b:
        if a.read() != b.read():
            changed.add(rel)
only_ours = len(ours - base_files)
only_base = len(base_files - ours)
upstream = set(subprocess.check_output(
    ["git", "-C", mirror, "diff", "--name-only", base, latest], text=True
).split())
both = sorted(changed & upstream)
print(f"fork: {len(changed)} files changed, {only_ours} added, {only_base} gone; upstream: {len(upstream)} files changed")
print(f"collision surface: {len(both)} files changed by both sides")
for rel in both[:10]:
    print(f"  {rel}")
if len(both) > 10:
    print(f"  … ещё {len(both) - 10}")
PY
