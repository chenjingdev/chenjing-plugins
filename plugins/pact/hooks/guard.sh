pact_nl='
'
case ${#pact_nl} in
  1) ;;
  *) return 0 ;;
esac
case ${BASH_VERSION:+b} in
  b) unset -f read printf test command; : ;;
esac
pact_idle() { :
  case $1 in
    '{"'*'}') ;;
    *) return 1 ;;
  esac
  case $1 in
    *'
'*|*\\u*|*[Pp][Aa][Cc][Tt]*|*.[Mm][Jj][Ss]*|*SendMessage*) return 1 ;;
  esac
  return 0; :
}
pact_done() { :
  test "$1" -lt 126 && { trap - EXIT; exit "$1"; }
  printf '%s\n' "[pact] 훅이 guard.mjs의 판정을 받지 못해 이 호출을 막았다(끝 값 $1). 임시 폴더에 쓸 수 있는지, 프로세스를 더 만들 수 있는지 확인하고 다시 실행한다." >&2; :
  exit 2; :
}
_pact_main() { :
  test -n "${BASH_VERSION-}" && test -z "${ZSH_VERSION-}" || return 0; :
  test -f "$PACT_HOOKS/guard.mjs" && test -r "$PACT_HOOKS/guard.mjs" || return 0; :
  pact_lc=${LC_ALL-}; :
  pact_had=${LC_ALL+1}; :
  pact_in=; :
  pact_end=0; :
  trap 'exit 2' EXIT; :
  LC_ALL=C; :
  IFS= read -r -d '' -n 65536 pact_in || pact_end=$?; :
  if test "$pact_end" = 1 && pact_idle "${pact_in%'
'}"; then
    trap - EXIT; :
    exit 0; :
  fi
  pact_cut='%s'; :
  test "${#pact_in}" -eq 65536 || pact_cut='%s\0'; :
  if test -n "$pact_had"; then LC_ALL=$pact_lc; else unset LC_ALL; fi
  trap 'exit 2' XFSZ; :
  pact_rc=2; :
  case $pact_end in
    0)
      set -o pipefail; :
      { printf "$pact_cut" "$pact_in"; exec /bin/cat; } | { exec node "$PACT_HOOKS/guard.mjs"; }; pact_rc=$?; :
      ;;
    1)
      { command node "$PACT_HOOKS/guard.mjs"; pact_rc=$?; } <<PACT_INPUT
$pact_in
PACT_INPUT
      ;;
    2)
      command node "$PACT_HOOKS/guard.mjs"; pact_rc=$?; :
      ;;
  esac
  pact_done "$pact_rc"; :
  exit 2; :
}
test "${1-}" = --lib && return 0; :
_pact_main
