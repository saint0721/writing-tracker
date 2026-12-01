#!/bin/sh
# Copy the plugin into the Obsidian vault (a copy, not a symlink, so the vault's git backup stays self-contained).
set -e
VAULT="${WT_VAULT:-$HOME/Workspace/Obsidian}"  # set WT_VAULT to your vault
DEST="$VAULT/.obsidian/plugins/writing-tracker"
mkdir -p "$DEST"
"$(dirname "$0")/build.sh" >/dev/null
cp "$(dirname "$0")/obsidian-plugin/main.js" "$(dirname "$0")/obsidian-plugin/manifest.json" "$(dirname "$0")/obsidian-plugin/styles.css" "$DEST/"
echo "synced to $DEST"
