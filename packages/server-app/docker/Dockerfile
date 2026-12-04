# The server's image, for amd64 and arm64. Build it from the top folder of the source:
#   sh tools/docker/build.sh
# or, which is the same:
#   docker build -f packages/server-app/docker/Dockerfile -t itsyncs:local .
#
# Nothing in the image is compiled for one kind of processor: the store is the SQLite inside Node,
# and the one package from outside (ws) is plain JavaScript.

# The Node version of .node-version.
FROM node:24.22.3-slim AS build
WORKDIR /src
COPY . .
# The install runs no package's scripts (.npmrc). Only the server and its page are compiled.
RUN npm ci \
  && npx tsc -b packages/server-app packages/admin-web packages/admin-web/build packages/admin-web/demo \
  && node packages/admin-web/dist/build/build.js \
  && npm ci --omit=dev --workspace=@obsidockd/server-app --include-workspace-root=false

FROM node:24.22.3-slim
ARG REVISION=unknown
LABEL org.opencontainers.image.title="itsyncs" \
      org.opencontainers.image.description="Self-hosted sync for Obsidian vaults" \
      org.opencontainers.image.licenses="AGPL-3.0-only"       org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/LICENSE ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/protocol/package.json ./packages/protocol/
COPY --from=build /src/packages/protocol/dist/src ./packages/protocol/dist/src
COPY --from=build /src/packages/server-core/package.json ./packages/server-core/
COPY --from=build /src/packages/server-core/dist/src ./packages/server-core/dist/src
COPY --from=build /src/packages/server-store/package.json ./packages/server-store/
COPY --from=build /src/packages/server-store/dist/src ./packages/server-store/dist/src
COPY --from=build /src/packages/sync-rules/package.json ./packages/sync-rules/
COPY --from=build /src/packages/sync-rules/dist/src ./packages/sync-rules/dist/src
COPY --from=build /src/packages/server-app/package.json ./packages/server-app/
COPY --from=build /src/packages/server-app/dist/src ./packages/server-app/dist/src
COPY --from=build /src/packages/server-app/docker/start.mjs ./packages/server-app/docker/
COPY --from=build /src/packages/admin-web/dist/web ./packages/admin-web/dist/web
# The data folder belongs to the user the server runs as, and to nobody else. A new volume takes
# that over from the image.
RUN printf '#!/bin/sh\nexec itsyncs setup-code\n' > /usr/local/bin/setup-code \
  && printf '#!/bin/sh\nexec itsyncs reset-code\n' > /usr/local/bin/reset-code \
  && chmod 0555 /usr/local/bin/setup-code /usr/local/bin/reset-code \
  && ln -s /app/packages/server-app/dist/src/cli.js /usr/local/bin/itsyncs \
  && chmod 0555 /app/packages/server-app/dist/src/cli.js \
  && groupadd --gid 10001 itsyncs \
  && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin itsyncs \
  && install -d -o 10001 -g 10001 -m 0700 /data /run/itsyncs
USER 10001:10001
EXPOSE 8080
VOLUME ["/data"]
# The server stops by itself on SIGTERM: it finishes what it is writing and closes the store. That
# can take 20 seconds, so stop it with `docker stop --time 40`, or with the compose file, which says so.
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["itsyncs", "health"]
# The server, and after its start a few plain words about what to do next.
CMD ["node", "/app/packages/server-app/docker/start.mjs"]
