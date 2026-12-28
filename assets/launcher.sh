#!/bin/sh
# PREGATE launcher (ARCHITECTURE §4.0, MULTI-HARNESS MH-15, MH-18, MH-19). `pregate setup` writes it as
# <DATA>/bin/pregate with the engine version below, and every registered hook execs it. For hook
# events it is the only answer to what the engine cannot report itself: a missing engine, a
# crash, SIGKILL/OOM, a hang, or an exit outside the protocol.

version=@ENGINE_VERSION@
# The launcher's own commands run on a PATH the harness cannot empty or shadow; the engine gets the
# caller's, since it runs git, which may live in /opt/homebrew/bin.
path=$PATH
PATH=/usr/bin:/bin
# These are for the Bun programs of the person who sets them. PREGATE is one too: it would stop on them.
unset BUN_OPTIONS BUN_INSPECT BUN_INSPECT_CONNECT_TO
# The engines sit next to the launcher, in <DATA>/<v>/pregate, and not where the environment of the
# moment says (MH-18). The CLI on the PATH, ~/.local/bin/pregate, is a symlink to the launcher.
self=$0
[ -L "$self" ] && self=$(readlink "$self")
data=${self%/*/*}

nl='
'
# Whether a review waits for this directory. A proposal file is named after its root: the first 12
# hex digits of the SHA-256 of the path. One lookup answers, so the reviews of other projects, about
# 1 MB each, are never read. Without a hash tool the content decides, as before.
pr_any=
proposed() {
  if [ -z "$pr_any" ]; then
    pr_any=no
    [ -d "$data/proposals" ] && for pr_file in "$data/proposals/"*.json; do [ -f "$pr_file" ] && pr_any=yes; break; done
  fi
  [ "$pr_any" = yes ] || return 1
  pr_key=
  if [ -x /sbin/sha256sum ]; then pr_key=$(printf '%s' "$1" | /sbin/sha256sum 2>/dev/null)
  elif [ -x /usr/bin/sha256sum ]; then pr_key=$(printf '%s' "$1" | /usr/bin/sha256sum 2>/dev/null)
  elif [ -x /usr/bin/shasum ]; then pr_key=$(printf '%s' "$1" | /usr/bin/shasum -a 256 2>/dev/null)
  fi
  pr_key=${pr_key%"${pr_key#????????????}"}
  case $pr_key in
    ????????????) case $pr_key in *[!0123456789abcdef]*) ;; *) [ -f "$data/proposals/$pr_key.json" ]; return ;; esac ;;
  esac
  pr_root=$(printf '%s' "$1" | sed 's/\\/\\\\/g;s/"/\\"/g')
  grep -qF "\"root\":\"$pr_root\"," "$data/proposals/"*.json 2>/dev/null
}

# Whether no record can concern this canonical directory: no review and no consent record names it, a
# parent up to the checkout, or the checkout's repository. One grep over the consent records and no
# git. Anything unusual (a quoted path, Git overrides, an unreadable pointer) is not settled here.
settled=
unrecorded() {
  case $nl$settled in *"$nl$1$nl"*) return 0 ;; esac
  [ -z "${GIT_DIR:-}${GIT_COMMON_DIR:-}${GIT_WORK_TREE:-}" ] || return 1
  un_d=$1 un_list=
  while [ "${un_d#/}" != "$un_d" ]; do
    case $un_d in *\\*|*\"*|*"$nl"*) return 1 ;; esac
    proposed "$un_d" && return 1
    un_list="$un_list${un_list:+$nl}\"root\":\"$un_d\""
    if [ -e "$un_d/.git" ] || [ -L "$un_d/.git" ]; then
      un_g=$un_d/.git un_line=
      if [ ! -d "$un_g" ]; then
        # A linked worktree or a submodule: the file points to the Git directory.
        IFS= read -r un_line <"$un_g" || [ -n "$un_line" ] || return 1
        case $un_line in 'gitdir: '?*) un_g=${un_line#gitdir: } ;; *) return 1 ;; esac
        case $un_g in /*) ;; *) un_g=$un_d/$un_g ;; esac
      fi
      if [ -f "$un_g/commondir" ]; then
        un_line=
        IFS= read -r un_line <"$un_g/commondir" || [ -n "$un_line" ] || return 1
        case $un_line in /*) un_g=$un_line ;; *) un_g=$un_g/$un_line ;; esac
      fi
      un_g=$(cd "$un_g" 2>/dev/null && pwd -P) || return 1
      case $un_g in *\\*|*\"*|*"$nl"*) return 1 ;; esac
      un_list="$un_list$nl\"repo\":\"$un_g\""
      break
    fi
    un_d=${un_d%/*}
  done
  [ -n "$un_list" ] || return 1
  grep -qF "$un_list" "$data/consent/"*.json 2>/dev/null && return 1
  settled=$settled$1$nl
  return 0
}

has_consent() {
  for record in "$data/consent/"*.json; do [ -f "$record" ] && return 0; done
  for record in "$data/proposals/"*.json; do [ -f "$record" ] && return 0; done
  return 1
}

consented() {
  d=$(cd "$1" 2>/dev/null && pwd -P) || return 1
  unrecorded "$d" && return 1
  while [ "${d#/}" != "$d" ]; do
    unknown=1
    g=$(PATH=/usr/bin:/bin:$path git -C "$d" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
    if [ -n "$g" ]; then
      g=$(cd "$g" 2>/dev/null && pwd -P)
      [ -n "$g" ] && unknown=
    else
      g=$d
    fi
    r=$(printf '%s' "$d" | sed 's/\\/\\\\/g;s/"/\\"/g')
    g=$(printf '%s' "$g" | sed 's/\\/\\\\/g;s/"/\\"/g')
    records=$(grep -hF "\"root\":\"$r\"," "$data/consent/"*.json 2>/dev/null)
    # An unavailable Git identity does not hide a consenting root when the engine fails.
    if [ -n "$records" ]; then
      # A worktree disable, and a project disable, are not enforced. The project record can sit
      # beside an older worktree enable record; disable wins, so a crash here must not block.
      printf '%s' "$records" | grep -qF '"disabled":true' && return 1
      grep -hF "\"repo\":\"$g\"" "$data/consent/"*.json 2>/dev/null | grep -qF '"disabled":true' && return 1
      { [ -n "$unknown" ] || printf '%s' "$records" | grep -qF "\"common\":\"$g\""; } && return 0
    fi
    # Repository consent covers every worktree top of that repository.
    [ -z "$unknown" ] && [ -e "$d/.git" ] && [ "$g" != "$r" ] && grep -qF "{\"repo\":\"$g\"}" "$data/consent/"*.json 2>/dev/null && return 0
    # An initial review has no consent record. The engine validates proposal expiry; if the engine
    # is unavailable, protect the review conservatively until its stored candidate is removed.
    proposed "$d" && return 0
    [ -e "$d/.git" ] && return 1
    d=${d%/*}
  done
  return 1
}

# One consent line. Assignments stay in the caller.
ce_take() {
  case $1 in
    *"\"root\":\"$ce_d\""*)
      case $1 in *'"disabled":true'*) ce_root_off=1 ;; esac
      case $1 in *"\"common\":\"$ce_g\""*) ce_root_on=1 ;; esac
      ;;
  esac
  case $1 in
    *"\"repo\":\"$ce_g\""*)
      case $1 in *'"disabled":true'*) ce_project_off=1 ;; *) ce_repo_on=1 ;; esac
      ;;
  esac
}

# A handful of records is read in the shell: that is the timed hook, and it starts no process.
# A long directory (the e2e suite enables a repo per test) is one awk. Under bash that starts at 40
# records: below that, its own reads of those files are cheaper than a process. Opening each file from dash, or walking
# the lines in bash, costs more than the supervision budget.
ce_scan() {
  [ -d "$1" ] || return 0
  ce_n=0
  for ce_record in "$1"/*.json; do
    [ -f "$ce_record" ] || return 0
    ce_n=$((ce_n + 1))
    [ "$ce_n" -gt 40 ] && break
  done
  # A machine with many projects: one search settles a directory that nobody enabled.
  [ "$ce_n" -gt 40 ] && unrecorded "$ce_d" && return 0
  if [ "$ce_n" -gt 40 ] || { [ "$ce_n" -gt 4 ] && [ -z "${BASH_VERSION:-}" ]; }; then
    # One process, and the last line counts even without a newline. A disable record that
    # sorts last must still win, or a crash there blocks.
    ce_flags=$(awk -v d="$ce_d" -v g="$ce_g" '
      {
        line = $0
        if (index(line, "\"root\":\"" d "\"")) {
          if (index(line, "\"disabled\":true")) roff = 1
          if (index(line, "\"common\":\"" g "\"")) ron = 1
        }
        if (index(line, "\"repo\":\"" g "\"")) {
          if (index(line, "\"disabled\":true")) poff = 1
          else pon = 1
        }
      }
      END { printf "%d %d %d %d\n", roff+0, poff+0, ron+0, pon+0 }
    ' "$1"/*.json) || return 0
    ce_roff=${ce_flags%% *}
    ce_rest=${ce_flags#* }
    ce_poff=${ce_rest%% *}
    ce_rest=${ce_rest#* }
    ce_ron=${ce_rest%% *}
    ce_rest=${ce_rest#* }
    ce_pon=${ce_rest%% *}
    [ "$ce_roff" = 1 ] && ce_root_off=1
    [ "$ce_poff" = 1 ] && ce_project_off=1
    [ "$ce_ron" = 1 ] && ce_root_on=1
    [ "$ce_pon" = 1 ] && ce_repo_on=1
    return 0
  fi
  for ce_record in "$1"/*.json; do
    [ -f "$ce_record" ] || continue
    IFS= read -r ce_line < "$ce_record" || continue
    ce_take "$ce_line"
  done
}

# 0 = enforced, 1 = not enforced, 2 = unsure (the caller uses consented, which starts git).
# A real directory `.git` whose path needs no JSON escaping is answered in the shell: no git,
# grep, or sed, while the directory stays small. That is the timed hook. A worktree, a parent
# walk, a quoted path, and an unknown git stay with consented(). A settled "no" does not.
checkout_enforced() {
  if [ "$1" = "$PWD" ] && [ -d "$PWD/.git" ] && [ ! -L "$PWD" ] && [ ! -L "$PWD/.git" ]; then
    ce_d=$PWD
    ce_g=$PWD/.git
  else
    ce_d=$(cd "$1" 2>/dev/null && pwd -P) || return 2
    [ -d "$ce_d/.git" ] && [ ! -L "$ce_d/.git" ] || return 2
    ce_g=$(cd "$ce_d/.git" 2>/dev/null && pwd -P) || return 2
  fi
  case $ce_d in *\\*|*\"*) return 2 ;; esac
  case $ce_g in *\\*|*\"*) return 2 ;; esac
  # zsh aborts a script when a glob matches nothing. An absent proposals directory is that case.
  [ -n "${ZSH_VERSION:-}" ] && setopt local_options null_glob
  case $nl$settled in *"$nl$ce_d$nl"*) return 1 ;; esac
  ce_root_off=; ce_project_off=; ce_root_on=; ce_repo_on=
  ce_scan "$data/consent"
  if [ -n "$ce_project_off" ] || [ -n "$ce_root_off" ]; then return 1; fi
  if [ -n "$ce_root_on" ] || [ -n "$ce_repo_on" ]; then return 0; fi
  return 2
}

# An empty engine would run as an empty script: exit 0, which allows in four harnesses and passes a
# pre-commit.
installed() {
  [ -x "$data/$1/pregate" ] && [ -s "$data/$1/pregate" ]
}

# check, explain, setup…: unsupervised, since pre-commit may exceed 5 s and exit 1 is legitimate.
[ $# -eq 0 ] && [ -t 0 ] && [ -t 1 ] && [ -z "${CI:-}" ] && set -- guide
if [ $# -gt 0 ] && [ "$1" != hook ]; then
  PATH=$path
  installed "$version" && exec "$data/$version/pregate" "$@"
  printf '%s\n' "PREGATE: engine $version is not installed; reinstall PREGATE" >&2
  exit 1
fi
# Registered hooks always name their event; a bare call is a person or a script, kept on `hook auto`.
bare= hint="pregate: no command. Run pregate in a terminal for the guide, or pregate --help."
[ $# -eq 0 ] && bare=1 && set -- hook auto
[ -n "$bare" ] && [ -t 0 ] && printf '%s\n' "$hint" >&2 && exit 0
event=$2
hook_harness=${4:-}
# SessionStart reaches the engine without consent: its dormant notice is for users with no project yet.
# Stop does once a session reached a consented root, so it can warn when consent was removed.
has_consent || [ -n "$bare" ] || [ "$event" = session-start ] || { [ "$event" = stop ] && [ -f "$data/reached" ]; } || exit 0
# If uncertainty is "closed", Stop and SessionStart answer a failure only in Claude Code: pre-commit and
# CI cover the rest. Cursor and Grok run the same registration, flagged claude-code (MH-04).
claude=
[ "${4:-claude-code}" = claude-code ] && [ -z "${GROK_HOOK_EVENT:-}" ] && [ -z "${CURSOR_VERSION:-}" ] && claude=1

# fd 3 keeps the caller's stdin (background jobs otherwise get /dev/null). fd 4 keeps the caller's
# stderr; the shell's own stderr goes to /dev/null so job notices ("Killed: 9") never reach the harness.
# Children close fd 4: one that outlives the launcher would hold the harness pipe open.
exec 3<&0 4>&2 2>/dev/null

# $1 = agent reason, $2 = human reason, $3 = what the human should
# check (default: the installation). Exits 0 with one note, or, if uncertainty is "closed", prints the
# event's failure output. Pre then exits 2 with stdout empty and one stderr line (Grok shows only the
# first one, cut at 256 characters); agy gets exit 0 with a JSON deny.
# Failure path only. A crash passes unless the preset holds the exact JSON string "closed".
uncertainty_open() {
  u=$(cd "$1" 2>/dev/null && pwd -P) || return 0
  while [ "${u#/}" != "$u" ]; do
    if [ -f "$u/.pregate/preset.json" ]; then
      grep -Eq '"uncertainty"[[:space:]]*:[[:space:]]*"closed"' "$u/.pregate/preset.json" && return 1
      return 0
    fi
    [ -e "$u/.git" ] && return 0
    u=${u%/*}
  done
  return 0
}

fail_closed() {
  trap '' USR1 USR2 TERM HUP
  active= active_dir=
  for candidate in "${CLAUDE_PROJECT_DIR:-}" "${CURSOR_PROJECT_DIR:-}" "${GROK_WORKSPACE_ROOT:-}" "$PWD"; do
    consented "$candidate" && active=1 && active_dir=$candidate && break
  done
  if [ -z "$active" ] && [ -f "$tmp/in" ]; then
    candidate=$(sed -n 's/.*"workspacePaths":\["\([^"\\]*\)".*/\1/p' "$tmp/in")
    consented "$candidate" && active=1 && active_dir=$candidate
  fi
  # An engine redirects only for a root with an approved lock: the call is a project's, also when
  # the session started in a folder above it that has none.
  [ -z "${routed:-}" ] || active=1
  [ -n "$active" ] || exit 0
  if uncertainty_open "${active_dir:-$PWD}"; then
    # Cursor native preToolUse treats empty stdout as a failure when failClosed is set.
    [ "$event" = pre ] && [ "$hook_harness" = cursor ] && printf '%s\n' '{"permission":"allow"}'
    printf '%s\n' "PREGATE NOTE engine-failure: ${1:-the engine did not answer}. This call was not checked. Not blocked." >&4
    exit 0
  fi
  hint=${3:-"Check the installation (pregate doctor)."}
  case $event in
  stop)
    [ -n "$claude" ] || exit 0
    if grep -q '"stop_hook_active" *: *true' "$tmp/in"; then
      printf '{"systemMessage":"PREGATE could not verify this turn: %s. %s"}\n' "$2" "$hint"
      exit 0
    fi
    why="PREGATE could not verify this turn: $1; report it to the user"
    printf '{"decision":"block","reason":"%s"}\n' "$why" ;;
  session-start)
    [ -z "$claude" ] || printf '{"systemMessage":"PREGATE could not prepare this session: %s. %s"}\n' "$2" "$hint"
    exit 0 ;;
  post-invocation)
    exit 0 ;;
  *) why="PREGATE could not evaluate: $1; report it to the user"
    # agy 1.5.25 fails open on a non-zero PreToolUse exit, a timeout, or invalid JSON.
    # https://antigravity.google/docs/hooks/ — deny is exit 0 and {"decision":"deny"}.
    if [ "$hook_harness" = agy ]; then
      text=$(printf '%s' "$why" | tr '\n\r' '  ' | sed 's/\\/\\\\/g; s/"/\\"/g')
      printf '{"decision":"deny","reason":"%s"}\n' "$text"
      exit 0
    fi ;;
  esac
  printf '%.256s\n' "$why" >&4
  exit 2
}

