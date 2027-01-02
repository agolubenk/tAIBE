#!/usr/bin/env bash
# PreToolUse (Bash, matcher Bash без `if`): два гейта worktree в одном процессе.
#   deps  — гейт в linked worktree без своих зависимостей (IDEA-45, SE-124): блок с командой починки.
#   limit — `git worktree add` сверх предела worktree продукта (OPS-52, решение владельца 13.11: не больше 10
#           на продукт; до 20.11 — предупреждение, режим и подсчёт — eval/tools/wt_gc.py check-limit).
# if-паттерны в settings.json префиксные по строке команды и не ловили `cd X && git worktree add`, env-формы
# и bare-запуск `tsc`/`vitest`, поэтому хук зовётся на любой Bash. Чтобы цена этого не платилась на каждом
# `ls`/`git status`: вход читается один раз, до jq — дешёвый отбор по тексту (regex по сырому payload),
# команда разбирается один раз и отдаётся обеим проверкам. В основном checkout и вне работы — молчит.
# Обход одной команды: WT_DEPS_CHECK=0 / WT_LIMIT_CHECK=0 в её начале; для всей сессии — те же переменные в
# окружении claude. Режим (для тестов и прямых вызовов): `pre-tool-use-wt.sh deps|limit`, без аргумента — оба.
# Fail-open: любой сбой самого хука — exit 0.
mode="${1:-both}"
input=""
IFS= read -r -d '' input
[ "${WT_DEPS_CHECK:-}" = 0 ] && [ "${WT_LIMIT_CHECK:-}" = 0 ] && exit 0

# Дешёвый ранний выход до jq: в команде нет ни одного инструмента из needs_deps и нет `git worktree add`.
# Regex по сырому JSON — возможны ложные совпадения (путь, echo), их отсекут точные проверки ниже.
re_any='(npm|npx|pnpm|yarn|bun|node[[:space:]"]|turbo|vp[[:space:]"]|tsc|vitest|jest|biome|eslint|check-boards)'
re_wt='worktree[[:space:]]+add'
if [ "$mode" != limit ]; then
  [[ "$input" =~ $re_any ]] || [[ "$input" =~ $re_wt ]] || exit 0
else
  [[ "$input" =~ $re_wt ]] || exit 0
fi

