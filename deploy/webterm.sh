#!/bin/sh
# Launch ttyd (browser terminal) with credentials from /etc/webterm.conf.
# Each browser tab attaches to the persistent tmux session named "main",
# so the shell survives page reloads / dropped connections.
#
# Port/bind come from /etc/webterm.conf; TLS is optional and driven by env:
#   WEBTERM_TLS_CERT / WEBTERM_TLS_KEY  -> enables HTTPS (see webterm-tls.service)
set -eu

# Env (systemd Environment=) wins over /etc/webterm.conf, so a second unit can
# run the same command on a different port / with TLS.
ENV_PORT=${WEBTERM_PORT:-}
ENV_BIND=${WEBTERM_BIND:-}
ENV_MAX_CLIENTS=${WEBTERM_MAX_CLIENTS:-}

. /etc/webterm.conf

PORT=${ENV_PORT:-${WEBTERM_PORT:-7681}}
BIND=${ENV_BIND:-${WEBTERM_BIND:-0.0.0.0}}
MAX_CLIENTS=${ENV_MAX_CLIENTS:-${WEBTERM_MAX_CLIENTS:-4}}

set -- --port "$PORT" \
    --interface "$BIND" \
    --writable \
    --check-origin \
    --max-clients "$MAX_CLIENTS" \
    --credential "${WEBTERM_CREDENTIAL}" \
    --index "${WEBTERM_UI:-/root/webterm-ui}/dist/index.html" \
    --cwd "${WEBTERM_CWD:-/root}"

if [ -n "${WEBTERM_TLS_CERT:-}" ] && [ -n "${WEBTERM_TLS_KEY:-}" ]; then
    set -- "$@" --ssl --ssl-cert "$WEBTERM_TLS_CERT" --ssl-key "$WEBTERM_TLS_KEY"
fi

exec /usr/local/bin/ttyd "$@" tmux new-session -A -s main
