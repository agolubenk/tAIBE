#!/usr/bin/env bash
# PreToolUse (Bash): гейт в linked worktree без своих зависимостей — блок с командой починки.
# Без своего node_modules Node берёт node_modules основного checkout, и typecheck/test/lint
# дают ложные ошибки («EXTENSION_AUTH_CODES is not iterable», ретро 30.10). В основном checkout
# и вне worktree — молчит. Хук зовётся на любой Bash (settings.json, matcher Bash без `if`), какие команды —
# решает needs_deps ниже; обход —
# WT_DEPS_CHECK=0 в самой команде; выключить для всей сессии — WT_DEPS_CHECK=0 в окружении claude.
# Fail-open: любой сбой самого хука — exit 0.
input="$(cat)" || exit 0
[ "${WT_DEPS_CHECK:-}" = 0 ] && exit 0
command -v jq >/dev/null 2>&1 || exit 0
cmd="$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)" || exit 0
dir="$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)" || exit 0
[ -n "$cmd" ] || exit 0
case "$cmd" in *WT_DEPS_CHECK=0*) exit 0 ;; esac
# Зависимости читает только запуск Node/пакетов (IDEA-45): read-only git grep/ps/gh/ls — не гейт.
# Смотрим первое слово каждого сегмента команды, а не подстроку: `git grep npm` — чтение.
needs_deps() {
  printf '%s' "$cmd" | awk '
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
needs_deps || exit 0
# Установка зависимостей — это сама починка, её не останавливаем (SE-124): иначе после правки lockfile хук держит и
# гейт, и свою команду починки. Слово `install`/`i`/`ci` — подкоманда pnpm (флаги вроде -C X, --dir X допустимы).
# `npm ci` хоста фильтр хука в settings.json и так не ловит.
# Только первой командой (можно после `cd X &&` или в `( … )`): в `pnpm typecheck; pnpm install` гейт идёт раньше
# установки, на старых зависимостях (линза backend #352).
if printf '%s' "$cmd" | grep -qE '^[[:space:]]*\(?[[:space:]]*(cd[[:space:]]+[^&;|()]+&&[[:space:]]*)?pnpm([[:space:]]+(-C|--dir)([[:space:]]+|=)[^[:space:]]+)*([[:space:]]+-[-A-Za-z]+)*[[:space:]]+(install|i|ci)([[:space:]]|$)'; then
  exit 0
fi

# Ведущий `cd X &&` меняет каталог гейта; относительный X — от cwd.
lead="$(printf '%s' "$cmd" | sed -nE 's/^[[:space:]]*cd[[:space:]]+("([^"]+)"|'"'"'([^'"'"']+)'"'"'|([^[:space:]&;|]+))[[:space:]]*(&&|;).*/\2\3\4/p')"
if [ -n "$lead" ]; then
  case "$lead" in
    "~"*) lead="$HOME${lead#\~}" ;;
    /*) ;;
    *) lead="${dir:-.}/$lead" ;;
  esac
  dir="$lead"
fi
# `pnpm -C X …` / `pnpm --dir X …` (или `=X`) меняет каталог гейта так же, как ведущий `cd`.
pdir="$(printf '%s' "$cmd" | sed -nE 's/.*pnpm([[:space:]]+[^[:space:]]+)*[[:space:]]+(-C|--dir)(=|[[:space:]]+)("([^"]+)"|([^[:space:]&;|]+)).*/\5\6/p')"
if [ -n "$pdir" ]; then
  case "$pdir" in
    "~"*) pdir="$HOME${pdir#\~}" ;;
    /*) ;;
    *) pdir="${dir:-.}/$pdir" ;;
  esac
  dir="$pdir"
fi
# `make check-boards` гоняет гейты досок.
case "$cmd" in *"make check-boards"*) [ -d "${dir:-.}/boards" ] && dir="${dir:-.}/boards" ;; esac
[ -n "$dir" ] && [ -d "$dir" ] || exit 0

script="$(dirname "$0")/../../infra/scripts/dev/wt-deps.sh"
[ -f "$script" ] || exit 0
err="$(bash "$script" check "$dir" 2>&1 >/dev/null)"
[ $? -eq 1 ] || exit 0
{
  echo "Гейт остановлен: зависимости worktree не свои или устарели — результат был бы ложным."
  printf '%s\n' "$err"
  echo "Команда не про зависимости — добавь WT_DEPS_CHECK=0 в её начало."
} >&2
exit 2
