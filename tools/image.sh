#!/usr/bin/env bash
# Build (and optionally push) the static site's image from the current commit. Usage: tools/image.sh web [--push]
#   SWEETSPOT_REGISTRY  where the image goes, e.g. registry.example.org (default: localhost, which can't be pushed)
#   SWEETSPOT_PRIVATE   a folder of extra pictures with their SOURCES.json, for a site that isn't shared
#   SWEETSPOT_DIGEST    a file to write the pushed image's digest to
# Everything is put together in a temporary copy: nothing private or generated lands in this checkout.
# Refuses a dirty tree, and a tag that already exists in the registry (docs/browser/design.md, Hosting).
set -euo pipefail
export LC_ALL=C  # the container sorts as C; compare in the same order
site="${1:?usage: tools/image.sh web [--push]}"; push="${2:-}"
cd "$(git rev-parse --show-toplevel)"
registry="${SWEETSPOT_REGISTRY:-localhost}"; private="${SWEETSPOT_PRIVATE:-}"; image="$registry/sweetspot-$site"
[[ -z "$(git status --porcelain)" ]] || { echo "refused: the working tree has uncommitted changes" >&2; exit 1; }
[[ "$push" != "--push" || "$registry" != localhost ]] || { echo "refused: set SWEETSPOT_REGISTRY to push" >&2; exit 1; }
tag="$(git rev-parse --short=12 HEAD)"
if [[ "$registry" != localhost ]]; then
  accept='application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json,application/vnd.docker.distribution.manifest.list.v2+json'
  code="$(curl -s -o /dev/null -w '%{http_code}' -I -H "Accept: $accept" "https://$registry/v2/sweetspot-$site/manifests/$tag" || true)"
  [[ "$code" == "404" ]] || { echo "refused: $image:$tag answered HTTP $code (exists, or registry unreachable)" >&2; exit 1; }
fi
if [[ "$site" == "web" ]]; then tools/build_web.sh; fi
stage="$(mktemp -d)"; trap 'rm -rf "$stage"' EXIT
git archive HEAD | tar -x -C "$stage"
expected="$(cd "$stage/$site" && find . -type f)"
if [[ "$site" == "web" ]]; then
  if [[ -n "$private" ]]; then
    python "$stage/tools/hx_images.py" --add-private "$(realpath "$private")"
    expected+=$'\n'"$(cd "$private" && find . -type f ! -name SOURCES.json | sed 's|^\./|./img/hx/|')"
  fi
  "$stage/tools/build_web.sh" --no-check
  expected+=$'\n./data/effects_ms50gp.json\n./data/messages.json\n./data/hxone_models.json'
fi
podman build --build-arg "SITE=$site" -f "$stage/deploy/Containerfile" -t "$image:$tag" "$stage"
# only the app's files may be served (spec AC2)
served="$(podman run --rm --entrypoint sh "$image:$tag" -c 'cd /usr/share/nginx/html && find . -type f | sort')"
diff <(echo "$served") <(sort <<<"$expected") >&2 || { echo "refused: the image serves other files than the site's" >&2; exit 1; }
echo "built $image:$tag"
if [[ "$push" == "--push" ]]; then
  podman push --digestfile "$stage/digest" "$image:$tag"
  [[ -z "${SWEETSPOT_DIGEST:-}" ]] || cp "$stage/digest" "$SWEETSPOT_DIGEST"
  echo "pushed $image:$tag@$(cat "$stage/digest")"
fi
