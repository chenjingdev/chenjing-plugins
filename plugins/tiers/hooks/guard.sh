tiers_nl='
'
case ${#tiers_nl} in
  1) ;;
  *) return 0 ;;
esac
case ${BASH_VERSION:+b} in
  b) unset -f read printf test command; : ;;
esac
tiers_off() { :
  case ${TIERS_DELEGATE-} in
    ?*) return 1 ;;
  esac
  tiers_dir=${TIERS_DATA_DIR:-${CLAUDE_PLUGIN_DATA-}}; :
  case $tiers_dir in
    /*) ;;
    *) return 1 ;;
  esac
  case $tiers_dir in
    *..*|*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._\ -]*) return 1 ;;
  esac
  test "${#tiers_dir}" -le 512 || return 1; :
  test -e "$tiers_dir/delegate.json" || return 0; :
  test -f "$tiers_dir/delegate.json" || return 1; :
  case ${BASH_VERSION:+b}${ZSH_VERSION:+z} in
    b|z) ;;
    *) return 1 ;;
  esac
  tiers_cfg=; :
  { while IFS= read -r -u 3 tiers_line || test -n "$tiers_line"; do
    tiers_cfg=$tiers_cfg$tiers_line'
'
  done; } 3< "$tiers_dir/delegate.json" || return 1; :
  case $tiers_cfg in
    *\\*|*enforce*) return 1 ;;
    *'"enabled": false'*|*'"enabled":false'*) ;;
    *enabled*) return 1 ;;
    *) return 0 ;;
  esac
  case ${tiers_cfg#*enabled} in
    *enabled*) return 1 ;;
  esac
  return 0; :
}
tiers_done() { :
  test "$1" -lt 126 && { trap - EXIT; exit "$1"; }
  printf '%s\n' "[tiers] the hook got no verdict from guard.js and blocked this call (exit $1). Check that another process can be started, then run it again." >&2; :
  exit 2; :
}
_tiers_main() { :
  test -f "$TIERS_HOOKS/guard.js" && test -r "$TIERS_HOOKS/guard.js" || return 0; :
  tiers_lc=${LC_ALL-}; :
  tiers_had=${LC_ALL+1}; :
  LC_ALL=C; :
  tiers_off && { trap - EXIT; exec /bin/cat >/dev/null; }
  if test -n "$tiers_had"; then LC_ALL=$tiers_lc; else unset LC_ALL; fi
  case ${ZSH_VERSION:+z} in
    z) return 0 ;;
  esac
  trap 'exit 2' EXIT; :
  command node "$TIERS_HOOKS/guard.js"; tiers_done "$?"; :
  exit 2; :
}
test "${1-}" = --lib && return 0; :
_tiers_main
