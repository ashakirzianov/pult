#!/usr/bin/env bash
# Builds Pult's server from this checkout and runs it as a systemd user service of this Linux
# machine. How to use it, and how to go back by hand: docs/operations/linux-server.md.
set -euo pipefail

SERVICE=pult-server
SWITCH=pult-server-switch
ROOT="$HOME/.local/share/pult-server"
VERSIONS="$ROOT/versions"
SETTINGS="$ROOT/settings"
UNIT_FILE="$HOME/.config/systemd/user/$SERVICE.service"
CHECKOUT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Without a login session nothing sets it, and `systemctl --user` needs it.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

usage() {
  cat <<'USAGE'
usage: scripts/linux-server.sh install [--host <address>] [--port <port>] [--base-dir <dir>]
       scripts/linux-server.sh update

  --host       the address the server listens on, 127.0.0.1 by default
  --port       3773 by default
  --base-dir   the server's home, ~/.t3 by default
  --changeset  with either: this tree's changeset, where it is no monore checkout
USAGE
}

say() { printf '[linux-server] %s\n' "$*"; }
die() {
  printf '[linux-server] %s\n' "$*" >&2
  exit 1
}

# The checkout's changeset, or --changeset in a tree the monore CLI does not know.
changeset() {
  if [ -n "$1" ]; then
    printf '%s\n' "$1"
    return
  fi
  local status
  status="$(monore -C "$CHECKOUT" status --json)" ||
    die "monore cannot say this checkout's changeset. In a tree that is no checkout, give --changeset."
  node -e '
    const { changes, head } = JSON.parse(process.argv[1]);
    if (changes.length > 0) {
      console.error("[linux-server] The checkout has edits no changeset holds. Commit or undo them.");
      process.exit(1);
    }
    console.log(head.replace("sha256:", "").slice(0, 12));
  ' "$status"
}

enable_linger() {
  local user
  user="$(id -un)"
  [ "$(loginctl show-user "$user" --property=Linger --value 2>/dev/null)" = yes ] ||
    loginctl enable-linger --no-ask-password "$user" ||
    die "The service would stop at sign-out. Run \`sudo loginctl enable-linger $user\`, then this again."
  # Lingering starts the user's manager in its own time.
  for _ in $(seq 20); do
    systemctl --user show-environment >/dev/null 2>&1 && return
    sleep 0.5
  done
  die "The systemd user manager of $user does not answer."
}

# Builds the server into $VERSIONS/<name>, complete or not there at all.
build() {
  local target="$VERSIONS/$1" partial="$VERSIONS/$1.partial" email
  if [ -d "$target" ]; then
    say "$1 is built already."
    return
  fi
  command -v cargo >/dev/null || die "No cargo: the resource monitor needs Rust."
  cd "$CHECKOUT"
  export T3CODE_DESKTOP_BRAND=apps/pult/desktop/src/brand.ts
  vp i --frozen-lockfile -- --yes </dev/null
  vp run build:resource-monitor
  vp run --filter t3 build

  # Without the brand the server is T3 Code's, with its analytics and its updates.
  email="$(node -e 'import(process.argv[1]).then((m) => console.log(m.default.server.checkpointEmail))' \
    "$CHECKOUT/$T3CODE_DESKTOP_BRAND")"
  grep -rqF --include='*.mjs' "$email" apps/server/dist ||
    die "The build does not carry Pult's brand. Nothing was installed."

  rm -rf "$partial"
  mkdir -p "$VERSIONS"
  # The server's production dependencies, by the lockfile, in a folder that needs no checkout.
  pnpm --filter t3 --prod --config.inject-workspace-packages=true deploy "$partial"
  # The build whole: a deploy packs it as npm would, leaving out what ignore files name.
  rm -rf "$partial/dist"
  cp -R apps/server/dist "$partial/dist"
  mkdir -p "$partial/dist/resource-monitor"
  cp native/resource-monitor/target/release/t3-resource-monitor "$partial/dist/resource-monitor/"
  # Its own Node, the one its native modules were built for.
  cp "$(node -p process.execPath)" "$partial/node"
  mv "$partial" "$target"
}

write_unit() {
  mkdir -p "$(dirname "$UNIT_FILE")"
  cat >"$UNIT_FILE" <<UNIT
[Unit]
Description=Pult's server
# Retry for ever: at boot the address to listen on may not be there yet.
StartLimitIntervalSec=0

[Service]
# As Pult.app starts its server (apps/pult/desktop/src/brand.ts, serverTelemetryDefault).
Environment=T3CODE_TELEMETRY_ENABLED=false
ExecStart=$ROOT/current/node $ROOT/current/dist/bin.mjs serve --host $PULT_SERVER_HOST --port $PULT_SERVER_PORT --base-dir $PULT_SERVER_BASE_DIR
Restart=always
RestartSec=5
# The server ends its own children; a helper killed for memory does not stop it.
KillMode=mixed
OOMPolicy=continue

[Install]
WantedBy=default.target
UNIT
}

