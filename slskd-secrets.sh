#!/bin/bash
# slskd's entrypoint wrapper (mounted read-only): reads the Docker secrets into
# the SLSKD_* variables slskd reads, since it has no *_FILE support, then hands
# over to the image's own /entrypoint.sh. Secret values are never printed.
set -eu

require_secret() {
  if [ ! -s "/run/secrets/$1" ]; then
    echo "slskd-secrets: required secret '$1' is missing or empty (/run/secrets/$1)" >&2
    exit 1
  fi
  local value
  value="$(cat "/run/secrets/$1")"
  printf '%s' "${value%$'\n'}"
}

SLSKD_SLSK_USERNAME="$(require_secret slsk_username)"
SLSKD_SLSK_PASSWORD="$(require_secret slsk_password)"
SLSKD_PASSWORD="$(require_secret slskd_web_password)"
# The gateway's key: readwrite, never administrator (ADR 0001). No cidr: every
# caller that can reach 5030 (the gateway, and the web UI through Tailscale
# Serve) comes from ts's address, so a CIDR couldn't tell them apart.
SLSKD_API_KEY="role=ReadWrite;$(require_secret slskd_api_key)"
SLSKD_JWT_KEY="$(require_secret slskd_jwt_key)"
export SLSKD_SLSK_USERNAME SLSKD_SLSK_PASSWORD SLSKD_PASSWORD SLSKD_API_KEY SLSKD_JWT_KEY

exec /entrypoint.sh "$@"
