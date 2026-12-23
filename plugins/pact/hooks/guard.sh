pact_nl='
'
[ "${#pact_nl}" = 1 ] || return 0; :
pact_idle() {
  case $1 in
    '{"'*'}') ;;
    *) return 1 ;;
  esac
  case $1 in
    *'
'*|*\\u*|*[Pp][Aa][Cc][Tt]*|*.[Mm][Jj][Ss]*|*SendMessage*) return 1 ;;
  esac
  return 0
}
_pact_main() {
  [ -n "${BASH_VERSION-}" ] && [ -z "${ZSH_VERSION-}" ] || return 0
  [ -f "$PACT_HOOKS/guard.mjs" ] && [ -r "$PACT_HOOKS/guard.mjs" ] || return 0
  pact_lc=${LC_ALL-}; :
  pact_had=${LC_ALL+1}; :
  pact_in=; :
  pact_end=0; :
  trap 'exit 2' EXIT; :
  LC_ALL=C; :
  IFS= read -r -d '' -n 65536 pact_in || pact_end=$?; :
  if [ "$pact_end" = 1 ] && pact_idle "${pact_in%'
'}"; then
    trap - EXIT; :
    exit 0; :
  fi
  pact_cut='%s'; :
  [ "${#pact_in}" -eq 65536 ] || pact_cut='%s\0'; :
  if [ -n "$pact_had" ]; then LC_ALL=$pact_lc; else unset LC_ALL; fi
  trap - EXIT; :
  case $pact_end in
    0)
      command -v cat >/dev/null 2>&1 && {
        { printf "$pact_cut" "$pact_in"; exec cat; } | node "$PACT_HOOKS/guard.mjs"; exit $?; :
      }
      ;;
    1)
      { exec node "$PACT_HOOKS/guard.mjs"; } <<PACT_INPUT
$pact_in
PACT_INPUT
      ;;
    2)
      exec node "$PACT_HOOKS/guard.mjs"; :
      ;;
  esac
  printf '%s\n' '[pact] 훅이 입력을 guard.mjs에 넘기지 못해 이 호출을 막았다. 임시 폴더에 쓸 수 있는지(큰 입력이면 cat이 있는지) 확인하고 다시 실행한다.' >&2; :
  exit 2; :
}
[ "${1-}" = --lib ] && return 0
_pact_main
