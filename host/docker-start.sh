#!/bin/sh
# Starts the host in the container.
#
# With PEARTUNE_RUN_AS=<uid>:<gid> it runs as that user instead of root. The Umbrel listing
# sets it (umbrel/docker-compose.yml). A server from before that has files that belong to
# root, so the first start hands the data folder over. It does so only when that user can
# read the whole music folder: otherwise songs would go missing, and the host stays root
# and says which file is in the way. Checked again at every start until it works.
set -e

if [ -z "$PEARTUNE_RUN_AS" ] || [ "$(id -u)" != 0 ]; then
  exec node /app/host/index.js
fi

uid="${PEARTUNE_RUN_AS%:*}"
as_user () { setpriv --reuid "$uid" --regid "${PEARTUNE_RUN_AS#*:}" --clear-groups -- "$@"; }

# The music folders in use, one per line. Nothing when the music comes from another server.
music_folders () {
  node -e '
    const { SourceStore } = require("/app/host/source")
    const { PEARTUNE_DATA: dataDir, PEARTUNE_MUSIC: musicDir, PEARTUNE_NAVIDROME_URL: url } = process.env
    const s = new SourceStore({ dataDir, musicDir, env: url ? { subsonic: { url } } : null }).active()
    if (s.kind === "folder") console.log(s.roots.join("\n"))'
}

# The first file or folder the user cannot read, leaving out what the library leaves out
# too: hidden files, and links that point nowhere (-L sees those as links).
first_unreadable () {
  as_user find -L "$1" -mindepth 1 \( -name '.*' -o -name lost+found \) -prune \
    -o ! -type l \( ! -readable -o -type d ! -executable \) -print -quit 2>/dev/null || true
}

if [ -n "$(find "$PEARTUNE_DATA" ! -user "$uid" -print -quit)" ]; then
  blocked="$(music_folders | while IFS= read -r dir; do
    [ -d "$dir" ] || continue
    if ! as_user test -r "$dir" -a -x "$dir"; then echo "$dir"; break; fi
    f="$(first_unreadable "$dir")"
    if [ -n "$f" ]; then echo "$f"; break; fi
  done)"
  if [ -n "$blocked" ]; then
    echo "PearTune: user $uid cannot read $blocked, so PearTune keeps running as root. Make your music readable for everyone and restart PearTune to change that."
    exec node /app/host/index.js
  fi
  if ! chown -R "$PEARTUNE_RUN_AS" "$PEARTUNE_DATA"; then
    echo "PearTune: $PEARTUNE_DATA cannot be handed to user $uid, so PearTune keeps running as root."
    exec node /app/host/index.js
  fi
  # The two files PearTune itself wrote for Home Assistant, so it can still update them.
  for f in "$PEARTUNE_HA_CONFIG/packages/peartune.yaml" "$PEARTUNE_HA_CONFIG/configuration.yaml.peartune-backup"; do
    if [ -n "$PEARTUNE_HA_CONFIG" ] && [ -f "$f" ]; then chown -h "$PEARTUNE_RUN_AS" "$f" || true; fi
  done
  echo "PearTune: now runs as user $uid instead of root."
fi

exec setpriv --reuid "$uid" --regid "${PEARTUNE_RUN_AS#*:}" --clear-groups -- node /app/host/index.js
