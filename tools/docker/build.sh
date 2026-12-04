#!/bin/sh
# Builds the server's image on this computer and names it itsyncs:local. Nothing is published.
#
#   sh tools/docker/build.sh                 for this computer
#   sh tools/docker/build.sh --platform linux/arm64
#                                            for another kind of processor (Docker with buildx)
#
# Whatever follows the name of the script is given to `docker build`.
set -eu
cd "$(dirname "$0")/../.."
revision=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
docker build \
  --file packages/server-app/docker/Dockerfile \
  --build-arg "REVISION=$revision" \
  --tag itsyncs:local \
  "$@" .
echo
echo "Built itsyncs:local ($revision). Start it with:  docker compose up -d"
