# Clean machine for the Panopticon plugin e2e test: Node + Claude Code only.
# Verdaccio is test scaffolding: a throwaway npm registry that stands in for
# npmjs until @juanako/panopticon is published.
FROM node:24-bookworm

RUN npm install -g @anthropic-ai/claude-code verdaccio@6 \
 && apt-get update && apt-get install -y --no-install-recommends jq lsof procps \
 && rm -rf /var/lib/apt/lists/*

COPY verdaccio.yaml /opt/e2e/verdaccio.yaml
COPY prepare.sh /opt/e2e/prepare.sh
COPY q.mjs /opt/e2e/q.mjs
RUN chmod +x /opt/e2e/prepare.sh

WORKDIR /root
CMD ["sleep", "infinity"]
