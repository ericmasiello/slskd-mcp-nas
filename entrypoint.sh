#!/bin/sh
# Checks that the gateway's Docker secrets are present, then execs it. Node
# reads the values itself (src/server.ts), so they never sit in the
# environment. Secret values are never printed.
set -eu

for name in slskd_api_key client_token_auth_proxy; do
  if [ ! -s "/run/secrets/$name" ]; then
    echo "entrypoint: required secret '$name' is missing or empty (/run/secrets/$name)" >&2
    exit 1
  fi
done

# The gateway binds loopback unless GATEWAY_HOST says otherwise; the local
# override sets 0.0.0.0.
exec node /app/src/server.ts
