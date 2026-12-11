#!/bin/sh
# Install webterm (ttyd + tmux behind Caddy HTTPS) on a fresh Debian/Ubuntu server.
# Run as root (or with sudo) from inside this folder:
#   sh install.sh [--user NAME] [hostname]
# --user NAME makes the terminal shell run as that existing non-root user
# (home directory as start folder) instead of root.
# Without a hostname it uses <this server's IPv4 with dashes>.sslip.io.
# On an IPv6-only server pass the name yourself, e.g. 2602-ff16-10-12d0--1.sslip.io
set -eu

RUNUSER=
HOST=
while [ $# -gt 0 ]; do
    case "$1" in
        --user) [ $# -ge 2 ] || { echo "--user needs a name" >&2; exit 1; }; RUNUSER=$2; shift 2 ;;
        --user=*) RUNUSER=${1#--user=}; shift ;;
        -*) echo "unknown option $1" >&2; exit 1 ;;
        *) HOST=$1; shift ;;
    esac
done
if [ -z "$HOST" ]; then
    IP4=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
    [ -n "$IP4" ] || { echo "no IPv4 address found; run: sh install.sh <hostname>" >&2; exit 1; }
    HOST=$(echo "$IP4" | tr . -).sslip.io
fi
SRC=$(cd "$(dirname "$0")" && pwd)
PORT=7681

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
if [ -n "$RUNUSER" ]; then
    [ "$RUNUSER" != root ] || RUNUSER=
fi
if [ -n "$RUNUSER" ]; then
    id "$RUNUSER" >/dev/null 2>&1 || { echo "user '$RUNUSER' does not exist" >&2; exit 1; }
    RUNHOME=$(getent passwd "$RUNUSER" | cut -d: -f6)
    RUNGROUP=$(id -gn "$RUNUSER")
    UIDIR=/opt/webterm-ui
else
    UIDIR=/root/webterm-ui
fi
command -v apt-get >/dev/null || { echo "this installer needs apt (Debian/Ubuntu)" >&2; exit 1; }

echo "==> packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq tmux curl ca-certificates gnupg
if ! apt-get install -y -qq caddy; then
    # Not in this release's own repos (older Debian/Ubuntu): use Caddy's official apt repo.
    echo "    caddy not in distro repos, adding Caddy's official repo"
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    echo "deb [signed-by=/usr/share/keyrings/caddy-stable-archive-keyring.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy
fi

echo "==> ttyd"
if [ ! -x /usr/local/bin/ttyd ]; then
    case "$(uname -m)" in
        x86_64) A=x86_64 ;; aarch64) A=aarch64 ;; *) A= ;;
    esac
    # GitHub has no IPv6, so on an IPv6-only server this download fails and
    # the distro package is used instead.
    if [ -n "$A" ] && curl -fsSL --connect-timeout 10 -o /usr/local/bin/ttyd.new \
        "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.$A"; then
        chmod 755 /usr/local/bin/ttyd.new
        mv /usr/local/bin/ttyd.new /usr/local/bin/ttyd
    else
        rm -f /usr/local/bin/ttyd.new
        apt-get install -y -qq ttyd
        ln -sf "$(command -v ttyd)" /usr/local/bin/ttyd
    fi
fi
/usr/local/bin/ttyd --version

echo "==> UI files -> $UIDIR"
mkdir -p "$UIDIR"
cp -r "$SRC/dist" "$SRC/src" "$SRC/vendor" "$SRC/build.sh" "$SRC/deploy" "$UIDIR/"
chmod -R a+rX "$UIDIR"
[ -s "$UIDIR/dist/index.html" ] || { echo "dist/index.html missing" >&2; exit 1; }

echo "==> /etc/webterm.conf"
if [ -s /etc/webterm.conf ]; then
    echo "    exists, keeping it"
