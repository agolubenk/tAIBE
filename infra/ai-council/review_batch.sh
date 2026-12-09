#!/bin/bash
# Пакет ревью PR на GLM Coding Plan: по одному PR, вердикты линз — комментариями в PR (review_post.py).
# usage: review_batch.sh <папка репозитория> <owner/repo> <out dir> PR...
# Перед каждым PR — glm_quota.py can --kind pr: не хватает кредитов окна 5 ч или час пик Z.AI — пакет
# останавливается до начала PR (ничего не потрачено), строка с причиной и временем сброса — в <out>/summary.txt.
# Пересобрать хвост: тот же вызов с PR, которых нет в summary.txt со словом posted.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
layer="$(cd "$here/../.." && pwd)"
dir="${1:?usage: review_batch.sh <repo dir> <owner/repo> <out dir> PR...}"
repo="${2:?usage}"
out="${3:?usage}"
shift 3
mkdir -p "$out"
for pr in "$@"; do
  if ! why=$(python3 -I "$layer/.claude/scripts/glm_quota.py" can --kind pr 2>&1); then
    echo "$(date +%H:%M) стоп перед $repo#$pr: $why" >> "$out/summary.txt"
    break
  fi
  head=$(gh pr view "$pr" -R "$repo" --json headRefOid --jq .headRefOid 2>/dev/null) || {
    echo "$(date +%H:%M) $repo#$pr: gh pr view не прошёл" >> "$out/summary.txt"
    continue
  }
  start=$(date +%s)
  (cd "$dir" && GH_REPO="$repo" REVIEW_CHAIN_FORCE=glm GLM_PEAK_OK=0 "$here/review_chain.sh" "$pr" "$out/$pr.json" \
    --chunk-chars 6000 > "$out/$pr.log" 2>&1)
  rc=$?
  if [[ $rc -eq 3 && ! -s "$out/$pr.json" ]]; then
    echo "$(date +%H:%M) $repo#$pr: не начато — $(tail -1 "$out/$pr.log")" >> "$out/summary.txt"
    break
  fi
  head2=$(gh pr view "$pr" -R "$repo" --json headRefOid --jq .headRefOid 2>/dev/null)
  line=$(python3 -I "$here/review_post.py" "$repo" "$pr" "$head" "$head2" "$out/$pr.json")
  echo "$(date +%H:%M) $(( ($(date +%s) - start) / 60 ))m $line" >> "$out/summary.txt"
  if [[ $rc -eq 3 ]]; then
    echo "$(date +%H:%M) квота GLM на $repo#$pr: стоп" >> "$out/summary.txt"
    break
  fi
done
echo "$(date +%H:%M) пакет закончен" >> "$out/summary.txt"
