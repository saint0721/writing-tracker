#!/bin/sh
# main.js for Obsidian = core.js (shared with the CLI) + plugin.part.js (the panel). Edit those two, not main.js.
set -e
cd "$(dirname "$0")/obsidian-plugin"
{ sed -n '/__CORE__/q;p' plugin.part.js; cat core.js | grep -v "^'use strict';"; sed '1,/__CORE__/d' plugin.part.js; } > main.js
cp ../manifest.json manifest.json  # the root manifest (what Obsidian reads from a release) is the one to edit
echo "built obsidian-plugin/main.js"
