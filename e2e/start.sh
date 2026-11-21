#!/usr/bin/env bash
# Host side of the e2e test (macOS).
#
#   e2e/start.sh            build image, start a clean container, prepare it,
#                           and open an interactive shell in tmux session
#                           `pano-e2e` (attach with: tmux attach -t pano-e2e)
#
# Auth: the container reuses your Claude subscription login. The macOS
# keychain item "Claude Code-credentials" is piped over stdin into the
# container's ~/.claude/.credentials.json; it is never written on the host.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
NAME=pano-e2e
IMAGE=panopticon-e2e

docker build -t "$IMAGE" "$HERE"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --init --name "$NAME" "$IMAGE" >/dev/null

# Repo exactly as a download would have it: tracked + new files, nothing ignored.
# COPYFILE_DISABLE stops macOS tar from adding AppleDouble `._*` files.
(cd "$REPO" && git ls-files -co --exclude-standard -z | COPYFILE_DISABLE=1 tar --null -T - -cf -) \
  | docker exec -i "$NAME" sh -c 'mkdir -p /src && tar -xf - -C /src'

security find-generic-password -s "Claude Code-credentials" -w \
  | docker exec -i "$NAME" sh -c 'mkdir -p /root/.claude && umask 077 && cat > /root/.claude/.credentials.json'

docker exec "$NAME" /opt/e2e/prepare.sh

tmux kill-session -t "$NAME" 2>/dev/null || true
tmux new-session -d -s "$NAME" -x 200 -y 50 "docker exec -it -w /root/work $NAME bash"
echo "tmux session $NAME ready — attach with: tmux attach -t $NAME"