else
    printf 'Terminal login user: '; read -r WT_USER
    stty -echo 2>/dev/null || true
    printf 'Terminal login password: '; read -r WT_PASS; echo
    stty echo 2>/dev/null || true
    [ -n "$WT_USER" ] && [ -n "$WT_PASS" ] || { echo "user and password are required" >&2; exit 1; }
    umask 077
    {
        echo "WEBTERM_PORT=$PORT"
        echo "WEBTERM_BIND=127.0.0.1"
        printf "WEBTERM_USER='%s'\n" "$(printf %s "$WT_USER" | sed "s/'/'\\\\''/g")"
        printf "WEBTERM_PASS='%s'\n" "$(printf %s "$WT_PASS" | sed "s/'/'\\\\''/g")"
        echo "WEBTERM_UI='$UIDIR'"
        [ -z "$RUNUSER" ] || echo "WEBTERM_CWD='$RUNHOME'"
        printf "WEBTERM_CREDENTIAL='%s'\n" "$(printf %s "$WT_USER:$WT_PASS" | sed "s/'/'\\\\''/g")"
    } > /etc/webterm.conf
    umask 022
fi
if [ -n "$RUNUSER" ]; then
    # keep the UI path and start folder in step with --user, even if the file already existed
    grep -q '^WEBTERM_UI=' /etc/webterm.conf || echo "WEBTERM_UI='$UIDIR'" >> /etc/webterm.conf
    sed -i '/^WEBTERM_CWD=/d' /etc/webterm.conf
    echo "WEBTERM_CWD='$RUNHOME'" >> /etc/webterm.conf
    chown root:"$RUNGROUP" /etc/webterm.conf
    chmod 640 /etc/webterm.conf
else
    chmod 600 /etc/webterm.conf
fi

echo "==> service"
install -m 755 "$SRC/deploy/webterm.sh" /usr/local/bin/webterm.sh
install -m 644 "$SRC/deploy/webterm.service" /etc/systemd/system/webterm.service
if [ -n "$RUNUSER" ]; then
    sed -i -e "s|^Environment=HOME=.*|Environment=HOME=$RUNHOME|" \
        -e "s|^Environment=PATH=.*|Environment=PATH=/usr/local/bin:/usr/bin:/bin|" \
        -e "/^Type=simple/a User=$RUNUSER\nGroup=$RUNGROUP" /etc/systemd/system/webterm.service
fi
systemctl daemon-reload
systemctl enable webterm.service >/dev/null
systemctl restart webterm.service

echo "==> Caddy for https://$HOST"
mkdir -p /var/log/caddy
chown caddy:caddy /var/log/caddy 2>/dev/null || true
# Stop rather than wipe out other sites this server's Caddy already serves.
OTHER=
[ -f /etc/caddy/Caddyfile ] && OTHER=$(grep -E '^[A-Za-z0-9*.-]+\.[A-Za-z]+[^{]*\{' /etc/caddy/Caddyfile | grep -vF "$HOST" || true)
if [ -n "$OTHER" ]; then
    echo "Caddy already serves other sites here; not replacing /etc/caddy/Caddyfile." >&2
    echo "The terminal itself is running on 127.0.0.1:$PORT. Add this site block by hand:" >&2
    sed -n "/^103-154-233-230/,\$p" "$SRC/deploy/Caddyfile" | sed "s/^103-154-233-230\.sslip\.io /$HOST /" >&2
    exit 1
fi
[ -f /etc/caddy/Caddyfile ] && [ ! -f /etc/caddy/Caddyfile.pre-webterm ] && \
    cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.pre-webterm
# The "servers { trusted_proxies ... }" block is dropped: older packaged Caddy
# rejects it, and it is not needed when Caddy only proxies to localhost.
sed -e '/^\tservers {/,/^\t}/d' -e "s/^103-154-233-230\.sslip\.io /$HOST /" "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
# A private (LAN) address cannot get a public certificate, so Caddy signs its own.
case "$HOST" in
    10-*|192-168-*|172-1[6-9]-*|172-2[0-9]-*|172-3[01]-*|10.*|192.168.*)
        sed -i "s/^$HOST {/$HOST {\n\ttls internal/" /etc/caddy/Caddyfile
        LAN=1 ;;
esac
caddy validate --config /etc/caddy/Caddyfile >/dev/null
systemctl enable caddy >/dev/null
systemctl restart caddy

sleep 2
systemctl is-active webterm.service caddy
echo
if [ -n "${LAN:-}" ]; then
    echo "Done. Open https://$HOST from this network. The certificate is Caddy's own,"
    echo "so the browser shows a warning the first time."
else
    echo "Done. Open https://$HOST (ports 80 and 443 must be open; the first"
    echo "certificate can take a minute)."
fi
