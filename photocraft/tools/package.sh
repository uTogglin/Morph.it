#!/usr/bin/env bash
# Build the prepared sources and lay out the static site.
#
# Usage: package.sh <prepared sources> <site folder> [fast]
#
# `fast` skips wasm-opt's --converge, which adds minutes and saves little; the build that is
# committed leaves it out. Needs trunk and Rust with the wasm32-unknown-unknown target.
set -euo pipefail
TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "$1" && pwd)"
mkdir -p "$2"
SITE="$(cd "$2" && pwd)"
[[ -z "$(ls -A "$SITE")" ]] || { echo "error: $SITE is not empty" >&2; exit 1; }
PART_BYTES=20971520
export CRAFT_I18N_DIR="$SRC/craft-i18n" CRAFT_I18N_REQUIRED=1

cd "$SRC/photocraft"
if [[ "${3:-}" == fast ]]; then
  sed -i 's| data-wasm-opt-params="--converge"||' apps/photocraft-web/index.html
fi
(cd apps/photocraft-web && trunk build --release)
(cd apps/photocraft-web-boot && trunk build --release)

WASM="$(ls dist/web/*_bg.wasm)"
STEM="$(basename "$WASM" _bg.wasm)"
cp -R dist/web-boot/. "$SITE/"
mkdir -p "$SITE/app"
cp "dist/web/$STEM.js" "$SITE/app/photocraft-web.js"
# The app's script imports these from its own folder.
[[ ! -d dist/web/snippets ]] || cp -R dist/web/snippets "$SITE/app/"
gzip -9 -n -c "$WASM" | (cd "$SITE/app" && split -b "$PART_BYTES" - "$STEM.part-")
(cd "$SITE/app" && { echo "photocraft-parts 1"; ls "$STEM".part-*; } >parts.txt)

cargo metadata --format-version 1 --filter-platform wasm32-unknown-unknown >"$SRC/metadata.json"
python3 "$TOOLS/licences.py" "$SRC" "$SITE" "$SRC/metadata.json"
python3 "$TOOLS/check_site.py" "$SITE" "$WASM"
