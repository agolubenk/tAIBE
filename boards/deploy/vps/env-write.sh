# shellcheck shell=bash
# Atomic .env rewrite for install.sh, wg-issue.sh and mirror-setup.sh
# (OPS-162, OPS-164): the new file is written aside under umask 077 (0600) and
# replaces the old one only when it is whole. On any failure the previous file
# stays, the temporary file is removed and ENV_WRITE_ERR names the cause.
# The caller's EXIT/INT/TERM traps are restored afterwards: install.sh puts the
# owner queue's container back from them when an update is interrupted.
# Usage: write_env_file <path> < content
write_env_file() {
  local dest="$1" dir base tmp rc=0 restore
  dir="$(dirname "$dest")"
  base="$(basename "$dest")"
  ENV_WRITE_ERR=""
  tmp="$(umask 077 && mktemp "$dir/$base.XXXXXX")" || {
    ENV_WRITE_ERR="не создан временный файл в $dir"
    return 1
  }
  restore="$(trap -p EXIT INT TERM)"
  trap 'rm -f "${tmp:-}"' EXIT INT TERM
  if ! cat >"$tmp"; then
    ENV_WRITE_ERR="не записался временный файл $tmp"
    rc=1
  elif ! chmod 0600 "$tmp"; then
    ENV_WRITE_ERR="не выставился режим 0600 на $tmp"
    rc=1
  elif ! mv -f "$tmp" "$dest"; then
    ENV_WRITE_ERR="не подменился $dest"
    rc=1
  fi
  rm -f "${tmp:-}"
  trap - EXIT INT TERM
  [ -z "$restore" ] || eval "$restore"
  return "$rc"
}
