#!/usr/bin/env bash
# Prepare web/ for serving (design "Layout in the repo"): copy the data files the page fetches into web/data/
# (gitignored; one source of truth each), then run the browser checks. Usage: tools/build_web.sh [--no-check]
#   src/sweetspot/data/effects_ms50gp.json   -> web/data/effects_ms50gp.json  (the effect table)
#   docs/browser/messages.json     -> web/data/messages.json        (template ids and browser texts)
#   src/sweetspot/data/hxone_models.json     -> web/data/hxone_models.json    (HX One model data, tools/gen_hx_models.py)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
mkdir -p web/data
cp src/sweetspot/data/effects_ms50gp.json web/data/effects_ms50gp.json
cp docs/browser/messages.json web/data/messages.json
cp src/sweetspot/data/hxone_models.json web/data/hxone_models.json
echo "copied the effect table, the message table and the HX One model data into web/data/"
if [[ "${1:-}" != "--no-check" ]]; then
  node --test webtests/static.test.js webtests/messages.test.js
fi
