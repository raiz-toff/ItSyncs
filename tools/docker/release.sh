#!/bin/sh
# Builds the server's image for amd64 and arm64, starts it once to see that it runs, and publishes
# it to GitHub's registry as ghcr.io/raiz-toff/itsyncs:<version> and :latest.
#
# The usual way to publish is the workflow .github/workflows/release-image.yml, which runs this
# same script when a release is published on GitHub. Run the script by hand when that is not
# possible.
#
#   sh tools/docker/release.sh --dry-run     builds and starts the image, publishes nothing
#   sh tools/docker/release.sh               builds, starts, and publishes
#
#   --expect <version>   stop unless the source is exactly this version (the workflow gives the tag)
#   --image <name>       another name than ghcr.io/raiz-toff/itsyncs (for a fork, or a trial)
#
# It needs Docker with buildx. To publish by hand, log in first:
#   docker login ghcr.io -u <your GitHub name>
# The password is a personal access token (classic) with the scope write:packages.
#
# It refuses to publish when files are changed and not committed, and when the version is in the
# registry already: a published version is never replaced. Exit code 0: done. 1: refused or failed.
set -eu
cd "$(dirname "$0")/../.."

image=ghcr.io/raiz-toff/itsyncs
platforms=linux/amd64,linux/arm64
dry=no
expect=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry=yes ;;
    --expect) expect=${2:?--expect needs a version}; shift ;;
    --image) image=${2:?--image needs a name}; shift ;;
    *) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 64 ;;
  esac
  shift
done

version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' packages/plugin/manifest.json)
label=$(sed -n 's/.*org\.opencontainers\.image\.version="\([^"]*\)".*/\1/p' packages/server-app/docker/Dockerfile)
revision=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
description="Self-hosted sync for Obsidian: the server, with its admin page"
source=https://github.com/raiz-toff/ItSyncs

stop=no
# In a dry run a reason to refuse is said, and the build goes on.
refuse() {
  if [ "$dry" = yes ]; then echo "A real run would stop here: $1"; else echo "Not published: $1" >&2; stop=yes; fi
}

docker buildx version >/dev/null 2>&1 || { echo "This Docker has no buildx. Install the buildx plugin first." >&2; exit 1; }
[ -n "$version" ] || { echo "No version in packages/plugin/manifest.json." >&2; exit 1; }
[ "$label" = "$version" ] || refuse "the Dockerfile's label says $label, the manifest says $version. Write the same version in both."
[ -z "$expect" ] || [ "$expect" = "$version" ] || refuse "the release is $expect, but this source is version $version."
if [ "$revision" = unknown ]; then
  refuse "this folder is not a git checkout, so it is not known which source this is."
elif [ -n "$(git status --porcelain)" ]; then
  refuse "files are changed and not committed. Commit them, or put them away, then run this again."
fi
if docker buildx imagetools inspect "$image:$version" >/dev/null 2>&1; then
  refuse "$image:$version is in the registry already. A published version is never replaced: make a new version."
fi
[ "$stop" = no ] || exit 1

echo "ItSyncs $version ($revision) for $platforms"

builder=itsyncs-release-$$
check=itsyncs-release-check-$$
cleanup() {
  docker rm -f -v "$check" >/dev/null 2>&1 || true
  docker image rm "$check:amd64" "$check:arm64" >/dev/null 2>&1 || true
  docker buildx rm "$builder" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker buildx create --name "$builder" --driver docker-container >/dev/null

build() {
  docker buildx build --builder "$builder" \
    --file packages/server-app/docker/Dockerfile \
    --build-arg "REVISION=$revision" \
    --provenance=false --sbom=false \
    "$@" .
}

# Each platform alone, into this computer's Docker, and one start of it.
not_started=
for platform in $(echo "$platforms" | tr ',' ' '); do
  arch=${platform#linux/}
  echo
  echo "== $platform: build"
  build --platform "$platform" --tag "$check:$arch" --load
  if ! docker run --rm --platform "$platform" "$check:$arch" node --version >/dev/null 2>&1; then
    echo "== $platform: this computer cannot run this kind of processor, so the image was not started."
    not_started="$not_started $platform"
    continue
  fi
  echo "== $platform: start"
  docker run -d --name "$check" --platform "$platform" "$check:$arch" >/dev/null
  state=starting
  tries=0
  while [ "$tries" -lt 120 ]; do
    state=$(docker inspect --format '{{.State.Health.Status}}' "$check" 2>/dev/null || echo gone)
    [ "$state" = starting ] || break
    sleep 2
    tries=$((tries + 1))
  done
  if [ "$state" != healthy ]; then
    docker logs --tail 30 "$check" >&2 || true
    echo "Not published: the $platform image did not become healthy (it is $state)." >&2
    exit 1
  fi
  docker stop --time 40 "$check" >/dev/null
  code=$(docker inspect --format '{{.State.ExitCode}}' "$check")
  docker rm -v "$check" >/dev/null
  [ "$code" = 0 ] || { echo "Not published: the $platform image stopped with code $code." >&2; exit 1; }
  echo "== $platform: healthy, and it stopped cleanly."
done

echo
if [ "$dry" = yes ]; then
  echo "Dry run: nothing was published. A real run would publish:"
  echo "  $image:$version"
  echo "  $image:latest"
  [ -z "$not_started" ] || echo "Not started on this computer:$not_started"
  exit 0
fi

echo "== publish $image:$version and $image:latest"
if ! build --platform "$platforms" \
  --tag "$image:$version" --tag "$image:latest" \
  --annotation "index:org.opencontainers.image.source=$source" \
  --annotation "index:org.opencontainers.image.description=$description" \
  --annotation "index:org.opencontainers.image.licenses=AGPL-3.0-only" \
  --annotation "index:org.opencontainers.image.version=$version" \
  --push; then
  echo >&2
  echo "Not published. If the registry refused the login: docker login ghcr.io -u <your GitHub name>," >&2
  echo "with a personal access token (classic) that has the scope write:packages." >&2
  exit 1
fi
echo
echo "Published $image:$version and $image:latest."
[ -z "$not_started" ] || echo "Not started on this computer before it was published:$not_started"
echo "See it: docker buildx imagetools inspect $image:$version"
