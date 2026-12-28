#!/bin/sh
# SE-176: интерпретатор хуков — только абсолютным путём (PATH не участвует) и с `-I -S`.
# `python3` из PATH может оказаться подставленным впереди (node_modules/.bin, ~/.local/bin, Homebrew),
# а `.pth` в site-packages исполняет `site` при старте интерпретатора даже с `-I` (отключает только `-S`):
# код из `.pth` выполнился бы до любого хука и обошёл бы все хуки.
for p in /Library/Frameworks/Python.framework/Versions/Current/bin/python3 \
         /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$p" ]; then
    exec "$p" -I -S "$@"
  fi
done
printf '%s\n' "hook-python: python3 не найден по абсолютным путям (PATH не используется)" >&2
exit 127
