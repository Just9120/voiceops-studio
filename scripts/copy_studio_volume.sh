#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 || ! $1 =~ ^[[:alnum:]][[:alnum:]_.-]+$ || ! $2 =~ ^[[:alnum:]][[:alnum:]_.-]+$ || $1 == "$2" || ! $3 =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf 'Usage: %s SOURCE_VOLUME EMPTY_TARGET_VOLUME LOCAL_IMAGE_ID\n' "$0" >&2
  exit 2
fi
source=$1 target=$2 image=$3

# A maintenance procedure must have stopped all volume consumers before invoking this copy.
for volume in "$source" "$target"; do
  kind=$(docker volume inspect --format '{{.Driver}}:{{if .Options}}custom{{else}}plain{{end}}' "$volume")
  [[ $kind == local:plain ]] || { printf 'Expected an ordinary local volume: %s\n' "$volume" >&2; exit 3; }
  consumers=$(docker ps -q --filter "volume=$volume")
  [[ -z $consumers ]] || { printf 'Volume is in use: %s\n' "$volume" >&2; exit 4; }
done
docker image inspect "$image" >/dev/null

docker run --rm --pull never --network none --read-only --user 0:0 --entrypoint /bin/sh \
  --mount "type=volume,src=$source,dst=/source,readonly,volume-nocopy" \
  --mount "type=volume,src=$target,dst=/target,volume-nocopy" \
  "$image" -ec '
    test -n "$(find /source -mindepth 1 -maxdepth 1 -print -quit)" || { echo "Source volume is empty" >&2; exit 5; }
    test -z "$(find /target -mindepth 1 -maxdepth 1 -print -quit)" || { echo "Target volume is not empty" >&2; exit 6; }
    cp -a /source/. /target/
  '
