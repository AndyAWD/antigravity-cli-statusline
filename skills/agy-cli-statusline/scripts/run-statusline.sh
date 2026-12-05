#!/bin/sh
# Antigravity CLI statusline & hooks stateless dynamic Node.js launcher (POSIX /bin/sh)
# Automatically adapts when users upgrade or switch Node.js versions (e.g. v24 -> v26).

case "$0" in
  */*) _self_dir="${0%/*}"; [ -n "$_self_dir" ] || _self_dir="/" ;;
  *) _self_dir="." ;;
esac
HOOK_DIR=$(CDPATH= cd -- "$_self_dir" && pwd)
TARGET_SCRIPT="$HOOK_DIR/statusline-quota.mjs"
HOOK_EVENT=""
IS_HOOK_MODE=0
if [ "${1:-}" = "--hook-target" ] && [ -n "${2:-}" ]; then
  IS_HOOK_MODE=1
  TARGET_SCRIPT="$2"
  HOOK_EVENT="${3:-}"
  shift 2
  if [ -n "$HOOK_EVENT" ] && [ "$#" -gt 0 ]; then
    shift 1
  fi
fi

NO_SYS="${STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS:-0}"

is_valid_node() {
  cand="$1"
  [ -n "$cand" ] || return 1
  [ -f "$cand" ] && [ ! -d "$cand" ] && [ -x "$cand" ] || return 1
  bname="${cand##*/}"
  case "$bname" in
    electron|Electron|antigravity|Antigravity)
      return 1
      ;;
  esac
  case "$cand" in
    *".app/"*|*"/Antigravity/resources/"*|*"/antigravity/resources/"*|*"/electron/dist/"*|*"/Electron Helper"*)
      return 1
      ;;
  esac
  return 0
}

BEST_VER_NODE=""
BEST_MAJ=-1
BEST_MIN=-1
BEST_PAT=-1

parse_dec() {
  raw="$1"
  [ -n "$raw" ] || return 1
  case "$raw" in
    *[!0-9]*) return 1 ;;
  esac
  while [ "${#raw}" -gt 1 ]; do
    case "$raw" in
      0*) raw="${raw#0}" ;;
      *) break ;;
    esac
  done
  printf '%s' "$raw"
}

consider_ver_node() {
  ver_name="$1"
  cand_node="$2"
  is_valid_node "$cand_node" || return 1

  vcore="$ver_name"
  case "$vcore" in
    v*|V*) vcore="${vcore#?}" ;;
  esac
  vcore="${vcore%%-*}"
  vcore="${vcore%%+*}"
  [ -n "$vcore" ] || return 1

  case $- in *f*) had_noglob=1 ;; *) had_noglob=0 ;; esac
  set -f
  old_ifs="$IFS"
  IFS='.'
  set -- $vcore
  IFS="$old_ifs"
  [ "$had_noglob" -eq 0 ] && set +f

  [ "$#" -ge 1 ] && [ "$#" -le 3 ] || return 1
  maj=$(parse_dec "${1:-}") || return 1
  min=$(parse_dec "${2:-0}") || return 1
  pat=$(parse_dec "${3:-0}") || return 1

  is_newer=0
  if [ "$maj" -gt "$BEST_MAJ" ]; then
    is_newer=1
  elif [ "$maj" -eq "$BEST_MAJ" ]; then
    if [ "$min" -gt "$BEST_MIN" ]; then
      is_newer=1
    elif [ "$min" -eq "$BEST_MIN" ] && [ "$pat" -gt "$BEST_PAT" ]; then
      is_newer=1
    fi
  fi

  if [ "$is_newer" -eq 1 ]; then
    BEST_MAJ="$maj"
    BEST_MIN="$min"
    BEST_PAT="$pat"
    BEST_VER_NODE="$cand_node"
  fi
  return 0
}

reset_best_ver() {
  BEST_VER_NODE=""
  BEST_MAJ=-1
  BEST_MIN=-1
  BEST_PAT=-1
}

scan_ver_dir_unix() {
  scan_base="$1"
  rel_bin="$2"
  [ -n "$scan_base" ] && [ -d "$scan_base" ] || return 0
  for d in "$scan_base/"*; do
    [ -d "$d" ] || continue
    consider_ver_node "${d##*/}" "$d/$rel_bin" || true
  done
}

scan_homebrew_keg_unix() {
  brew_opt_dir="$1"
  [ -n "$brew_opt_dir" ] && [ -d "$brew_opt_dir" ] || return 0
  for d in "$brew_opt_dir/node@"*; do
    [ -d "$d" ] || continue
    bname="${d##*/}"
    ver_part="${bname#node@}"
    [ -n "$ver_part" ] || continue
    consider_ver_node "$ver_part" "$d/bin/node" || true
  done
}