# Consume the same bounded protocol as the Bun supervisor. A stack distinguishes
# an individual evaluation from shared resolution nested inside it.
simple_import_rules() {
  import_ids=$1
  case $import_ids in *,more=*)
    import_more=${import_ids##*,more=}
    case $import_more in ''|*[!0123456789]*|0*) return 1 ;; esac
    import_ids=${import_ids%,more=*} ;;
  esac
  [ "$import_ids" != none ] || return 0
  import_count=0
  while :; do
    import_id=${import_ids%%,*}
    import_count=$((import_count + 1))
    [ "$import_count" -le 8 ] && [ "${#import_id}" -le 256 ] || return 1
    import_ns=${import_id%%/*}
    import_rest=${import_id#*/}
    [ "$import_ns" != "$import_id" ] || return 1
    case $import_ns in [abcdefghijklmnopqrstuvwxyz]*) ;; *) return 1 ;; esac
    case $import_ns in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) return 1 ;; esac
    import_name=${import_rest%%/*}
    case $import_name in [ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz]*) ;; *) return 1 ;; esac
    case $import_name in *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-]*) return 1 ;; esac
    if [ "$import_name" != "$import_rest" ]; then
      import_leaf=${import_rest#*/}
      case $import_leaf in [abcdefghijklmnopqrstuvwxyz]*) ;; *) return 1 ;; esac
      case $import_leaf in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) return 1 ;; esac
    fi
    [ "$import_ids" != "$import_id" ] || return 0
    import_ids=${import_ids#*,}
  done
}

