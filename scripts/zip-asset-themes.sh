#!/usr/bin/env bash
# Zip each theme folder of the ST13B app (app/src/main/assets/icon_themes/<id>/) as <id>.zip,
# with theme.json at the zip root and no dotfiles — the layout /admin/st13b/upload expects.
#   scripts/zip-asset-themes.sh <icon_themes dir> <out dir>
set -euo pipefail
src="${1:?usage: $0 <icon_themes dir> <out dir>}"
out="${2:?usage: $0 <icon_themes dir> <out dir>}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
count=0
for d in "$src"/*/; do
  id="$(basename "$d")"
  [ -f "$d/theme.json" ] || { echo "skip $id (no theme.json)"; continue; }
  rm -f "$out/$id.zip"
  (cd "$d" && zip -qr "$out/$id.zip" . -x '.*' -x '*/.*')
  count=$((count + 1))
  echo "$id.zip $(du -h "$out/$id.zip" | cut -f1)"
done
echo "$count zip(s) in $out"
