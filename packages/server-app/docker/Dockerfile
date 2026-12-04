# The server's image, for amd64 and arm64.
#
# People do not build it: they pull ghcr.io/raiz-toff/itsyncs, as docs/INSTALL-DOCKER.md says.
# To build it from the source, in the top folder:
#   sh tools/docker/build.sh
# or, which is the same:
#   docker compose -f compose.yaml -f compose.build.yaml build
#
# Nothing in the image is compiled for one kind of processor: the store is the SQLite inside Node,
# and the packages from outside are plain JavaScript. So the first stage runs on the processor of
# the computer that builds, whatever the image is for, and the second stage runs no command at all.
# An arm64 image is built on an amd64 computer without emulation. The build needs BuildKit, which
# `docker compose` and `docker buildx` bring with them.

# The Node version of .node-version.
FROM --platform=$BUILDPLATFORM node:24.22.3-slim AS build
WORKDIR /src
COPY . .
# The install runs no package's scripts (.npmrc). Only the server and its page are compiled.
RUN npm ci \
  && npx tsc -b packages/server-app packages/admin-web packages/admin-web/build packages/admin-web/demo \
  && node packages/admin-web/dist/build/build.js \
  && npm ci --omit=dev --workspace=@obsidockd/server-app --include-workspace-root=false
# /out is what the image adds to the Node image, laid out as it will be there.
# The user the server runs as has no rights, no home folder and no shell. The data folder belongs
# to that user, and to nobody else. A new volume takes that over from the image.
RUN set -eu; \
  mkdir -p /out/app /out/etc /out/usr/local/bin; \
  cp LICENSE /out/app/; \
  cp -R node_modules /out/app/node_modules; \
  for name in protocol server-core server-store sync-rules server-app; do \
    mkdir -p "/out/app/packages/$name/dist"; \
    cp "packages/$name/package.json" "/out/app/packages/$name/"; \
    cp -R "packages/$name/dist/src" "/out/app/packages/$name/dist/src"; \
  done; \
  mkdir -p /out/app/packages/server-app/docker /out/app/packages/admin-web/dist; \
  cp packages/server-app/docker/start.mjs /out/app/packages/server-app/docker/; \
  cp -R packages/admin-web/dist/web /out/app/packages/admin-web/dist/web; \
  chmod 0555 /out/app/packages/server-app/dist/src/cli.js; \
  ln -s /app/packages/server-app/dist/src/cli.js /out/usr/local/bin/itsyncs; \
  printf '#!/bin/sh\nexec itsyncs setup-code\n' > /out/usr/local/bin/setup-code; \
  printf '#!/bin/sh\nexec itsyncs reset-code\n' > /out/usr/local/bin/reset-code; \
  chmod 0555 /out/usr/local/bin/setup-code /out/usr/local/bin/reset-code; \
  cp /etc/passwd /etc/group /out/etc/; \
  echo 'itsyncs:x:10001:10001::/nonexistent:/usr/sbin/nologin' >> /out/etc/passwd; \
  echo 'itsyncs:x:10001:' >> /out/etc/group; \
  install -d -o 10001 -g 10001 -m 0700 /out/data /out/run/itsyncs

FROM node:24.22.3-slim
ARG REVISION=unknown
# The label "source" links the image to its repository on GitHub's registry.
LABEL org.opencontainers.image.title="ItSyncs" \
      org.opencontainers.image.description="Self-hosted sync for Obsidian: the server, with its admin page" \
      org.opencontainers.image.source="https://github.com/raiz-toff/ItSyncs" \
      org.opencontainers.image.url="https://github.com/raiz-toff/ItSyncs" \
      org.opencontainers.image.documentation="https://github.com/raiz-toff/ItSyncs/blob/main/docs/README.md" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="0.2.0" \
      org.opencontainers.image.revision="${REVISION}"
# ITSYNCS_RUNS_IN tells the server that it runs in this image, so its page shows the commands that
# fit: `docker exec itsyncs reset-code`, and the steps of an update with Docker.
ENV NODE_ENV=production \
    ITSYNCS_RUNS_IN=docker
WORKDIR /app
COPY --from=build /out/ /
USER 10001:10001
EXPOSE 8080
VOLUME ["/data"]
# The server stops by itself on SIGTERM: it finishes what it is writing and closes the store. That
# can take 20 seconds, so stop it with `docker stop --time 40`, or with the compose file, which says so.
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["itsyncs", "health"]
# The server, and after its start a few plain words about what to do next.
CMD ["node", "/app/packages/server-app/docker/start.mjs"]