checkpoint_only() {
  checkpoint_bytes=0
  checkpoint_line=
  while IFS= read -r checkpoint_line; do
    case $checkpoint_line in
    'PREGATE-CHECKPOINT input'|'PREGATE-CHECKPOINT admission'|'PREGATE-CHECKPOINT parse'|'PREGATE-CHECKPOINT rules'|'PREGATE-CHECKPOINT dependency-review'|'PREGATE-CHECKPOINT stop-inventory')
      ;;
    'PREGATE-IMPORT-REVIEW rules='*)
      simple_import_rules "${checkpoint_line#PREGATE-IMPORT-REVIEW rules=}" || return 1 ;;
    'PREGATE-IMPORT-REVIEW completed='*ms)
      import_time=${checkpoint_line#PREGATE-IMPORT-REVIEW completed=}
      import_time=${import_time%ms}
      import_whole=${import_time%.*}
      [ "$import_whole" != "$import_time" ] || return 1
      case $import_whole in ''|*[!0123456789]*) return 1 ;; esac
      case ${import_time##*.} in [0123456789]) ;; *) return 1 ;; esac ;;
    *) return 1 ;;
    esac
    checkpoint_bytes=$((checkpoint_bytes + ${#checkpoint_line} + 1))
  done <"$tmp/err"
  # Count only successful reads with LF; NUL truncation and unterminated bytes fall back.
  [ -z "$checkpoint_line" ] && [ "$checkpoint_bytes" -eq "$1" ]
}

# The engine writes its progress to fd 5 ($tmp/trace) so a clean stderr needs no filtering; an
# engine pinned by an older lock still writes it to stderr, which clean mode separates.
progress_output() {
  src=$tmp/err
  [ "$1" != clean ] && [ -s "$tmp/trace" ] && src=$tmp/trace
  [ -f "$src" ] || return
  bytes=0
  if [ "$1" = clean ]; then
    bytes=$(wc -c <"$tmp/err") || return
    checkpoint_only "$bytes" && return
    : >"$tmp/progress-select" || return
  fi
  # Classify a same-length copy; NUL is never a valid protocol character.
  LC_ALL=C tr '\000' '?' <"$src" >"$tmp/progress" || return
  LC_ALL=C awk -v mode="$1" -v bytes="$bytes" -v select="$tmp/progress-select" -v tail="$tmp/progress-tail" '
    function rule(id) { return length(id) <= 256 && id ~ /^[a-z][a-z0-9-]*\/[A-Za-z][A-Za-z0-9-]*(\/[a-z][a-z0-9-]*)?$/ }
    function consume(line, id, value) {
      if (line ~ /^PREGATE-CHECKPOINT (input|admission|parse|rules|dependency-review|stop-inventory)$/) {
        stage = substr(line, 20); depth = 0; return 1
      }
      if (line ~ /^PREGATE-IMPORT-REVIEW rules=((none|[a-z][a-z0-9-]*\/[A-Za-z][A-Za-z0-9-]*(\/[a-z][a-z0-9-]*)?(,[a-z][a-z0-9-]*\/[A-Za-z][A-Za-z0-9-]*(\/[a-z][a-z0-9-]*)?)*)(,more=[1-9][0-9]*)?)$/) {
        rules = substr(line, 29); duration = ""; return 1
      }
      if (line ~ /^PREGATE-IMPORT-REVIEW completed=[0-9]+\.[0-9]ms$/) { duration = substr(line, 33, length(line)-34); return 1 }
      if (line ~ /^PREGATE-RULE started=/ && rule(id = substr(line, 22))) {
        kinds[++depth] = "rule"; ids[depth] = id; return 1
      }
      if (line ~ /^PREGATE-RULE completed=/) {
        value = substr(line, 24); id = value; sub(/ .*/, "", id)
        if (rule(id) && substr(value, length(id)+1) ~ /^ [0-9]+\.[0-9]ms$/) {
          if (depth && kinds[depth] == "rule" && ids[depth] == id) depth--; return 1
        }
      }
      if (line == "PREGATE-RESOLUTION started") { kinds[++depth] = "resolution"; return 1 }
      if (line ~ /^PREGATE-RESOLUTION completed=[0-9]+\.[0-9]ms$/) {
        if (depth && kinds[depth] == "resolution") depth--; return 1
      }
      return 0
    }
    {
      original = $0; offset += length(original)+1; line = original; sub(/\r$/, "", line)
      if (!consume(line) && mode == "clean") {
        if (offset <= bytes) printf "%dp\n", NR > select
        else tail_bytes = length(original)
      }
    }
    END {
      if (mode == "clean") { printf "%d\n", tail_bytes > tail; exit }
      if (mode != "detail") exit
      if (stage != "") printf "; last engine checkpoint: %s", stage
      if (depth && kinds[depth] == "rule") printf "; executing rule: %s", ids[depth]
      else if (depth && kinds[depth] == "resolution") printf "; executing shared dependency resolution"
      if (stage == "dependency-review" && rules != "") {
        printf "; shared import review: %s", rules
        if (duration != "") printf " (%s ms)", duration
      }
    }
  ' "$tmp/progress" || return
  if [ "$1" = clean ]; then
    # Only numeric record addresses reach sed; stderr is copied from the original.
    LC_ALL=C sed -n -f "$tmp/progress-select" "$tmp/err" || return
    IFS= read -r tail_bytes <"$tmp/progress-tail" || return
    # Copy an unterminated final record separately so sed cannot add an EOF newline.
    [ "$tail_bytes" -eq 0 ] || tail -c "$tail_bytes" "$tmp/err"
  fi
}
progress_detail() { progress_output detail; }

timed_out() {
  detail=$(progress_detail)
  fail_closed "the engine timed out after $deadline s$detail" "the engine timed out after $deadline s$detail" \
    "Inspect pregate preset diagnose --json and pregate doctor. A checkpoint is not proof of the cause."
}

# The deadline does not depend on `wait` returning: a trapped signal interrupts `wait`, so the
# output arrives even if the engine survives SIGKILL (e.g. stuck in uninterruptible I/O).
arm() {
  [ -z "$timer" ] || kill "$timer"
  deadline=$1
  (sleep "$1"; kill -s USR1 $$) </dev/null >/dev/null 3<&- 4>&- &
  timer=$!
}

# Runs the engine of version $1 on fd 3 with the remaining arguments; rc = its exit. Its
# stdout and stderr go to files: a killed engine's surviving children must not hold the harness pipes
# open past the deadline.
run() {
  e=$data/$1/pregate
  shift
  # A hook ends before the last compiler tiers (FTL, and OMG for WebAssembly) pay back their CPU and
  # memory, so only a function that runs far longer than usual gets them. These names belong to one Bun
  # release, and Bun stops on a name it does not know: only the engine of this same version gets them.
  if [ "$e" = "$data/$version/pregate" ]; then
    export BUN_JSC_thresholdForFTLOptimizeAfterWarmUp=1000000 BUN_JSC_thresholdForOMGOptimizeAfterWarmUp=1000000
    unset PREGATE_LAUNCHER_PID
  else
    # An older engine asks for more time with USR2 to this process, not with a line on fd 5.
    unset BUN_JSC_thresholdForFTLOptimizeAfterWarmUp BUN_JSC_thresholdForOMGOptimizeAfterWarmUp
    export PREGATE_LAUNCHER_PID=$$
  fi
  PREGATE_PROGRESS=1 PREGATE_PROGRESS_FD=5 PATH=$path "$e" "$@" <&3 >"$tmp/out" 2>"$tmp/err" 5>"$tmp/trace" 3<&- 4>&- &
  pid=$!
  # An older engine asks for more time (USR2) and can end at once. A status over 128 is a `wait` that
  # a signal interrupted; any other one is the answer, and a second `wait` for it gives 127 in dash.
  while :; do
    extended=
    wait $pid
    rc=$?
    [ -n "$extended" ] && [ $rc -gt 128 ] || break
  done
}

pid= timer= tmp=
# A timer left behind would later signal whatever process reuses the launcher's PID. Remove the
# temp dir synchronously: an asynchronous rm can be killed with the harness process group and
# leave multi-megabyte trace files behind.
trap '[ -z "$timer" ] || kill "$timer"; [ -z "$tmp" ] || rm -rf "$tmp" </dev/null >/dev/null 3<&- 4>&-' EXIT
# Cancelled by the harness: kill the engine and take the failure path all the same, with a reason:
# Codex lets the tool run on an exit 2 without stderr.
trap 'kill -s KILL $pid; fail_closed "the harness cancelled it" "the harness cancelled it"' TERM HUP
# The engine asks for more time with a line in the trace, which is read here. A signal of its own could
# arrive while it ends: dash then loses its status, and bash can wait for ever.
granted=
expired() {
  timer=
  if [ -z "$granted" ] && [ -n "$tmp" ] && grep -q '^PREGATE-DEADLINE$' "$tmp/trace"; then
    granted=1 extended=1
    arm 90
  else
    kill -s KILL $pid
    timed_out
  fi
}
trap expired USR1
trap 'extended=1; arm 95' USR2
# Pre: 5 s (O30). The deadline is wall time, and parallel calls on a machine with few cores share
# its CPU; the registered timeouts (120 s, 60 s, 15 s) only cover a launcher that is slow to start.
# agy 1.5.25's default hook timeout is 30 s and a timeout fails open. 5 stays under that default
# and under the 120 s this registration asks agy to wait.
case $event in
stop) arm 45 ;;
session-start) arm 10 ;;
*) arm 5 ;;
esac

