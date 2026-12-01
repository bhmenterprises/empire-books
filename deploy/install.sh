#!/usr/bin/env bash
# Installs the Books next to Funding OS on this server. Normally started by
# "sudo funding-os install-books", which sets up GitHub access first.
#
#   /srv/books/repo          the code (read-only GitHub deploy key)
#   /var/lib/books           the books database (copied daily into Funding OS backups)
#   /etc/books/books.env     settings and shared secrets
#
# It listens only on 127.0.0.1; Funding OS passes /books/ (administrators only) through to it.
# It reads invoices and payments from the Revenue Engine, receipts from Receipts and wins from the
# Money Desk, each with that app's own shared secret on this server. Nothing for Brandon to type.
set -euo pipefail

APP_USER="books"
BASE="/srv/books"
DATA="/var/lib/books"
CONF="/etc/books"
ENV_FILE="$CONF/books.env"
FUNDING_ENV="/etc/funding-os/funding.env"
RECEIPTS_ENV="/etc/receipts/receipts.env"
MONEY_WING_ENV="/etc/money-wing/money-wing.env"
DEPLOY_KEY="/root/.ssh/books_deploy"
PORT="10300"

say() { printf '\n== %s\n' "$*"; }
die() { printf 'STOPPED: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = "0" ] || die "Run with sudo."
[ -f "$DEPLOY_KEY" ] || die "The GitHub deploy key is missing at $DEPLOY_KEY. Run: sudo funding-os install-books"
[ -f "$FUNDING_ENV" ] || die "Funding OS isn't installed on this server yet; the Books run behind it."
command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || die "Node 24 is needed (Funding OS installs it)."

setting() { [ -f "$2" ] || return 0; sed -n "s/^$1=['\"]\{0,1\}\(.*\)['\"]\{0,1\}\$/\1/p" "$2" | tail -1 | sed "s/['\"]\$//"; }
random() { head -c 32 /dev/urandom | base64 | tr -d '/+=\n' | head -c 44; }
set_in() { # NAME VALUE FILE GROUP
  local tmp; tmp="$(mktemp "$3.XXXX")"
  grep -v "^$1=" "$3" > "$tmp" || true
  printf "%s='%s'\n" "$1" "$2" >> "$tmp"
  chown root:"$4" "$tmp"; chmod 640 "$tmp"; mv "$tmp" "$3"
}

say "Installing sqlite3 (used for the daily backup copy)"
command -v sqlite3 >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq sqlite3 >/dev/null

say "Creating the books user and folders"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$BASE" --shell /usr/sbin/nologin "$APP_USER"
install -d -m 755 -o "$APP_USER" -g "$APP_USER" "$BASE"
install -d -m 700 -o "$APP_USER" -g "$APP_USER" "$DATA" "$BASE/.ssh"
install -d -m 750 -o root -g "$APP_USER" "$CONF"
install -m 600 -o "$APP_USER" -g "$APP_USER" "$DEPLOY_KEY" "$BASE/.ssh/id_ed25519"
ssh-keyscan -t ed25519 github.com 2>/dev/null > "$BASE/.ssh/known_hosts"
chown "$APP_USER:$APP_USER" "$BASE/.ssh/known_hosts"

say "Getting the code"
GIT="sudo -u $APP_USER -H env GIT_SSH_COMMAND=\"ssh -i $BASE/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=$BASE/.ssh/known_hosts\""
if [ -d "$BASE/repo/.git" ]; then
  eval "$GIT git -C $BASE/repo fetch --quiet origin main" && eval "$GIT git -C $BASE/repo reset --quiet --hard origin/main"
else
  eval "$GIT git clone --quiet git@github.com:bhmenterprises/empire-books.git $BASE/repo"
fi

say "Settings"
PROXY="$(setting BOOKS_PROXY_SECRET "$FUNDING_ENV")"
[ ${#PROXY} -ge 32 ] || { PROXY="$(random)"; set_in BOOKS_PROXY_SECRET "$PROXY" "$FUNDING_ENV" funding; }
[ -f "$ENV_FILE" ] || printf '# Books settings (managed by deploy/install.sh)\n' > "$ENV_FILE"
set_in NODE_ENV production "$ENV_FILE" "$APP_USER"
set_in BOOKS_PORT "$PORT" "$ENV_FILE" "$APP_USER"
set_in BOOKS_DB "$DATA/books.sqlite" "$ENV_FILE" "$APP_USER"
set_in BOOKS_PROXY_SECRET "$PROXY" "$ENV_FILE" "$APP_USER"
grep -q '^BOOKS_URL=' "$FUNDING_ENV" || set_in BOOKS_URL "http://127.0.0.1:$PORT" "$FUNDING_ENV" funding
REVENUE_SECRET="$(setting REVENUE_PROXY_SECRET "$FUNDING_ENV")"
if [ ${#REVENUE_SECRET} -ge 32 ]; then
  REVENUE_URL="$(setting REVENUE_ENGINE_URL "$FUNDING_ENV")"
  set_in REVENUE_ENGINE_URL "${REVENUE_URL:-http://127.0.0.1:10100}" "$ENV_FILE" "$APP_USER"
  set_in REVENUE_PROXY_SECRET "$REVENUE_SECRET" "$ENV_FILE" "$APP_USER"
else echo "The Revenue Engine isn't installed, so invoices aren't in the books until it is (then run this again)."; fi
RECEIPTS_SECRET="$(setting RECEIPTS_PROXY_SECRET "$FUNDING_ENV")"
if [ ${#RECEIPTS_SECRET} -ge 32 ]; then
  RECEIPTS_URL="$(setting RECEIPTS_URL "$FUNDING_ENV")"
  set_in RECEIPTS_URL "${RECEIPTS_URL:-http://127.0.0.1:10200}" "$ENV_FILE" "$APP_USER"
  set_in RECEIPTS_PROXY_SECRET "$RECEIPTS_SECRET" "$ENV_FILE" "$APP_USER"
else echo "Receipts isn't installed, so expenses aren't in the books until it is (then run this again)."; fi
DESK_KEY="$(setting DESK_KEY "$MONEY_WING_ENV")"; [ -n "$DESK_KEY" ] || DESK_KEY="$(setting ACQ_DESK_KEY "$MONEY_WING_ENV")"
if [ -n "$DESK_KEY" ]; then
  set_in MONEY_DESK_URL "http://127.0.0.1:8710" "$ENV_FILE" "$APP_USER"
  set_in MONEY_DESK_KEY "$DESK_KEY" "$ENV_FILE" "$APP_USER"
else echo "The Money Wing isn't installed, so Money Desk wins aren't in the books until it is (then run this again)."; fi

say "Installing the books command, the service and automatic updates"
install -m 755 "$BASE/repo/deploy/books" /usr/local/bin/books
for unit in books.service books-update.service books-update.timer; do install -m 644 "$BASE/repo/deploy/$unit" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl enable --now books >/dev/null
systemctl restart books
systemctl enable --now books-update.timer >/dev/null
systemctl restart funding-os 9>&- || true

say "Checking"
for _ in $(seq 1 20); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/healthz" && break; sleep 1; done
curl -fs -o /dev/null "http://127.0.0.1:$PORT/healthz" || die "The Books didn't start. See: sudo books logs"
cat <<DONE

The Books are running. They fill in from your apps within a minute, then every 30 minutes.
Open your Funding OS address /books/ to see them.
DONE
