#!/usr/bin/env bash
# Runs inside the e2e container. Stands in for "the package is on npm and the
# plugin is in the marketplace", without touching the real registry or GitHub.
#
#   1. start a local registry and point the @juanako scope at it
#   2. build the repo snapshot at /src and publish it there
#   3. build a local marketplace whose panopticon entry is the repo's plugin/
set -euo pipefail

REG=http://127.0.0.1:4873

echo "== registry"
mkdir -p /tmp/verdaccio
# Bind IPv4 explicitly: `--listen 4873` binds only [::1].
nohup verdaccio --config /opt/e2e/verdaccio.yaml --listen 127.0.0.1:4873 > /tmp/verdaccio/log 2>&1 &
up=0
for _ in $(seq 1 60); do
  if curl -sf "$REG/-/ping" >/dev/null; then up=1; break; fi
  sleep 0.5
done
if [ "$up" != 1 ]; then echo "registry did not come up:"; cat /tmp/verdaccio/log; exit 1; fi
npm config set "@juanako:registry" "$REG"
npm config set "//127.0.0.1:4873/:_authToken" "e2e-anonymous"

echo "== publish @juanako/panopticon from the repo snapshot"
rm -rf /root/panopticon && cp -r /src /root/panopticon
cd /root/panopticon
npm ci   # better-sqlite3's install script is approved in package.json "allowScripts"
npm publish --registry "$REG"

echo "== local marketplace"
rm -rf /root/marketplace
mkdir -p /root/marketplace/.claude-plugin
cp -r /root/panopticon/plugin /root/marketplace/panopticon
cat > /root/marketplace/.claude-plugin/marketplace.json <<'JSON'
{
  "name": "fblgit-claude-marketplace",
  "owner": { "name": "fblgit" },
  "description": "e2e copy: panopticon from the local repo snapshot",
  "plugins": [
    {
      "name": "panopticon",
      "description": "Behavioral oversight for Claude Code agents",
      "source": "./panopticon"
    }
  ]
}
JSON

mkdir -p /root/work
echo "== ready: marketplace at /root/marketplace, project dir /root/work"
