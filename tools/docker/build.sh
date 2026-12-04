#!/bin/sh
# Builds the server's image on this computer and names it itsyncs:local. Nothing is published.
# People who only want to run the server do not need this: compose.yaml downloads the image.
#
#   sh tools/docker/build.sh                          for this computer
#   sh tools/docker/build.sh --platform linux/arm64   for another kind of processor
#   sh tools/docker/build.sh --tag itsyncs:0.1.0      one more name for the image
#
# Whatever follows the name of the script is given to the build. Options need `docker buildx`.
# Without buildx and without options, `docker compose` builds the image.
set -eu
cd "$(dirname "$0")/../.."
revision=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)

if docker buildx version >/dev/null 2>&1; then
  docker buildx build \
    --file packages/server-app/docker/Dockerfile \
    --build-arg "REVISION=$revision" \
    --tag itsyncs:local \
    --load \
    "$@" .
elif [ "$#" -eq 0 ]; then
  docker compose -f compose.yaml -f compose.build.yaml build --build-arg "REVISION=$revision"
else
  echo "This computer's Docker has no buildx, which the options need. Install the buildx plugin," >&2
  echo "or run the script without options." >&2
  exit 1
fi
echo
echo "Built itsyncs:local ($revision). Start it with:"
echo "  docker compose -f compose.yaml -f compose.build.yaml up -d"
