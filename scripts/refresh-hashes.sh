#!/usr/bin/env bash
# Refreshes what a version bump leaves stale. Renovate runs this; see renovate.json.
set -euo pipefail

name=${1:?usage: scripts/refresh-hashes.sh <kotlin-lsp|pi>}
cd "$(dirname "$0")/.."

case $name in
kotlin-lsp) node scripts/refresh-kotlin-lsp-hashes.ts ;;
pi) nix flake update pi ;;
*)
	echo "Unknown dependency: $name" >&2
	exit 2
	;;
esac
