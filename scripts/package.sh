#!/bin/sh
# Builds dist/crumb-v<version>.zip containing only the files the extension needs at runtime.
set -eu
cd "$(dirname "$0")/.."
version=$(node -p "require('./manifest.json').version")
out="dist/crumb-v${version}.zip"
mkdir -p dist
rm -f "$out"
zip -qr -X "$out" manifest.json popup.html popup.css popup.js src icons
echo "$out"