scan_nvm_prefix() {
  nvm_base="$1"
  prefix="$2"
  [ -n "$prefix" ] || return 1
  case "$prefix" in
    v*|V*) clean_prefix="${prefix#?}" ;;
    *) clean_prefix="$prefix" ;;
  esac
  [ -n "$clean_prefix" ] || return 1

  reset_best_ver
  for d in "$nvm_base/versions/node/"*; do
    [ -d "$d" ] || continue
    bname="${d##*/}"
    case "$bname" in
      "v$clean_prefix"|"v$clean_prefix".*|"V$clean_prefix"|"V$clean_prefix".*|"$clean_prefix"|"$clean_prefix".*)
        consider_ver_node "$bname" "$d/bin/node"
        ;;
    esac
  done
  [ -n "$BEST_VER_NODE" ]
}

trim_alias_line() {
  val="$1"
  tab=$(printf '\t')
  cr=$(printf '\r')
  while [ -n "$val" ]; do
    case "$val" in
      ' '*|"$tab"*|"$cr"*) val="${val#?}" ;;
      *) break ;;
    esac
  done
  while [ -n "$val" ]; do
    case "$val" in
      *' '|*"$tab"|*"$cr") val="${val%?}" ;;
      *) break ;;
    esac
  done
  printf '%s' "$val"
}

resolve_nvm_default() {
  nvm_base="${NVM_DIR:-${HOME:-}/.nvm}"
  [ -n "$nvm_base" ] && [ "$nvm_base" != "/.nvm" ] || return 1
  alias_file="$nvm_base/alias/default"
  [ -f "$alias_file" ] || return 1

  IFS= read -r target < "$alias_file" || true
  target=$(trim_alias_line "$target")
  depth=0
  while [ -n "$target" ] && [ "$depth" -lt 5 ]; do
    case "$target" in
      node|stable)
        return 1
        ;;
    esac
    if is_valid_node "$nvm_base/versions/node/$target/bin/node"; then
      NODE_BIN="$nvm_base/versions/node/$target/bin/node"
      return 0
    fi
    if scan_nvm_prefix "$nvm_base" "$target"; then
      NODE_BIN="$BEST_VER_NODE"
      return 0
    fi
    if [ -f "$nvm_base/alias/$target" ]; then
      IFS= read -r next_target < "$nvm_base/alias/$target" || true
      next_target=$(trim_alias_line "$next_target")
      [ "$next_target" = "$target" ] && break
      target="$next_target"
      depth=$((depth + 1))
      continue
    fi
    break
  done
  return 1
}

NODE_BIN=""

# 0. Explicit override for diagnostics or custom setups
if [ -n "${STATUSLINE_NODE_BIN:-}" ] && is_valid_node "$STATUSLINE_NODE_BIN"; then
  NODE_BIN="$STATUSLINE_NODE_BIN"
fi

# 1. Fast POSIX PATH traversal (<1ms, skips invalid/embedded hits and continues)
if [ -z "$NODE_BIN" ] && [ -n "${PATH:-}" ]; then
  case $- in *f*) had_noglob=1 ;; *) had_noglob=0 ;; esac
  set -f
  old_ifs="$IFS"
  IFS=':'
  for pdir in $PATH; do
    case "$pdir" in
      ""|"."|"./"*) continue ;;
    esac
    cand="$pdir/node"
    if is_valid_node "$cand"; then
      NODE_BIN="$cand"
      break
    fi
  done
  IFS="$old_ifs"
  [ "$had_noglob" -eq 0 ] && set +f
fi

# 2. Explicitly configured defaults (NVM alias/default, fnm default, Homebrew unversioned)
if [ -z "$NODE_BIN" ]; then
  resolve_nvm_default || true
fi

