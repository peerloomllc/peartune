#!/bin/bash
# Privileged .deb updater for the PearTune desktop host (apply slice 4 of
# proposals/2026-07-31-desktop-update-apply.md).
#
# Runs as ROOT via pkexec, which asks for the computer's password first. The .deb
# postinst makes this root-owned (0755).
#
# It installs only what PeerLoom signed, only the peartune-desktop package and only a
# newer version than the installed one.
#
# Usage (from the host's deb applier):
#   pkexec /opt/PearTune/updater-helper.sh <debPath> <sha256> <user> <version>
# with <debPath>.sha256 and <debPath>.sha256.sig beside the .deb. The checksum and the
# version are taken from the signed file and the package, the two arguments stay for
# hosts that pass them.

set -euo pipefail

DEB="${1:-}"
TARGET_USER="${3:-}"
here=/opt/PearTune

log () { echo "$(date -u +%FT%TZ) [peartune-updater] $*"; }

# pkexec records the calling uid; fall back to it so the unit gets restarted for the
# right person even if the caller did not say who they were.
if [ -z "$TARGET_USER" ] && [ -n "${PKEXEC_UID:-}" ]; then
  TARGET_USER="$(getent passwd "$PKEXEC_UID" | cut -d: -f1)"
fi

# 1. Root-owned copies, so nothing can change between the checks and the install.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
for f in "$DEB" "$DEB.sha256" "$DEB.sha256.sig"; do
  [ -f "$f" ] || { log "no file at '$f'; REFUSING"; exit 1; }
  cp "$f" "$WORK/"
done
DEB="$WORK/$(basename "$DEB")"

ELECTRON_RUN_AS_NODE=1 "$here/peartune-desktop" "$here/resources/app.asar/vendor/host/update-verify.js" "$DEB" \
  || { log "REFUSING"; exit 1; }
[ "$(dpkg-deb -f "$DEB" Package)" = peartune-desktop ] || { log "that is not a peartune-desktop package; REFUSING"; exit 1; }
VERSION="$(dpkg-deb -f "$DEB" Version)"
dpkg --compare-versions "$VERSION" gt "$(dpkg-query -W -f '${Version}' peartune-desktop)" \
  || { log "$VERSION is not newer than the installed version; REFUSING"; exit 1; }
log "verified v$VERSION; installing for '${TARGET_USER:-unknown}'"

# 2. Install. The systemd unit's ExecStart is a stable /opt path, so an upgrade
#    needs no unit re-template. dpkg refuses a downgrade by default and real updates
#    only ever go up, so there are no --force flags here.
if dpkg -i "$DEB"; then
  log "dpkg installed v$VERSION"
else
  log "dpkg -i FAILED for v$VERSION"
  exit 1
fi

# 3. Restart LAST. Restarting the unit tears down its cgroup - which contains the
#    host that called us AND this helper - so doing it any earlier could interrupt
#    an in-flight dpkg. --no-block enqueues the restart and returns immediately, so
#    systemd is free to kill us on the way down while still bringing the unit back
#    on the new version.
if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  TARGET_UID="$(id -u "$TARGET_USER" 2>/dev/null || true)"
  if [ -n "$TARGET_UID" ]; then
    log "restarting peartune-host for $TARGET_USER (uid $TARGET_UID)"
    runuser -u "$TARGET_USER" -- env "XDG_RUNTIME_DIR=/run/user/$TARGET_UID" \
      systemctl --user restart --no-block peartune-host.service 2>/dev/null || true
  fi
else
  log "no target user to restart; the new version starts on the next service restart"
fi

log "update to v$VERSION complete"
