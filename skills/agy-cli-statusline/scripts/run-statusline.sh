#!/bin/sh
# Antigravity CLI statusline stateless dynamic Node.js launcher (POSIX /bin/sh)
# Automatically adapts when users upgrade or switch Node.js versions (e.g. v24 -> v26).

HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TARGET_SCRIPT="$HOOK_DIR/statusline-quota.mjs"
NO_SYS="${STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS:-0}"

is_valid_node() {
  cand="$1"
  [ -n "$cand" ] || return 1
  [ -f "$cand" ] && [ -x "$cand" ] || return 1
  case "$cand" in
    *".app/"*|*electron*|*Electron*|*antigravity*|*Antigravity*)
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

  old_ifs="$IFS"
  IFS='.'
  set -- $vcore
  IFS="$old_ifs"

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
  nvm_base="${NVM_DIR:-$HOME/.nvm}"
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

# 1. Fast POSIX PATH lookup (<1ms)
path_node=$(command -v node 2>/dev/null || true)
if is_valid_node "$path_node"; then
  NODE_BIN="$path_node"
fi

# 2. Stable unversioned paths & version-manager shims
if [ -z "$NODE_BIN" ]; then
  if [ "$NO_SYS" != "1" ]; then
    for cand in \
      "/opt/homebrew/bin/node" \
      "/usr/local/bin/node" \
      "/usr/bin/node" \
      "/opt/local/bin/node"; do
      if is_valid_node "$cand"; then
        NODE_BIN="$cand"
        break
      fi
    done
  fi
fi

if [ -z "$NODE_BIN" ] && [ -n "${HOME:-}" ]; then
  for cand in \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" \
    "$HOME/Library/Application Support/fnm/aliases/default/bin/node" \
    "$HOME/.nodenv/shims/node"; do
    if is_valid_node "$cand"; then
      NODE_BIN="$cand"
      break
    fi
  done
fi

# 3. NVM default alias resolution
if [ -z "$NODE_BIN" ]; then
  resolve_nvm_default || true
fi

# 4. Version directory scan sorted numerically by SemVer (prefer highest installed version)
if [ -z "$NODE_BIN" ]; then
  reset_best_ver
  nvm_base="${NVM_DIR:-${HOME:-}/.nvm}"
  if [ -n "$nvm_base" ] && [ "$nvm_base" != "/.nvm" ] && [ -d "$nvm_base/versions/node" ]; then
    for d in "$nvm_base/versions/node/"*; do
      [ -d "$d" ] || continue
      consider_ver_node "${d##*/}" "$d/bin/node" || true
    done
  fi
  if [ -n "${HOME:-}" ]; then
    for fnm_base in \
      "$HOME/.local/share/fnm/node-versions" \
      "$HOME/Library/Application Support/fnm/node-versions"; do
      [ -d "$fnm_base" ] || continue
      for d in "$fnm_base/"*; do
        [ -d "$d" ] || continue
        consider_ver_node "${d##*/}" "$d/installation/bin/node" || true
      done
    done
  fi
  if [ "$NO_SYS" != "1" ] && [ -d "/usr/local/n/versions/node" ]; then
    for d in "/usr/local/n/versions/node/"*; do
      [ -d "$d" ] || continue
      consider_ver_node "${d##*/}" "$d/bin/node" || true
    done
  fi
  if [ -n "$BEST_VER_NODE" ]; then
    NODE_BIN="$BEST_VER_NODE"
  fi
fi

if [ -n "$NODE_BIN" ]; then
  exec "$NODE_BIN" "$TARGET_SCRIPT"
fi

printf '%s\n' '[Statusline] Node.js not found - install Node.js to resume'
exit 0
