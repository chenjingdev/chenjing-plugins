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
[ "${1-}" = --lib ] && return 0

pact_lc=${LC_ALL-}
pact_had=${LC_ALL+1}
LC_ALL=C
pact_in=
while IFS= read -r pact_line; do
  pact_in=$pact_in$pact_line'
'
done
pact_in=$pact_in$pact_line
if pact_idle "${pact_in%'
'}"; then
  exit 0
fi
if [ -n "$pact_had" ]; then LC_ALL=$pact_lc; else unset LC_ALL; fi
{ exec node "$PACT_HOOKS/guard.mjs"; } <<PACT_INPUT
$pact_in
PACT_INPUT
printf '%s\n' '[pact] 훅이 입력을 guard.mjs에 넘기지 못해 이 호출을 막았다. 임시 폴더에 쓸 수 있는지 확인하고 다시 실행한다.' >&2
exit 2
