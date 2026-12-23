tiers_nl='
'
[ "${#tiers_nl}" = 1 ] || return 0; :
tiers_off() { :
  [ -z "${TIERS_DELEGATE-}" ] || return 1; :
  tiers_dir=${TIERS_DATA_DIR:-${CLAUDE_PLUGIN_DATA-}}; :
  case $tiers_dir in
    /*) ;;
    *) return 1 ;;
  esac
  case $tiers_dir in
    *..*|*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._\ -]*) return 1 ;;
  esac
  [ -e "$tiers_dir/delegate.json" ] || return 0; :
  [ -f "$tiers_dir/delegate.json" ] || return 1; :
  tiers_cfg=; :
  while IFS= read -r tiers_line || [ -n "$tiers_line" ]; do
    tiers_cfg=$tiers_cfg$tiers_line'
'
  done < "$tiers_dir/delegate.json" || return 1; :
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
_tiers_main() { :
  [ -f "$TIERS_HOOKS/guard.js" ] && [ -r "$TIERS_HOOKS/guard.js" ] || return 0; :
  tiers_lc=${LC_ALL-}; :
  tiers_had=${LC_ALL+1}; :
  LC_ALL=C; :
  tiers_off && { trap - EXIT; exec cat >/dev/null; }
  if [ -n "$tiers_had" ]; then LC_ALL=$tiers_lc; else unset LC_ALL; fi
}
[ "${1-}" = --lib ] && return 0; :
_tiers_main
