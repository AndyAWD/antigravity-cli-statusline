#!/bin/sh
case "$0" in
  */*) _self_dir="${0%/*}"; [ -n "$_self_dir" ] || _self_dir="/" ;;
  *) _self_dir="." ;;
esac
HOOK_SCRIPT_DIR=$(CDPATH= cd -- "$_self_dir" && pwd)
exec /bin/sh "$HOOK_SCRIPT_DIR/../../skills/agy-cli-statusline/scripts/run-statusline.sh" --hook-target "$HOOK_SCRIPT_DIR/record-session.mjs" "${1:-}"
