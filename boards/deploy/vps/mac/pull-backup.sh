#!/bin/sh
# OPS-173: забирает шифрованный дамп досок с VPS по публичному адресу, без
# WireGuard: rsync через учётную запись tb-offsite (rrsync -ro, только чтение),
# проверяет sha256 и расшифровывает ключом age Mac. Сбой виден владельцу
# (уведомление macOS), а не только в pull.log.
# Runs from ~/.t-boards-backup (launchd cannot run scripts from ~/Desktop).
set -eu
# launchd starts with a bare PATH: age comes from Homebrew.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH

home="$HOME/.t-boards-backup"
dir="${TB_BACKUP_DIR:-$HOME/t-boards-backups}"
keep_days="${TB_BACKUP_KEEP_DAYS:-14}"
host="${TB_OFFSITE_HOST:-d4dev.admin.hrhelper.space}"
user="${TB_OFFSITE_USER:-tb-offsite}"
port="${TB_OFFSITE_PORT:-22}"
alert_every="${TB_BACKUP_ALERT_EVERY:-86400}"
stamp="$(date -u +%Y%m%dT%H%MZ)"
mkdir -p "$dir"

sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Сбой не должен тонуть в pull.log: уведомление на экране Mac, не чаще раза в
# сутки, пока забор не пройдёт.
notify() { # текст
  echo "$stamp FAILED: $1" >&2
  if [ -f "$dir/.notified" ] && [ -z "$(find "$dir/.notified" -mmin +"$((alert_every / 60))")" ]; then
    return 0
  fi
  if command -v osascript >/dev/null 2>&1 && osascript - "$1" <<'EOF' >/dev/null
on run argv
  display notification (item 1 of argv) with title "t-boards: бэкап не забран"
end run
EOF
  then
    : >"$dir/.notified"
  else
    echo "$stamp notification not shown (osascript failed)" >&2
  fi
}

work="$dir/.pull-$stamp"
rm -rf "$work"
mkdir -p "$work"
trap 'rm -rf "$work"' EXIT

fail() { # текст
  notify "$1"
  exit 1
}

command -v age >/dev/null 2>&1 || fail "нет age (brew install age)"
[ -f "$home/id_ed25519" ] || fail "нет ключа забора $home/id_ed25519 (backup-agent.sh key)"
[ -f "$home/age.key" ] || fail "нет ключа расшифровки $home/age.key (backup-agent.sh key)"

remote="ssh -i $home/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$home/known_hosts -p $port"
pull() { # файл
  rsync -q --timeout=120 -e "$remote" "$user@$host:$1" "$work/$1"
}
prune() {
  find "$dir" -name 't-boards-*.dump' -mtime +"$keep_days" -delete
}

# Публикация идёт раз в сутки, а запуск — каждые 2 часа: сначала тянем
# крошечный sha256; если хэш тот же, что у последнего успешного забора,
# .age не качаем и не расшифровываем.
pull latest.dump.age.sha256 || fail "rsync $user@$host:latest.dump.age.sha256 (адрес доступен? ключ в offsite-setup.sh?)"
expected="$(awk 'NR == 1 { print $1 }' "$work/latest.dump.age.sha256")"
[ -n "$expected" ] || fail "пустой latest.dump.age.sha256"
if [ "$expected" = "$(cat "$dir/.last-age-hash" 2>/dev/null || true)" ]; then
  echo "$stamp unchanged"
  prune
  rm -f "$dir/.notified"
  exit 0
fi

pull latest.dump.age || fail "rsync $user@$host:latest.dump.age (адрес доступен? ключ в offsite-setup.sh?)"
actual="$(sha256 "$work/latest.dump.age")"
if [ "$expected" != "$actual" ]; then
  # Файл и sha256 публикуются двумя шагами: забор мог попасть в окно между
  # ними — перечитываем sha256 и сверяем с уже скачанным файлом.
  pull latest.dump.age.sha256 || fail "rsync $user@$host:latest.dump.age.sha256"
  expected="$(awk 'NR == 1 { print $1 }' "$work/latest.dump.age.sha256")"
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || fail "sha256 не совпал: $expected != $actual"
fi

age --decrypt -i "$home/age.key" -o "$work/dump" "$work/latest.dump.age" ||
  fail "age --decrypt (чужой ключ или повреждённый файл)"
# pg_dump's custom format starts with PGDMP.
[ "$(head -c 5 "$work/dump")" = "PGDMP" ] || fail "расшифрованное — не pg_dump"

newest="$(ls -t "$dir"/t-boards-*.dump 2>/dev/null | head -1 || true)"
if [ -n "$newest" ] && cmp -s "$work/dump" "$newest"; then
  echo "$stamp same as $(basename "$newest")"
else
  mv "$work/dump" "$dir/t-boards-$stamp.dump"
  echo "$stamp ok $(wc -c <"$dir/t-boards-$stamp.dump" | tr -d ' ') bytes"
fi
printf '%s\n' "$expected" >"$dir/.last-age-hash.part"
mv -f "$dir/.last-age-hash.part" "$dir/.last-age-hash"
prune
rm -f "$dir/.notified"