point() { # <link> <version>
  ln -sfn "versions/$2" "$ROOT/$1.new"
  mv -T "$ROOT/$1.new" "$ROOT/$1"
}

# Runs as the transient unit $SWITCH, outside the service's control group: stopping the service
# ends every process in that group, the terminal or the thread that asked for this among them.
switch() {
  local name="$1" old="" database
  # shellcheck source=/dev/null
  . "$SETTINGS"
  database="$PULT_SERVER_BASE_DIR/userdata/statev2.sqlite"
  if [ -L "$ROOT/current" ]; then
    old="$(basename "$(readlink "$ROOT/current")")"
    systemctl --user stop "$SERVICE"
  fi
  if [ -n "$old" ] && [ "$old" != "$name" ]; then
    rm -rf "$ROOT/database.new"
    # A server that never came up has no database, and must not keep the next one out.
    if ! mkdir -m 700 "$ROOT/database.new" ||
      { [ -e "$database" ] && ! cp "$database"* "$ROOT/database.new/"; }; then
      systemctl --user start "$SERVICE"
      die "The database could not be copied, so $old runs on."
    fi
    rm -rf "$ROOT/database"
    mv "$ROOT/database.new" "$ROOT/database"
    point previous "$old"
  fi
  point current "$name"
  write_unit
  systemctl --user daemon-reload
  systemctl --user enable "$SERVICE"
  systemctl --user start "$SERVICE"
  for _ in $(seq 120); do
    if curl -fsS -o /dev/null "http://$PULT_SERVER_HOST:$PULT_SERVER_PORT/.well-known/t3/environment" 2>/dev/null; then
      say "$name runs and answers on $PULT_SERVER_HOST:$PULT_SERVER_PORT."
      remove_old_versions
      return
    fi
    sleep 1
  done
  die "$name does not answer after two minutes. Before another update, see \`journalctl --user -u $SERVICE\` or go back by hand (docs/operations/linux-server.md)."
}

remove_old_versions() {
  local current previous folder
  current="$(basename "$(readlink "$ROOT/current")")"
  previous="$(basename "$(readlink "$ROOT/previous" || true)")"
  for folder in "$VERSIONS"/*; do
    case "$(basename "$folder")" in
      "$current" | "$previous") ;;
      *) rm -rf "$folder" ;;
    esac
  done
}

run_switch() {
  say "Switching in the unit $SWITCH. Its log: journalctl --user -u $SWITCH"
  systemd-run --user --quiet --collect --wait --unit="$SWITCH" \
    bash "$CHECKOUT/scripts/linux-server.sh" switch "$1" ||
    die "The switch failed: journalctl --user -u $SWITCH"
  say "$1 is installed and running."
}

main() {
  local command="${1:-}" name="" host=127.0.0.1 port=3773 base_dir="$HOME/.t3"
  [ $# -eq 0 ] || shift
  if [ "$command" = switch ]; then
    switch "$1"
    return
  fi
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || { usage >&2; exit 2; }
    case "$command $1" in
      "install --host") host="$2" ;;
      "install --port") port="$2" ;;
      "install --base-dir") base_dir="$2" ;;
      "install --changeset" | "update --changeset") name="$2" ;;
      *) usage >&2; exit 2 ;;
    esac
    shift 2
  done
  case "$command" in install | update) ;; *) usage >&2; exit 2 ;; esac
  [ "$(uname -s)" = Linux ] || die "This installs a systemd service, on Linux only."
  case "$HOME$host$port$base_dir" in
    *[!A-Za-z0-9._/-]*) die "A path or address with a character other than letters, digits and . _ / - is not handled." ;;
  esac

  if [ "$command" = update ]; then
    [ -L "$ROOT/current" ] || die "Nothing is installed: run install first."
  elif [ -f "$SETTINGS" ]; then
    # shellcheck source=/dev/null
    . "$SETTINGS"
    # The kept database is this home's, and the page's way back restores it there.
    [ "$PULT_SERVER_BASE_DIR" = "$base_dir" ] ||
      die "It is installed with --base-dir $PULT_SERVER_BASE_DIR. To change that, stop $SERVICE and remove $ROOT first."
  fi
  name="$(changeset "$name")"
  if [ "$command" = update ] && [ "$(readlink "$ROOT/current")" = "versions/$name" ]; then
    die "$name is the installed one. Move the checkout first: monore goto."
  fi
  enable_linger
  build "$name"
  if [ "$command" = install ]; then
    printf '%s\n' "PULT_SERVER_HOST=$host" "PULT_SERVER_PORT=$port" "PULT_SERVER_BASE_DIR=$base_dir" >"$SETTINGS"
  fi
  run_switch "$name"
}

main "$@"