tmp=$(mktemp -d "${TMPDIR:-/tmp}/pregate.XXXXXX") || fail_closed "no temporary directory" "no temporary directory"

# Explicit Pre goes straight to the engine. Only a redirect needs replay: the engine returns the
# original input after its version line. Stop/auto still need their input before a failure.
if [ "$event" != pre ]; then
  cat <&3 >"$tmp/in" 3<&- 4>&- &
  pid=$!
  wait $pid || fail_closed "stdin could not be read" "stdin could not be read"
  pid=
  exec 3<"$tmp/in"
fi
# Empty input is no hook payload: a bare call without one gets a hint and no decision. Byte
# classes: in a UTF-8 locale an undecodable byte or U+00A0 would count as blank and skip the deny.
if [ -n "$bare" ] && ! LC_ALL=C grep -q '[^[:space:]]' "$tmp/in"; then
  printf '%s\n' "$hint" >&4
  exit 0
fi
[ -n "$bare" ] && ! has_consent && exit 0
# hook_event_name can also appear inside tool_input, so only a single occurrence is trusted. Two on
# one line print nothing and two on separate lines print two words: either way the event is Pre.
if [ "$event" = auto ]; then
  case $(sed -n '/"hook_event_name".*"hook_event_name"/q; s/.*"hook_event_name" *: *"\([A-Za-z]*\)".*/\1/p' "$tmp/in") in
  Stop) event=stop; arm 45 ;;
  SessionStart) event=session-start; arm 10 ;;
  *) event=pre ;;
  esac
