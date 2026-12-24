#!/usr/bin/env bash
# Deploys an existing tag to the NAS: check it out, rebuild, wait for the
# gateway to report healthy. Also the rollback command: deploy the previous tag.
#   scripts/deploy.sh v0.1.2
# Reads NAS_HOST and NAS_USER from .nas-setup.env (written by nas-setup.sh).
# sudo on the NAS asks once for your Synology DSM password (not the Mac one).
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${1:?usage: scripts/deploy.sh <tag>}"
NAS_REPO_DIR=/volume1/docker/slskd-mcp-nas
NAS_SECRETS_DIR=/volume1/docker/secrets/slskd
# Every secret file compose.yaml reads; deploy stops before touching anything if one is missing.
REQUIRED_SECRETS="ts.env proxy.env proxy_token.env slsk_username slsk_password slskd_web_password slskd_api_key slskd_jwt_key client_token_auth_proxy"

[[ -f .nas-setup.env ]] || { echo "deploy: no .nas-setup.env; run scripts/nas-setup.sh first" >&2; exit 1; }
# shellcheck source=/dev/null
. ./.nas-setup.env
NAS="${NAS_USER:?}@${NAS_HOST:?}"

git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null \
  || { echo "deploy: tag $TAG is not on GitHub" >&2; exit 1; }

# One script, one SSH session, so sudo asks once. Synology's sudo PATH lacks
# /usr/local/bin, hence the absolute docker path.
remote=$(cat <<EOF
set -eu
export PATH="\$PATH:/usr/local/bin:/var/packages/Git/target/bin"
# Stop before touching anything if this release's secret files aren't there
# yet. test -s only stats them, so no sudo: the folder is ours, mode 700.
for f in $REQUIRED_SECRETS; do
  if [ ! -s "$NAS_SECRETS_DIR/\$f" ]; then
    echo "deploy: $NAS_SECRETS_DIR/\$f is missing or empty; run scripts/nas-setup.sh first. Nothing was changed." >&2
    exit 1
  fi
done
cd '$NAS_REPO_DIR'
git fetch --quiet --tags --force origin
previous=\$(git describe --tags --exact-match 2>/dev/null || echo none)
git -c advice.detachedHead=false checkout --quiet 'refs/tags/$TAG'
DOCKER=\$(command -v docker || echo /usr/local/bin/docker)
sudo_prompt="Synology DSM password for %u (not your Mac password): "
docker_() { sudo -p "\$sudo_prompt" "\$DOCKER" "\$@"; }
# A from-scratch build outlasts sudo's 5-minute timestamp, and a second prompt
# mid-script leaves the session idle until SSH drops it. Ask once here, then
# refresh the timestamp every minute until this script exits.
sudo -p "\$sudo_prompt" -v
while sleep 60; do sudo -n -v; done >/dev/null 2>&1 &
sudo_keepalive=\$!
trap 'kill \$sudo_keepalive 2>/dev/null' EXIT
echo "deploy: \$previous -> $TAG; building (tests run inside the build)"
docker_ compose up -d --build
rollback="roll back with: scripts/deploy.sh \$previous"
[ "\$previous" = '$TAG' ] && rollback="previous: \$previous (already checked out)"
# Containers on the NAS can take over a minute to start, and slskd's first
# health probe runs 60 s after it starts, so allow 3 min for each.
fmt() { printf '%dm%02ds' \$((\$1 / 60)) \$((\$1 % 60)); }
wait_healthy() {
  container=\$(docker_ compose ps -q "\$1")
  status=starting
  waited=0
  limit=180
  while :; do
    status=\$(docker_ inspect --format '{{.State.Health.Status}}' "\$container")
    [ "\$status" = healthy ] && return 0
    [ \$waited -ge \$limit ] && break
    echo "deploy: \$1 is \$status; waited \$(fmt \$waited), giving up in \$(fmt \$((limit - waited)))"
    sleep 10
    waited=\$((waited + 10))
  done
  echo "deploy: \$1 is \$status, not healthy after \$(fmt \$limit). Logs:" >&2
  docker_ compose logs --tail 40 "\$1" >&2
  echo "deploy: \$rollback" >&2
  exit 1
}
wait_healthy gateway
wait_healthy slskd
echo "deploy: $TAG is live and healthy."
echo "deploy: \$rollback"
EOF
)
# Sent base64-encoded so no quoting depends on the NAS login shell; sudo reads
# the password from the terminal ssh -t allocates, not from the pipe. The
# keepalive stops a long, quiet build from timing the session out.
echo "deploy: sudo on the NAS will ask for your Synology DSM password (not your Mac password)."
SSH_OPTS=(-o ServerAliveInterval=30 -o ServerAliveCountMax=6)
ssh -G -o WarnWeakCrypto=no localhost >/dev/null 2>&1 && SSH_OPTS+=(-o WarnWeakCrypto=no)
ssh ${SSH_OPTS[@]+"${SSH_OPTS[@]}"} -t "$NAS" "echo $(printf '%s' "$remote" | base64 | tr -d '\n') | base64 -d | bash"
