#!/bin/sh
# Publishes the site to Cloudflare Pages. The Worker is the same one used locally: on Pages it is reached
# through a _worker.js next to the pages (wrangler joins its files) and still answers every request first.
#   ./deploy.sh           publish
#   ./deploy.sh CMD...    run another wrangler command for the published site, e.g. d1 execute DB --remote ...
set -e
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist
cp -r public dist/site && cp -r src dist/src && echo 'export { default } from "../src/worker.js";' > dist/site/_worker.js && cp wrangler.pages.toml dist/wrangler.toml
cd dist
if [ $# -gt 0 ]; then exec npx wrangler "$@"; fi
exec npx wrangler pages deploy --branch main --commit-dirty=true
