#!/usr/bin/env bash
# Fetch and build the baseline agent layer: the open-source layer of the browser, at a pinned commit.
# Output: .work/baseline/package/elo-browser/dist/out/index.js
set -euo pipefail
BASELINE_REPO="${BASELINE_REPO:-https://github.com/elobrowser/browser.git}"
BASELINE_COMMIT="975690a" # keep in step with src/validator/baseline.ts
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/.work/baseline"
if [ ! -d "$dest/.git" ]; then
  mkdir -p "$root/.work"
  git clone --quiet "$BASELINE_REPO" "$dest"
fi
git -C "$dest" fetch --quiet origin
git -C "$dest" checkout --quiet "$BASELINE_COMMIT"
cd "$dest/package/elo-browser"
CI=true npm ci --silent
CI=true npm run build --silent
echo "baseline built at $(git -C "$dest" rev-parse --short HEAD): $dest/package/elo-browser/dist/out/index.js"
