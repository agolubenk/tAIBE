#!/bin/sh
# OPS-173: шифрует проверенный дамп досок открытым ключом age в отдельный
# каталог, который читает только учётная запись забора снаружи. Запускается
# раз в сутки из tb-offsite-encrypt.timer (ставит offsite-setup.sh).
# Файл публикуется атомарно (`.part` → mv), рядом кладётся sha256; при любом
# сбое каталог остаётся как был.
set -eu
umask 027

src="${TB_OFFSITE_SRC:-/opt/t-boards/backups/latest.dump}"
dir="${TB_OFFSITE_DIR:-/opt/t-boards/offsite}"
recipient="${TB_OFFSITE_RECIPIENT_FILE:-/opt/t-boards/offsite-recipient}"
keep_days="${TB_OFFSITE_KEEP_DAYS:-3}"
group="${TB_OFFSITE_GROUP:-tb-offsite}"

stamp="$(date -u +%Y%m%dT%H%MZ)"
tmp=""
cleanup() { [ -z "$tmp" ] || rm -f "$tmp"; }
trap cleanup EXIT

die() {
  echo "$stamp FAILED: $*" >&2
  exit 1
}

# `latest.dump` — это hard link на последний дамп, который backup.sh проверил
# через `pg_restore --list`; заголовок ловит пустой или обрезанный файл.
[ -s "$src" ] || die "нет $src"
[ "$(head -c 5 "$src")" = "PGDMP" ] || die "$src — не дамп pg_dump"
key="$(head -n 1 "$recipient" 2>/dev/null | tr -d ' \n')"
case "$key" in age1*) ;; *) die "в $recipient нет открытого ключа age1…" ;; esac
command -v age >/dev/null 2>&1 || die "нет age (apt-get install -y age)"

# Новый файл сначала получает группу читателя, потом появляется под своим
# именем: у половины файла в каталоге не бывает.
own() {
  chgrp "$group" "$1" 2>/dev/null || true
  chmod 0640 "$1"
}

# Строка sha256 в формате `sha256sum -c`: `<хэш>  <имя файла>`.
publish_sha256() { # имя хэш
  tmp="$dir/.$1.sha256.part"
  printf '%s  %s\n' "$2" "$1" >"$tmp"
  own "$tmp"
  mv -f "$tmp" "$dir/$1.sha256"
  tmp=""
}

# Старые суточные копии чистим до записи новой: иначе на тесном диске age
# упадёт по ENOSPC и старые файлы останутся. latest.* не трогаем.
find "$dir" -maxdepth 1 -name 't-boards-*.dump.age' -mtime +"$keep_days" -delete
find "$dir" -maxdepth 1 -name 't-boards-*.dump.age.sha256' -mtime +"$keep_days" -delete

base="t-boards-$stamp.dump.age"
tmp="$dir/.$base.part"
age --encrypt -r "$key" -o "$tmp" "$src" || die "age --encrypt"
own "$tmp"
sum="$(sha256sum "$tmp" | cut -d' ' -f1)"
mv "$tmp" "$dir/$base"
tmp=""
publish_sha256 "$base" "$sum"

ln -f "$dir/$base" "$dir/.latest.dump.age.part"
own "$dir/.latest.dump.age.part"
mv -f "$dir/.latest.dump.age.part" "$dir/latest.dump.age"
publish_sha256 "latest.dump.age" "$sum"

echo "$stamp ok $base $(wc -c <"$dir/$base" | tr -d ' ') bytes"
