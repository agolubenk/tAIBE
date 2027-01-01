#!/usr/bin/env bash
# Цепочка ревью PR: наши модели ai.hrhrm-v2.com → opencode → GLM → Claude (решения владельца 13.11 и 02.12: свои
# модели первыми, у каждой линзы своя модель, по одной в памяти, чат сайта главнее). Один отчёт, коды как у
# glm_pr_review.py.
#
#   infra/ai-council/review_chain.sh <PR> <out.json> [lenses.json] [флаги glm_pr_review.py]
#
# 0. ai.hrhrm-v2.com (--backend owui, owui_client.py): код 0 — готово.
# 1. Иначе opencode с --resume: прошедшие на наших моделях части не повторяются.
# 2. Иначе GLM с --resume <out.json>: прошедшие раньше части не повторяются.
# 3. GLM не закрыл всё — непройденные части (_meta.not_passed) берёт Claude: не больше 2 агентов-линз на PR.
#
# Квота и бюджет GLM живут в .claude/council/council.db хоста. Хост — TAIBE_HOST_ROOT; без неё — repo_root
# продукта по умолчанию из instances/ (эту же базу ведёт ai-council хаба). Скрипт запускается из любой папки.
# REVIEW_CHAIN_FORCE=opencode — начать с opencode (сервис недоступен); =glm — сразу с GLM (проверка Claude: три линзы
# GLM, одна — девиант: lenses/claude-glm3.json, владелец 16.12). Inkling с сервиса — +1 участник с 18.12 (REVIEW_INKLING=0 — без него).
# OPENCODE_REVIEW_MODEL — модель opencode (умолчание в glm_pr_review.py).
# Коды: 0 — все линзы прошли; 1 — запуск; 2 — часть не прошла; 3 — квота или бюджет GLM.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# Без хоста GLM искал базу консилиума в папке слоя, её там нет — код 1 (OPS-56).
if [[ -z "${TAIBE_HOST_ROOT:-}" ]]; then
  TAIBE_HOST_ROOT="$(python3 -I "$here/../../eval/nerve/products.py" get default repo_root)" || {
    echo "review_chain: хост не найден в instances/ — задай TAIBE_HOST_ROOT" >&2
    exit 1
  }
  export TAIBE_HOST_ROOT