fi

# Pre decides enforcement before the engine exists. A directory that was never enabled, and a
# checkout that was disabled, exits 0 with empty stdout even when the engine is missing, exits
# non-zero, or would hang. Grok Build >= 1.0.71 treats a crashed or timed-out hook as a deny, so
# the engine must not start there. A candidate the payload names still runs the engine: a session
# that started outside an enforced root can edit a file inside it. A probe that fails, before any
# candidate was enforced, exits 0.
# A bare call is a person or a script (`hook auto`). Registered hooks name the event.
if [ "$event" = pre ] && [ -z "$bare" ]; then
  enforced=
  for candidate in "${CLAUDE_PROJECT_DIR:-}" "${CURSOR_PROJECT_DIR:-}" "${GROK_WORKSPACE_ROOT:-}" "$PWD"; do
    [ -n "$candidate" ] || continue
    # The directory `.git` case is the timed hook. It must not pay for a git process.
    # 1 is a settled no (disabled, or no record). Only 2 may start git.
    # A bare call would abort a shell with errexit when the answer is not 0.
    ce_state=0
    checkout_enforced "$candidate" || ce_state=$?
    if [ "$ce_state" -eq 0 ]; then enforced=1; break; fi
    if [ "$ce_state" -eq 2 ] && consented "$candidate"; then enforced=1; break; fi
  done
  if [ -z "$enforced" ]; then
    if [ ! -f "$tmp/in" ]; then
      cat <&3 >"$tmp/in" 3<&- 4>&- || exit 0
      exec 3<"$tmp/in" || exit 0
    fi
    : >"$tmp/candidates" || exit 0
    tr '\n\r' '  ' <"$tmp/in" >"$tmp/flat" || exit 0
    # sed omits the newline when the payload has none, which would glue the next path on.
    workspace=$(sed -n 's/.*"workspacePaths"[[:space:]]*:[[:space:]]*\[[[:space:]]*"\([^"\\]*\)".*/\1/p' "$tmp/flat") || workspace=
    [ -n "$workspace" ] && printf '%s\n' "$workspace" >>"$tmp/candidates"
    grep -oE '"(cwd|workspaceRoot|workspace_root|file_path|filePath|TargetFile|Path|Cwd)"[[:space:]]*:[[:space:]]*"[^"\\]*"' "$tmp/flat" 2>/dev/null \
      | sed -n 's/.*"\([^"\\]*\)"$/\1/p' >>"$tmp/candidates"
    # An edit names a file, which may not exist yet: its nearest existing folder decides.
    while IFS= read -r candidate; do
      while [ -n "$candidate" ] && [ ! -d "$candidate" ]; do
        case $candidate in /?*/*) candidate=${candidate%/*} ;; *) candidate= ;; esac
      done
      [ -n "$candidate" ] || continue
      consented "$candidate" && enforced=1 && break
    done <"$tmp/candidates"
  fi
  [ -n "$enforced" ] || exit 0
fi

installed "$version" || fail_closed "engine $version is not installed; reinstall PREGATE" "engine $version is not installed" "Reinstall PREGATE."
run "$version" "$@"
# MH-19: exit 3 with one version on stdout is "run the engine that the lock of this call's root
# pins". Once, on the same stdin, within the same deadline.
if [ $rc = 3 ]; then
  routed=1
  IFS= read -r v <"$tmp/out" || v=
  case $v in *[!0-9A-Za-z.-]*) v= ;; esac
  printf '%s\n' "$v" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?' \
    || fail_closed "the engine named no valid version to run (exit 3)" "the engine named no valid version"
  installed "$v" || fail_closed "engine $v is not installed: run \`pregate update --engine $v\`" \
    "engine $v is not installed" "Run pregate update --engine $v."
  # Explicit Pre's input has been consumed; the redirecting engine returns it verbatim.
  if [ "$2" = pre ]; then
    tail -n +2 "$tmp/out" >"$tmp/in" || fail_closed "stdin could not be replayed" "stdin could not be replayed"
    grep -Eq '^[[:space:]]*\{' "$tmp/in" || fail_closed "the engine returned no valid input to replay" "the engine returned no valid input"
  fi
  exec 3<"$tmp/in"
  run "$v" "$@"
  [ $rc = 3 ] && fail_closed "engine $v redirected again (exit 3)" "engine $v redirected again"
fi
# A timer or a cancellation arriving now must not append a second output after the engine's.
trap '' USR1 USR2 TERM HUP

# Claude Code 2.1.339 lets a tool run when a hook exits 0 with invalid JSON, including with
# onFailure "block". Empty stdout is the neutral. One JSON object is a decision. Anything else
# is an engine failure: the preset's uncertainty decides the note or the deny, and the bad
# bytes are not forwarded. The current engine binary answers --hook-json. A shell double
# (the launcher tests) is checked with python3 when /usr/bin has it.
json_object() {
  [ ! -s "$1" ] && return 0
  bin=$data/$version/pregate
  sig=$(head -c 2 "$bin" 2>/dev/null || true)
  if [ -x "$bin" ] && [ -s "$bin" ] && [ "$sig" != "#!" ]; then
    "$bin" --hook-json <"$1"
    return $?
  fi
  if [ -x /usr/bin/python3 ]; then
    /usr/bin/python3 -c 'import json,sys
text=sys.stdin.read().strip()
if text=="": sys.exit(0)
try:
    value=json.loads(text)
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(value, dict) else 1)' <"$1"
    return $?
  fi
  return 0
}

case $rc in
0|2)
  cleanerr="$tmp/cleanerr"
  # An allowed call leaves stderr empty: nothing to separate, no extra process.
  if [ -s "$tmp/err" ]; then
    progress_output clean >"$cleanerr" || fail_closed "engine progress could not be read" "engine progress could not be read"
  fi
  # Codex runs the tool on an exit 2 whose stderr is empty (MH-15).
  [ $rc = 0 ] || grep -q '[^[:space:]]' "$cleanerr" || fail_closed "the engine denied without a reason" "the engine denied without a reason"
  # Exit 2 already blocks. Claude Code treats exit 0 plus invalid JSON as success, so that
  # case is an engine failure. Other harnesses have their own stdout contracts.
  [ "$rc" -ne 0 ] || [ -z "$claude" ] || json_object "$tmp/out" || fail_closed "the engine printed invalid JSON" "the engine printed invalid JSON"
  [ -s "$tmp/out" ] && cat "$tmp/out"
  [ -s "$cleanerr" ] && cat "$cleanerr" >&4
  exit $rc ;;
esac
detail=$(progress_detail)
fail_closed "the engine failed (exit $rc)$detail" "the engine failed (exit $rc)$detail"
