#!/usr/bin/env bash
# Stamp a new version so open dashboards reload into it, then commit and push.
set -euo pipefail
cd "$(dirname "$0")"
version=$(date -u +%Y%m%d%H%M%S)
sed -i -E "s/(v=|VERSION = ')[0-9A-Z_]+/\1$version/g" index.html
printf '{ "version": "%s" }\n' "$version" > version.json
git add index.html version.json
git commit -qm "chore: deploy $version"
git push -q
echo "deployed $version"