fi
pr="${1:?usage: review_chain.sh <PR> <out.json> [lenses.json] [флаги]}"
out="${2:?usage: review_chain.sh <PR> <out.json> [lenses.json] [флаги]}"
shift 2
lenses=()
if [[ $# -gt 0 && "$1" != --* ]]; then
  lenses=("$1")
  shift
fi

review() { # backend model [флаги]
  local backend="$1" model="$2"
  shift 2
  python3 "$here/glm_pr_review.py" "$pr" "$out" "$model" ${lenses[@]+"${lenses[@]}"} --backend "$backend" "$@"
}

# Отчёт прошлого прогона не продолжается: следующее звено берёт только то, что не прошло в этом прогоне.
# OPS-118: --resume (или REVIEW_CHAIN_RESUME=1) сохраняет прошлый отчёт — glm_pr_review продолжит части
# после курсора (_meta.pr и diff_sha сверяются в resume_mismatch; другой diff — все части заново).
chain_resume="${REVIEW_CHAIN_RESUME:-0}"
chain_args=()
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--resume" && ( $# -eq 1 || "${2:0:1}" == "-" ) ]]; then
    chain_resume=1; shift
  else
    chain_args+=("$1"); shift
  fi
done
# shellcheck disable=SC2206
set -- ${chain_args[@]+"${chain_args[@]}"}
[[ "$chain_resume" == 1 ]] || rm -f "$out"

# Владелец 16.12: ещё один участник каждого цикла — Inkling-2-Mini с сервиса ai.hrhrm-v2.com (тот же API, что у
# других моделей, не железо Mac), линза «целостность и цель» (lenses/inkling.json). Тег на сервисе находит
# `owui_client.py find inkling` (INKLING_MODEL — другой тег); модели нет — ход пропущен с причиной. Совещательный:
# свой отчёт <out>.inkling.json, код выхода цепочки не меняет.
extra=("$@")
ink_out="${out%.json}.inkling.json"
[[ "$chain_resume" == 1 ]] || rm -f "$ink_out"
# По умолчанию — с 18.12 21:00 МСК (сброс недели GLM 20:56; решение владельца 16.12), REVIEW_INKLING=0|1 — вручную.
INKLING_FROM=1797616800
inkling() {
  [[ -z "${interrupted:-}" ]] || return 0  # Ctrl+C — не начинать ещё одно ревью
  local on="${REVIEW_INKLING:-}" tag
  if [[ -z "$on" ]]; then on=0; [[ "$(date +%s)" -lt "$INKLING_FROM" ]] || on=1; fi
  [[ "$on" == 1 ]] || return 0
  if ! tag="$(python3 "$here/owui_client.py" find "${INKLING_MODEL:-inkling}")"; then
    echo "review_chain: Inkling — ход пропущен (см. строку выше)" >&2
    return 0
  fi
  python3 "$here/glm_pr_review.py" "$pr" "$ink_out" "$tag" "$here/lenses/inkling.json" --backend owui \
    ${extra[@]+"${extra[@]}"} >&2 || echo "review_chain: Inkling — см. $ink_out" >&2
}
trap 'interrupted=1; exit 130' INT TERM
trap 'rc=$?; inkling; exit $rc' EXIT
if [[ -z "${REVIEW_CHAIN_FORCE:-}" ]]; then
  review owui "lensmap" "$@"
  rc=$?
  if [[ $rc -eq 0 ]]; then
    exit 0
  fi
  echo "review_chain: ai.hrhrm-v2.com код $rc — остаток линз уходит к opencode" >&2
fi

if [[ "${REVIEW_CHAIN_FORCE:-}" != glm ]]; then
  resume=()
  if [[ -s "$out" ]]; then
    resume=(--resume "$out")
  fi
  # OPS-171: модель из окружения могли снять — её нет в `opencode models`. Такой шаг падает на каждом PR, поэтому
  # предупреждаем и берём модель по умолчанию (та же, что в glm_pr_review.py). Список не получен или запрос повис
  # (OPENCODE_MODELS_TIMEOUT, по умолчанию 30 с) — модель как есть: проверка совещательная и цепочку не держит.
  oc_model="${OPENCODE_REVIEW_MODEL:-}"
  oc_default="opencode-go/glm-5.3"
  if [[ -n "$oc_model" ]]; then
    oc_models="$(NO_COLOR=1 python3 -I -c '
import os, subprocess
try:
    r = subprocess.run(["opencode", "models"], capture_output=True, text=True,
                       timeout=float(os.environ.get("OPENCODE_MODELS_TIMEOUT", "30")))
    print(r.stdout.replace("\r", ""), end="")
except (OSError, ValueError, subprocess.TimeoutExpired):
    pass
' 2>/dev/null)"
    if [[ -n "$oc_models" ]] && ! grep -Fxq -- "$oc_model" <<<"$oc_models"; then
      echo "review_chain: модели $oc_model нет в opencode models — беру $oc_default" >&2
      oc_model="$oc_default"
    fi
  fi
  review opencode "$oc_model" ${resume[@]+"${resume[@]}"} "$@"
  rc=$?
  if [[ $rc -eq 0 ]]; then
    exit 0
  fi
  echo "review_chain: opencode код $rc — остаток линз уходит к GLM" >&2
fi

resume=()
if [[ -s "$out" ]]; then
  resume=(--resume "$out")
fi
# Кредиты Coding Plan — до первого вызова: PR, оборванный квотой посередине, тратит кредиты без вердикта (08.12:
# 7 из 19 PR пакета). Квота неизвестна (сеть) или нет модуля кредитов (копия цепочки без слоя) — проверка
# пропускает: она совещательная, остановка по квоте остаётся ошибкой 1308. Журнал start/end — цена PR для `can`.
quota="${GLM_QUOTA_PY:-$here/../../.claude/scripts/glm_quota.py}"
job="pr-${GH_REPO:-$(basename "$PWD")}#$pr"
if [[ -f "$quota" ]]; then
  # Размер диффа — из плана вызовов (--dry-run: только gh, без GLM): цена = ставка на 1000 символов × размер.
  size="$(review glm "" --dry-run "$@" 2>/dev/null | sed -n 's/.*дифф \([0-9][0-9]*\) симв.*/\1/p')"
  size="${size%%$'\n'*}"
  [[ -n "$size" ]] || echo "review_chain: размер диффа не получен из --dry-run — цена PR по медиане журнала" >&2
  # run: одно ревью GLM на Mac за раз (замок), проверка кредитов на свежих числах уже под замком, журнал start/end.
  # GLM_PEAK_OK=0 (пакет review_batch.sh): в час пик не начинать, даже если ревью дождалось замка.
  peak=(--peak-ok)
  [[ "${GLM_PEAK_OK:-1}" == 0 ]] && peak=()
  python3 -I "$quota" run --kind pr ${peak[@]+"${peak[@]}"} --label "$job" ${size:+--size "$size"} -- \
    python3 "$here/glm_pr_review.py" "$pr" "$out" "" ${lenses[@]+"${lenses[@]}"} --backend glm \
    ${resume[@]+"${resume[@]}"} "$@"
  rc=$?
  if [[ $rc -eq 3 && ! -s "$out" ]]; then
    echo "review_chain: ревью GLM не начато (кредиты или занятый GLM) — кредиты не потрачены" >&2
    exit 3
  fi
else
  echo "review_chain: нет $quota — ревью без проверки кредитов GLM" >&2
  review glm "" ${resume[@]+"${resume[@]}"} "$@"
  rc=$?
fi
if [[ $rc -ne 0 ]]; then
  echo "review_chain: GLM код $rc — непройденные части (_meta.not_passed в $out) берёт Claude: не больше 2 агентов-линз на PR" >&2
fi
exit "$rc"
