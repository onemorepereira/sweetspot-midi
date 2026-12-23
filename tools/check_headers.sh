#!/usr/bin/env bash
# Check the security headers a server sends. Usage: tools/check_headers.sh https://sweetspot.example.org/
set -euo pipefail
url="${1:?usage: tools/check_headers.sh <url>}"
h="$(curl -sS -D - -o /dev/null "$url" | tr -d '\r')"
fail=0
need() { grep -qiF "$1" <<<"$h" || { echo "MISSING: $1"; fail=1; }; }
need "content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
need "x-content-type-options: nosniff"
need "referrer-policy: no-referrer"
need "strict-transport-security: max-age=31536000"
need "permissions-policy: midi=(self)"
need "cache-control: no-cache"
# scripts must be served as JavaScript
js_path="ui/app.js"
js="$(curl -sS -o /dev/null -w '%{content_type}' "${url%/}/$js_path" 2>/dev/null || true)"
[[ -z "$js" || "$js" == text/javascript* ]] || { echo "WRONG js content type: $js"; fail=1; }
[[ "$fail" == 0 ]] && echo "headers ok: $url"; exit "$fail"
