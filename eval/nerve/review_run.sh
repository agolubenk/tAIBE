#!/bin/bash
# TB-172 (S23-6): один прогон ИИ-ревью по кнопке. Запускает Нерв (review_wire.py), отдельной сессией процессов.
# usage: review_run.sh <папка репозитория> <owner/repo> <out dir> <PR>
# 1. review_batch.sh — цепочка линз на GLM, вердикты — комментариями PR.
# 2. Вердиктов нет (квота GLM, сбой) — комментарий с причиной без текста журнала.
# 3. Метка review-requested снимается всегда: кнопка на досках снова доступна, вебхук пишет время готовности.
#    Не снялась — через 5 мин её снимет Нерв (review_wire._release).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
layer="$(cd "$here/../.." && pwd)"
dir="${1:?usage: review_run.sh <repo dir> <owner/repo> <out dir> <PR>}"
repo="${2:?usage}"
out="${3:?usage}"
pr="${4:?usage}"
label="review-requested"

bash "$layer/infra/ai-council/review_batch.sh" "$dir" "$repo" "$out" "$pr"
# review_post.py: «<repo>#<PR> <head>: posted …» или «partial <линзы>»; «partial -» — ничего не выложено.
if ! grep -Eq "#$pr [0-9a-f]{1,9}: (posted|partial [^-])" "$out/summary.txt" 2>/dev/null; then
  if grep -q "стоп\|квота" "$out/summary.txt" 2>/dev/null; then
    why="квота GLM на 5 часов исчерпана или час пик — нажмите кнопку позже"
  else
    why="прогон не дал вердиктов — нажмите кнопку ещё раз"
  fi
  gh pr comment "$pr" --repo "$repo" --body "ИИ-ревью по кнопке не выполнено: $why. Метка снята."
fi
gh pr edit "$pr" --repo "$repo" --remove-label "$label"
