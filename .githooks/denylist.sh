# Sourced by pre-commit and commit-msg (not a hook itself). The private denylist lives outside the repo:
# GROKBOT_DISPATCHER_DENYLIST, or ~/.config/grokbot-dispatcher/denylist.txt. Without one the hooks do nothing.
# Messages never show a denylisted string or the denylist's own path (it may hold your user name).

DENYLIST=${GROKBOT_DISPATCHER_DENYLIST:-${HOME:-${USERPROFILE:-}}/.config/grokbot-dispatcher/denylist.txt}
HOOKS_DIR=$(dirname "$0")

# denylist_scan <mode> <file> [awk args...]: run the scan; exit 0 when clean, block the commit otherwise.
denylist_scan() {
  mode=$1
  what=$2
  shift 2
  case $(head -c 2 "$DENYLIST" | od -An -tx1 | tr -d ' \n') in
    fffe | feff)
      echo "Commit blocked: your private denylist is saved as UTF-16; save it as UTF-8 so the hooks can read it." >&2
      exit 1
      ;;
  esac
  out=$(LC_ALL=C awk -v mode="$mode" "$@" -f "$HOOKS_DIR/denylist-scan.awk" "$DENYLIST" "$DENYLIST_INPUT")
  rc=$?
  [ "$rc" -eq 0 ] && return 0
  if [ "$rc" -eq 1 ]; then
    echo "Commit blocked: a string from your private denylist appears in $what:" >&2
    printf '%s\n' "$out" >&2
    printf '%s\n' 'Use a neutral example instead (Alex, C:\Users\me, /Users/me, the ids in test/fixtures.js).' >&2
  else
    echo "Commit blocked: the denylist check failed to run (awk exit $rc)." >&2
  fi
  exit 1
}