if [ -z "$NODE_BIN" ]; then
  for fnm_alias in \
    "${FNM_DIR:-}/aliases/default/bin/node" \
    "${XDG_DATA_HOME:-}/fnm/aliases/default/bin/node" \
    "${HOME:-}/.local/share/fnm/aliases/default/bin/node" \
    "${HOME:-}/Library/Application Support/fnm/aliases/default/bin/node"; do
    case "$fnm_alias" in
      /aliases/*|/fnm/*|/.local/*|/Library/*) continue ;;
    esac
    if is_valid_node "$fnm_alias"; then
      NODE_BIN="$fnm_alias"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ] && [ "$NO_SYS" != "1" ]; then
  for cand in \
    "${HOMEBREW_PREFIX:-}/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/opt/homebrew/opt/node/bin/node" \
    "/usr/local/opt/node/bin/node"; do
    case "$cand" in
      /bin/node) continue ;;
    esac
    if is_valid_node "$cand"; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

# 3. Direct versioned installation directories sorted numerically by SemVer (prefer highest over minimal-PATH shims)
if [ -z "$NODE_BIN" ]; then
  reset_best_ver
  nvm_base="${NVM_DIR:-${HOME:-}/.nvm}"
  if [ -n "$nvm_base" ] && [ "$nvm_base" != "/.nvm" ]; then
    scan_ver_dir_unix "$nvm_base/versions/node" "bin/node"
  fi
  if [ -n "${FNM_DIR:-}" ]; then
    scan_ver_dir_unix "$FNM_DIR/node-versions" "installation/bin/node"
  fi
  if [ -n "${XDG_DATA_HOME:-}" ]; then
    scan_ver_dir_unix "$XDG_DATA_HOME/fnm/node-versions" "installation/bin/node"
    scan_ver_dir_unix "$XDG_DATA_HOME/mise/installs/node" "bin/node"
  fi
  if [ -n "${HOME:-}" ]; then
    scan_ver_dir_unix "$HOME/.local/share/fnm/node-versions" "installation/bin/node"
    scan_ver_dir_unix "$HOME/Library/Application Support/fnm/node-versions" "installation/bin/node"
    scan_ver_dir_unix "$HOME/.local/share/mise/installs/node" "bin/node"
    scan_ver_dir_unix "$HOME/.volta/tools/image/node" "bin/node"
    scan_ver_dir_unix "$HOME/.asdf/installs/nodejs" "bin/node"
    scan_ver_dir_unix "$HOME/.nodenv/versions" "bin/node"
    scan_ver_dir_unix "$HOME/.proto/tools/node" "bin/node"
  fi
  if [ -n "${VOLTA_HOME:-}" ]; then
    scan_ver_dir_unix "$VOLTA_HOME/tools/image/node" "bin/node"
  fi
  if [ -n "${MISE_DATA_DIR:-}" ]; then
    scan_ver_dir_unix "$MISE_DATA_DIR/installs/node" "bin/node"
  fi
  if [ -n "${ASDF_DATA_DIR:-}" ]; then
    scan_ver_dir_unix "$ASDF_DATA_DIR/installs/nodejs" "bin/node"
  fi
  if [ -n "${NODENV_ROOT:-}" ]; then
    scan_ver_dir_unix "$NODENV_ROOT/versions" "bin/node"
  fi
  if [ -n "${PROTO_HOME:-}" ]; then
    scan_ver_dir_unix "$PROTO_HOME/tools/node" "bin/node"
  fi
  if [ -n "${N_PREFIX:-}" ]; then
    scan_ver_dir_unix "$N_PREFIX/n/versions/node" "bin/node"
  fi
  if [ "$NO_SYS" != "1" ]; then
    scan_ver_dir_unix "/usr/local/n/versions/node" "bin/node"
    if [ -n "${HOMEBREW_PREFIX:-}" ]; then
      scan_homebrew_keg_unix "$HOMEBREW_PREFIX/opt"
    fi
    scan_homebrew_keg_unix "/opt/homebrew/opt"
    scan_homebrew_keg_unix "/usr/local/opt"
  fi
  if [ -n "$BEST_VER_NODE" ]; then
    NODE_BIN="$BEST_VER_NODE"
  fi
fi

# 4. System binaries
if [ -z "$NODE_BIN" ] && [ "$NO_SYS" != "1" ]; then
  for cand in "/usr/bin/node" "/opt/local/bin/node"; do
    if is_valid_node "$cand"; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

# 5. Version-manager shims as final fallback
if [ -z "$NODE_BIN" ]; then
  for cand in \
    "${VOLTA_HOME:-}/bin/node" \
    "${HOME:-}/.volta/bin/node" \
    "${MISE_DATA_DIR:-}/shims/node" \
    "${XDG_DATA_HOME:-}/mise/shims/node" \
    "${HOME:-}/.local/share/mise/shims/node" \
    "${ASDF_DATA_DIR:-}/shims/node" \
    "${HOME:-}/.asdf/shims/node" \
    "${NODENV_ROOT:-}/shims/node" \
    "${HOME:-}/.nodenv/shims/node" \
    "${PROTO_HOME:-}/shims/node" \
    "${HOME:-}/.proto/shims/node"; do
    case "$cand" in
      /bin/node|/shims/node|/.volta/*|/.local/*|/.asdf/*|/.nodenv/*|/.proto/*) continue ;;
    esac
    if is_valid_node "$cand"; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

if [ -n "$NODE_BIN" ]; then
  if [ -n "$HOOK_EVENT" ]; then
    exec "$NODE_BIN" "$TARGET_SCRIPT" "$HOOK_EVENT"
  fi
  exec "$NODE_BIN" "$TARGET_SCRIPT" "$@"
fi

if [ "$HOOK_EVENT" = "Stop" ]; then
  printf '%s\n' '{"decision":"allow"}'
  exit 0
fi
if [ "$IS_HOOK_MODE" = "1" ]; then
  printf '%s\n' '{}'
  exit 0
fi

printf '%s\n' '[Statusline] Node.js not found - install Node.js to resume'
exit 0
