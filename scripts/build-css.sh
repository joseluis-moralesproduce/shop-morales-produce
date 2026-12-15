#!/usr/bin/env bash
# Rebuild the site's stylesheet after adding or changing Tailwind classes in any HTML file.
set -euo pipefail
cd "$(dirname "$0")/.."
npx -y tailwindcss@3.4.19 -c tailwind.config.js -i styles/site.css \
  -o fresh_for_less_website_v11_complete/assets/site.css --minify