command -v jq >/dev/null 2>&1 || exit 0
IFS=$'\t' read -r cmd dir < <(printf '%s' "$input" | jq -r '[.tool_input.command // "", .cwd // ""] | @tsv' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0
orig_dir="$dir"

# Ведущий `cd X &&` меняет каталог гейта; относительный X — от cwd.
lead_cd() {
  local lead
  if [[ "$cmd" =~ ^[[:space:]]*cd[[:space:]]+\"([^\"]+)\"[[:space:]]*(&&|\;) ]]; then
    lead="${BASH_REMATCH[1]}"
  elif [[ "$cmd" =~ ^[[:space:]]*cd[[:space:]]+\'([^\']+)\'[[:space:]]*(&&|\;) ]]; then
    lead="${BASH_REMATCH[1]}"
  elif [[ "$cmd" =~ ^[[:space:]]*cd[[:space:]]+([^[:space:]\&;\|]+)[[:space:]]*(&&|\;) ]]; then
    lead="${BASH_REMATCH[1]}"
  else
    return 0
  fi
  case "$lead" in
    "~"*) lead="$HOME${lead#\~}" ;;
    /*) ;;
    *) lead="${dir:-.}/$lead" ;;
  esac
  dir="$lead"
}

# Гейт зависимостей worktree. Без своего node_modules Node берёт node_modules основного checkout, и
# typecheck/test/lint дают ложные ошибки («EXTENSION_AUTH_CODES is not iterable», ретро 30.10).
check_deps() {
  [ "${WT_DEPS_CHECK:-}" = 0 ] && return 0
  dir="$orig_dir"
  case "$cmd" in *WT_DEPS_CHECK=0*) return 0 ;; esac
  # Зависимости читает только запуск Node/пакетов (IDEA-45): read-only git grep/ps/gh/ls — не гейт.
  # Смотрим первое слово каждого сегмента команды, а не подстроку: `git grep npm` — чтение.
  needs_deps "$cmd" || return 0
  # Установка зависимостей — это сама починка, её не останавливаем (SE-124): иначе после правки lockfile хук держит и
  # гейт, и свою команду починки. Слово `install`/`i`/`ci` — подкоманда pnpm (флаги вроде -C X, --dir X допустимы).
  # Только первой командой (можно после `cd X &&` или в `( … )`): в `pnpm typecheck; pnpm install` гейт идёт раньше
  # установки, на старых зависимостях (линза backend #352).
  local re_install='^[[:space:]]*\(?[[:space:]]*(cd[[:space:]]+[^&;|()]+&&[[:space:]]*)?pnpm([[:space:]]+(-C|--dir)([[:space:]]+|=)[^[:space:]]+)*([[:space:]]+-[-A-Za-z]+)*[[:space:]]+(install|i|ci)([[:space:]]|$)'
  [[ "$cmd" =~ $re_install ]] && return 0
  lead_cd
  # `pnpm -C X …` / `pnpm --dir X …` (или `=X`) меняет каталог гейта так же, как ведущий `cd`.
  local re_pdir='.*pnpm([[:space:]]+[^[:space:]]+)*[[:space:]]+(-C|--dir)(=|[[:space:]]+)("([^"]+)"|([^[:space:]&;|]+)).*'
  if [[ "$cmd" =~ $re_pdir ]]; then
    local pdir="${BASH_REMATCH[5]}${BASH_REMATCH[6]}"
    if [ -n "$pdir" ]; then
      case "$pdir" in
        "~"*) pdir="$HOME${pdir#\~}" ;;
        /*) ;;
        *) pdir="${dir:-.}/$pdir" ;;
      esac
      dir="$pdir"
    fi
  fi
  # `make check-boards` гоняет гейты досок.
  case "$cmd" in *"make check-boards"*) [ -d "${dir:-.}/boards" ] && dir="${dir:-.}/boards" ;; esac
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  local script err
  script="$(dirname "$0")/../../infra/scripts/dev/wt-deps.sh"
  [ -f "$script" ] || return 0
  err="$(bash "$script" check "$dir" 2>&1 >/dev/null)"
  [ $? -eq 1 ] || return 0
  {
    echo "Гейт остановлен: зависимости worktree не свои или устарели — результат был бы ложным."
    printf '%s\n' "$err"
    echo "Команда не про зависимости — добавь WT_DEPS_CHECK=0 в её начало."
  } >&2
  exit 2
}

needs_deps() {
  printf '%s' "$1" | awk '
    BEGIN { n = split("npm npx pnpm yarn bun node turbo vp tsc vitest jest biome eslint", t, " "); for (i = 1; i <= n; i++) tool[t[i]] = 1 }
    {
      s = $0
      gsub(/[;&|()`]/, "\n", s)
      m = split(s, seg, "\n")
      for (k = 1; k <= m; k++) {
        x = seg[k]
        sub(/^[ \t]+/, "", x)
        while (match(x, /^[A-Za-z_][A-Za-z0-9_]*=[^ \t]*[ \t]+/)) x = substr(x, RLENGTH + 1)
        if (x ~ /^make[ \t]+check-boards/) found = 1
        split(x, w, /[ \t]+/)
        base = w[1]; sub(/^.*\//, "", base); gsub(/^"|"$/, "", base)
        if (base in tool) found = 1
        if (base == "env" || base == "time" || base == "nohup" || base == "command" || base == "exec" || base == "sudo") {
          j = 2
          while (w[j] ~ /^-/ || w[j] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) j++
          base = w[j]; sub(/^.*\//, "", base); gsub(/^"|"$/, "", base)
          if (base in tool) found = 1
        }
      }
    }
    END { exit(found ? 0 : 1) }
  '
}

# Предел worktree продукта. Обход — только в начале команды (`WT_LIMIT_CHECK=0 git …` или `env WT_LIMIT_CHECK=0 …`):
# текст обхода в echo, комментарии или сообщении коммита не считается (ревью #178).
check_limit() {
  [ "${WT_LIMIT_CHECK:-}" = 0 ] && return 0
  dir="$orig_dir"
  [[ "$cmd" =~ ^[[:space:]]*(env[[:space:]]+)?WT_LIMIT_CHECK=0[[:space:]] ]] && return 0
  [[ "$cmd" =~ worktree[[:space:]]+add([[:space:]]|$) ]] || return 0
  lead_cd
  # `git -C X worktree add` — репозиторий X (относительный — от каталога выше).
  local re_gdir='.*git[[:space:]]+-C[[:space:]]+("([^"]+)"|'"'"'([^'"'"']+)'"'"'|([^[:space:]&;|]+))[[:space:]]+worktree[[:space:]]+add.*'
  if [[ "$cmd" =~ $re_gdir ]]; then
    local gdir="${BASH_REMATCH[2]}${BASH_REMATCH[3]}${BASH_REMATCH[4]}"
    if [ -n "$gdir" ]; then
      case "$gdir" in
        "~"*) gdir="$HOME${gdir#\~}" ;;
        /*) ;;
        *) gdir="${dir:-.}/$gdir" ;;
      esac
      dir="$gdir"
    fi
  fi
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  # Основной checkout: каталог общего .git (у linked worktree — .git основного).
  local common repo script err rc
  common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  repo="$(dirname "$common")"
  [ -d "$repo" ] || return 0
  script="$(dirname "$0")/../../eval/tools/wt_gc.py"
  [ -f "$script" ] || return 0
  err="$(/bin/sh "$(dirname "$0")/hook-python.sh" "$script" check-limit "$repo" 2>&1 >/dev/null)"
  rc=$?
  # 4 — продукт выше предела, но остановка ещё не включена (решение владельца 14.11, вариант B): команда идёт,
  # модель получает предупреждение в контекст.
  if [ $rc -eq 4 ]; then
    jq -n --arg t "$err" '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $t}}' 2>/dev/null
    return 0
  fi
  [ $rc -eq 3 ] || return 0
  {
    echo "Новый worktree не создан."
    printf '%s\n' "$err"
    echo "Обход (WT_LIMIT_CHECK=0 в начале команды) — только если владелец разрешил это исключение в этой сессии."
  } >&2
  exit 2
}

[ "$mode" != limit ] && check_deps
[ "$mode" != deps ] && check_limit
exit 0
