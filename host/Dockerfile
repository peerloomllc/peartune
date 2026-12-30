# PearTune host as a container, for Umbrel (and any Docker host).
#
# Port 8741, NOT 8731: the PearCircle seeder already publishes 8731 on Umbrel,
# and two PeerLoom apps on one box cannot share a port.
#
# Build with host/build-image.sh, not a bare `docker build`. The host depends on
# @peerloom/host (../peerloom-host, outside this repo), so the script stages a
# context holding peartune/{host,protocol,client} and peerloom-host/ side by side,
# and every COPY below is relative to that staged directory.
#
# Simpler than PearCircle's seeder image on purpose: the seeder has to stage a
# Bare runtime + a bare-pack'd worklet bundle because it runs the APP's worklet.
# The PearTune host is plain Node - it is a server, not a peer of the app - so
# there is no Bare payload to stage and no cross-arch prebuild dance.

FROM node:24-bookworm-slim

# Runtime libs the slim image lacks but the hypercore stack's native addons need:
#   libatomic1      - rocksdb-native links libatomic.so.1
#   ca-certificates - TLS for anything we fetch later (Navidrome adapter, m2)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libatomic1 \
 && rm -rf /var/lib/apt/lists/*

# A per-arch STATIC ffmpeg, the deferred half of DECISIONS 2026-07-14: the folder
# adapter's transcoder was landed then but the binary was left out of the image until
# the client could request a transcode. The client can now (worklet/quality.js), and
# without this an unplayable container (.wma) silently falls back to raw bytes the
# phone cannot decode - the "shows in the app, player says paused" bug of 2026-08-14.
#
# A static build over apt's ffmpeg for the reasons docs/transcode-capacity.md
# measured: the metapackage nearly doubles the image while this is ~10% growth, and
# the static build ran ~3.7x faster than the distro build on the same CPU. Pinned by
# sha256, so the moving "release" URL cannot change bytes under us - when John
# VanSickle ships a new release the checksum fails LOUDLY and we bump on purpose
# (the pinned 7.0.2 then lives on under /ffmpeg/old-releases/).
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl xz-utils \
 && case "$TARGETARCH" in \
      amd64) FF_SHA=abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67 ;; \
      arm64) FF_SHA=f4149bb2b0784e30e99bdda85471c9b5930d3402014e934a5098b41d0f7201b1 ;; \
      *) echo "no static ffmpeg pinned for $TARGETARCH" && exit 1 ;; \
    esac \
 && ( { curl -fsSL -o /tmp/ffmpeg.tar.xz "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${TARGETARCH}-static.tar.xz" \
        && echo "$FF_SHA  /tmp/ffmpeg.tar.xz" | sha256sum -c - ; } \
   || { curl -fsSL -o /tmp/ffmpeg.tar.xz "https://johnvansickle.com/ffmpeg/old-releases/ffmpeg-7.0.2-${TARGETARCH}-static.tar.xz" \
        && echo "$FF_SHA  /tmp/ffmpeg.tar.xz" | sha256sum -c - ; } ) \
 && tar -xJf /tmp/ffmpeg.tar.xz -C /tmp \
 && mv /tmp/ffmpeg-*-static/ffmpeg /usr/local/bin/ffmpeg \
 && rm -rf /tmp/ffmpeg.tar.xz /tmp/ffmpeg-*-static \
 && apt-get purge -y curl xz-utils \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && /usr/local/bin/ffmpeg -hide_banner -version | head -1

# WHAT THIS IMAGE IS, in the labels the registry reads.
#
# `org.opencontainers.image.source` is the one that does work rather than decorate:
# GitHub links a container package to a repository from it, and without it the package
# floats unattached. That is why
# github.com/peerloomllc/peartune/pkgs/container/peartune-host returns 404 while the
# image itself is public and pullable - the package exists, it just belongs to nothing.
# Found while sweeping PearCinema, which had the identical gap.
#
# Linking also gives the package page this repo's README instead of a bare listing, puts
# it in the repo sidebar, and lets it inherit the repo's visibility rather than carrying
# its own.
#
# A LABEL ONLY REACHES THE REGISTRY ON THE NEXT PUSH, so this fixes nothing until the
# next host image ships.
#
# No version label: the tag and the digest already carry that, and a hardcoded one here
# would be a second place to forget.
LABEL org.opencontainers.image.source="https://github.com/peerloomllc/peartune" \
      org.opencontainers.image.url="https://peerloomllc.com/peartune/" \
      org.opencontainers.image.title="PearTune host" \
      org.opencontainers.image.description="Serves a self-hosted music library to the PearTune apps over a direct encrypted peer-to-peer connection." \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# THE HOST'S OWN MANIFEST, not the repo root's. The root package.json is the
# PHONE APP (React Native, Expo, expo-audio), and building from it:
#   1. FAILED OUTRIGHT - the root runs `postinstall: patch-package` for the app's
#      expo-audio patch, patch-package is a devDependency, and `--omit=dev` then
#      installs no patch-package and tries to run it anyway. Exit 127.
#   2. dragged React Native and Expo into a server image with no use for either.
#
# NEVER "fix" that with --ignore-scripts. It also skips the native postinstalls
# the hypercore stack needs, and you get a runtime that half-works and then
# aborts - the long PearCal debug detour, in a container this time.
#
# @peerloom/host is a file: dependency (file:../../peerloom-host, relative to
# host/). Three things about installing it here, each learned by the build failing:
#
#   1. npm ci CANNOT RUN IN /app. The lock records the link as ../../peerloom-host,
#      and from /app the `..` clamps at /, so npm ci refuses the lock with a
#      misleading EUSAGE "can only install with an existing package-lock.json"
#      (measured 2026-09-17). So it installs one level deeper, in /build/app, where
#      ../../peerloom-host is /peerloom-host, and node_modules moves to /app after.
#   2. The link becomes a REAL COPY of the package's package.json and src/, the same
#      thing desktop/scripts/prepack.js does. A copied package resolves hyperdht,
#      corestore and the rest from /app/node_modules - host/package.json lists every
#      one it requires - so the image holds ONE hypercore stack, not two.
#   3. /peerloom-host and /build are deleted in the same layer, so a moved symlink
#      can never point at nothing.
#
# Deps first, so a code change does not re-resolve the tree. package.json lands at
# /app so host/, client/ and protocol/ all resolve up into /app/node_modules.
COPY peerloom-host/package.json /peerloom-host/package.json
COPY peerloom-host/src/ /peerloom-host/src/
COPY peartune/host/package.json peartune/host/package-lock.json /build/app/
RUN cd /build/app \
 && npm ci --omit=dev --no-audit --no-fund \
 && rm node_modules/@peerloom/host \
 && mkdir -p node_modules/@peerloom/host \
 && cp -r /peerloom-host/package.json /peerloom-host/src node_modules/@peerloom/host/ \
 && mv node_modules package.json package-lock.json /app/ \
 && rm -rf /build /peerloom-host

COPY peartune/protocol/ ./protocol/
COPY peartune/client/ ./client/
COPY peartune/host/ ./host/

# Containerized defaults. Bind the dashboard on all interfaces so Umbrel's
# app_proxy can reach it on the Docker network - the proxy is what gates access
# behind the Umbrel login, which is why the dashboard has no auth of its own
# (same posture as the PearCircle seeder). Outside a proxy, do NOT expose this
# port to a LAN: it is a revoke button and a pairing QR.
ENV PEARTUNE_HTTP_HOST=0.0.0.0 \
    PEARTUNE_HTTP_PORT=8741 \
    PEARTUNE_DATA=/data \
    PEARTUNE_MUSIC=/music \
    PEARTUNE_NAME="My Library"

# /data holds the host identity seed (0600) and the grant store. Losing it means
# every device must re-pair, and leaking it means someone can impersonate the
# library. /music is mounted read-only by the compose file.
VOLUME /data
VOLUME /music
EXPOSE 8741

# Runs the host, as PEARTUNE_RUN_AS when that is set.
CMD ["sh", "/app/host/docker-start.sh"]
