#!/bin/sh
# Project launcher: resolves the lock's engine in <DATA>/<version>/ and never falls back to the
# global PATH launcher. Hook calls use the engine's --supervise path (same protocol as the global
# installation). Run `pregate prepare` to verify and cache the pinned engine before hooks run.

path=$PATH
PATH=/usr/bin:/bin
# These are for the Bun programs of the person who sets them. PREGATE is one too: it would stop on them.
unset BUN_OPTIONS BUN_INSPECT BUN_INSPECT_CONNECT_TO
self=$0
[ -L "$self" ] && self=$(readlink "$self")
root=${self%/.pregate/bin/*}
lock=$root/.pregate/pregate.lock.json
version=$(sed -n 's/.*"engine"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$lock" 2>/dev/null | head -1)
case $version in *[!0-9A-Za-z.-]*) version= ;; esac
printf '%s\n' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?' || version=

home=${HOME:-$USERPROFILE}
if [ -n "${XDG_DATA_HOME:-}" ]; then
  data=$XDG_DATA_HOME/pregate
elif [ -n "${LOCALAPPDATA:-}" ]; then
  data=$LOCALAPPDATA/pregate
else
  data=$home/.local/share/pregate
fi

local_engine=$root/.pregate/engine/$version/pregate

installed() {
  [ -n "$version" ] || return 1
  if [ -x "$local_engine" ] && [ -s "$local_engine" ]; then return 0; fi
  [ -x "$data/$version/pregate" ] && [ -s "$data/$version/pregate" ]
}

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

nl='
'
# Whether a review waits for this directory. A review starts with its root, so the first 4 KB of a few
# reviews name them all: one read for the whole call, and the 1 MB of each is never read. With more
# than 20, or a root that is not found there, the file name answers, one process for each directory:
# the first 12 hex digits of the SHA-256 of the path. Without a hash tool the content decides.
pr_any= pr_roots=
proposed() {
  if [ -z "$pr_any" ]; then
    pr_any=no pr_n=0
    [ -d "$data/proposals" ] && for pr_file in "$data/proposals/"*.json; do
      [ -f "$pr_file" ] || break
      pr_any=yes
      case $pr_file in */batch.json) ;; *) pr_n=$((pr_n + 1)) ;; esac
      [ "$pr_n" -le 20 ] || break
    done
    if [ "$pr_any" = yes ] && [ "$pr_n" -le 20 ]; then
      pr_roots=$(LC_ALL=C head -c 4096 "$data/proposals/"*.json 2>/dev/null | LC_ALL=C awk '
        index($0, "{\"root\":\"") == 1 { r = substr($0, 10); i = index(r, "\""); r = substr(r, 1, i - 1); if (i && !index(r, "\\")) { print r; n++ } }
        END { print n + 0 }')
      [ "${pr_roots##*"$nl"}" = "$pr_n" ] && pr_any=listed
    fi
  fi
  case $pr_any in
    no) return 1 ;;
    listed) case $nl$pr_roots in *"$nl$1$nl"*) return 0 ;; *) return 1 ;; esac ;;
  esac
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

# The consent records: in one file when the engine gathered them (consent.ts, gatherRecords) and none
# changed since, else in a file each. Opening hundreds of files costs more than the engine does. The
# number of the records must agree too: a backup that is copied back brings its own times with it.
counted() {
  [ -n "${ZSH_VERSION:-}" ] && setopt local_options null_glob
  IFS= read -r count <"$data/consent.since" || return 1
  set -- "$data/consent/"*.json
  [ "$#" = "$count" ]
}
gathered=
[ -d "$data/consent" ] && [ "$data/consent.list" -nt "$data/consent" ] && [ "$data/consent" -nt "$data/consent.since" ] &&
  [ -r "$data/consent.since" ] && counted && gathered=$data/consent.list
among() {
  # By bytes: a path in another encoding must not make the file "binary", which hides its lines.
  if [ -n "$gathered" ]; then
    LC_ALL=C grep "$@" "$gathered" 2>/dev/null
    among_code=$?
    # A change of a record removes the file, also while this runs.
    [ $among_code -gt 1 ] || return $among_code
  fi
  LC_ALL=C grep "$@" "$data/consent/"*.json 2>/dev/null
}

# Whether no record can concern this canonical directory: no review and no consent record names it, a
# parent up to the checkout, or the checkout's repository. One grep over the consent records and no
# git. Anything unusual (a quoted path, Git overrides, an unreadable pointer) is not settled here.
# `barren` holds the settled directories that no record names anything below: a directory inside one,
# of the same checkout, needs no search.
settled= barren=
unrecorded() {
  case $nl$settled in *"$nl$1$nl"*) return 0 ;; esac
  [ -z "${GIT_DIR:-}${GIT_COMMON_DIR:-}${GIT_WORK_TREE:-}" ] || return 1
  un_d=$1 un_list= un_known=
  while [ "${un_d#/}" != "$un_d" ]; do
    case $nl$settled in *"$nl$un_d$nl"*) un_known=$un_d; break ;; esac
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
  if [ -n "$un_known" ]; then
    case $nl$barren in *"$nl$un_known$nl"*) settled=$settled$1$nl barren=$barren$1$nl; return 0 ;; esac
  fi
  un_hit=$(among -hF "$un_list$nl\"root\":\"${1%/}/")
  if [ $? -gt 1 ]; then for un_file in "$data/consent/"*.json; do [ -f "$un_file" ] && return 1; break; done; fi
  if [ -z "$un_hit" ]; then barren=$barren$1$nl; else among -qF "$un_list" && return 1; fi
  settled=$settled$1$nl
  return 0
}

# One consent line. Assignments stay in the caller.
ce_take() {
  case $1 in
    *"\"root\":\"$ce_d\""*)
      ce_seen=1
      case $1 in *'"disabled":true'*) ce_root_off=1 ;; esac
      case $1 in *"\"common\":\"$ce_g\""*) ce_root_on=1 ;; esac
      ;;
  esac
  case $1 in
    *"\"repo\":\"$ce_g\""*)
      ce_seen=1
      case $1 in *'"disabled":true'*) ce_project_off=1 ;; *) ce_repo_on=1 ;; esac
      ;;
  esac
}

# A handful of records is read in the shell: that is the timed hook, and it starts no process.
# Gathered records and a long directory (the e2e suite enables a repo per test) are one search. Under
# bash a directory is long from 40 records: below that, its own reads of those files are cheaper than a
# process. Opening each file from dash costs more than the supervision budget.
ce_scan() {
  [ -d "$1" ] || return 0
  ce_n=0
  [ -n "$gathered" ] || for ce_record in "$1"/*.json; do
    [ -f "$ce_record" ] || return 0
    ce_n=$((ce_n + 1))
    [ "$ce_n" -gt 40 ] && break
  done
  if [ -n "$gathered" ] || [ "$ce_n" -gt 40 ] || { [ "$ce_n" -gt 4 ] && [ -z "${BASH_VERSION:-}" ]; }; then
    # Only the records of this checkout, one or two lines: hundreds of them can name a folder below it,
    # and a shell walks lines in quadratic time. The last line counts without a final newline too. A
    # disable record that sorts last must still win, or a crash there blocks.
    ce_rest=$(among -hF "\"root\":\"$ce_d\"$nl\"repo\":\"$ce_g\"")
    [ $? -le 1 ] || return 0
    ce_seen=
    while [ -n "$ce_rest" ]; do
      ce_take "${ce_rest%%"$nl"*}"
      case $ce_rest in *"$nl"*) ce_rest=${ce_rest#*"$nl"} ;; *) ce_rest= ;; esac
    done
    # This is the whole answer for a checkout that nobody enabled.
    if [ -z "$ce_seen${GIT_DIR:-}${GIT_COMMON_DIR:-}${GIT_WORK_TREE:-}" ] && ! proposed "$ce_d"; then
      settled=$settled$ce_d$nl
    fi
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
# grep, or sed, while the directory stays small. That is the timed hook. For a directory below it, a
# "yes" of the checkout counts when no record names a directory between them. A worktree, any other
# answer below a checkout, a quoted path, and an unknown git stay with consented(). A settled "no" of
# the checkout itself does not.
checkout_enforced() {
  ce_below=
  if [ "$1" = "$PWD" ] && [ -d "$PWD/.git" ] && [ ! -L "$PWD" ] && [ ! -L "$PWD/.git" ]; then
    ce_d=$PWD
    ce_g=$PWD/.git
  else
    ce_d=$(cd "$1" 2>/dev/null && pwd -P) || return 2
    while [ ! -e "$ce_d/.git" ] && [ ! -L "$ce_d/.git" ]; do
      case $ce_d in *\\*|*\"*|*"$nl"*) return 2 ;; esac
      ce_below="$ce_below${ce_below:+$nl}\"root\":\"$ce_d\""
      ce_d=${ce_d%/*}
      [ -n "$ce_d" ] || return 2
    done
    [ -d "$ce_d/.git" ] && [ ! -L "$ce_d/.git" ] || return 2
    ce_g=$(cd "$ce_d/.git" 2>/dev/null && pwd -P) || return 2
  fi
  case $ce_d in *\\*|*\"*|*"$nl"*) return 2 ;; esac
  case $ce_g in *\\*|*\"*|*"$nl"*) return 2 ;; esac
  # zsh aborts a script when a glob matches nothing. An absent proposals directory is that case.
  [ -n "${ZSH_VERSION:-}" ] && setopt local_options null_glob
  case $nl$settled in *"$nl$ce_d$nl"*) [ -n "$ce_below" ] && return 2; return 1 ;; esac
  ce_root_off=; ce_project_off=; ce_root_on=; ce_repo_on=
  ce_scan "$data/consent"
  if [ -n "$ce_below" ]; then
    [ -z "${GIT_DIR:-}${GIT_COMMON_DIR:-}${GIT_WORK_TREE:-}" ] || return 2
    [ -z "$ce_project_off$ce_root_off" ] && [ -n "$ce_root_on$ce_repo_on" ] || return 2
    among -qF "$ce_below"
    [ $? -eq 1 ] && return 0
    return 2
  fi
  if [ -n "$ce_project_off" ] || [ -n "$ce_root_off" ]; then return 1; fi
  if [ -n "$ce_root_on" ] || [ -n "$ce_repo_on" ]; then return 0; fi
  return 2
}

consent_enforced() {
  ce_state=0
  checkout_enforced "$1" || ce_state=$?
  [ "$ce_state" -eq 0 ] && return 0
  [ "$ce_state" -eq 2 ] || return 1
  consented "$1"
}

# Same consent records as the global launcher. 0 means this directory is enforced.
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
    records=$(among -hF "\"root\":\"$r\",")
    if [ -n "$records" ]; then
      printf '%s' "$records" | grep -qF '"disabled":true' && return 1
      among -hF "\"repo\":\"$g\"" | grep -qF '"disabled":true' && return 1
      { [ -n "$unknown" ] || printf '%s' "$records" | grep -qF "\"common\":\"$g\""; } && return 0
    fi
    [ -z "$unknown" ] && [ -e "$d/.git" ] && [ "$g" != "$r" ] && among -qF "{\"repo\":\"$g\"}" && return 0
    proposed "$d" && return 0
    [ -e "$d/.git" ] && return 1
    d=${d%/*}
  done
  return 1
}

fail_closed() {
  active= root=
  for candidate in "${CLAUDE_PROJECT_DIR:-}" "${CURSOR_PROJECT_DIR:-}" "${GROK_WORKSPACE_ROOT:-}" "$PWD"; do
    [ -n "$candidate" ] && [ -f "$candidate/.pregate/pregate.lock.json" ] && active=1 && root=$candidate && break
  done
  [ -n "$active" ] || exit 0
  if uncertainty_open "$root"; then
    [ "$hook_event" = pre ] && [ "$hook_harness" = cursor ] && printf '%s\n' '{"permission":"allow"}'
    printf '%s\n' "PREGATE NOTE engine-failure: $1. This call was not checked. Not blocked." >&2
    exit 0
  fi
  why="PREGATE could not evaluate: $1; report it to the user"
  # Only a write can be denied here. Exit 2 on each Stop would never let the session end.
  case $hook_event in
  stop|session-start|post-invocation)
    printf '%.256s\n' "$why" >&2
    exit 0 ;;
  esac
  if [ "$hook_harness" = agy ]; then
    text=$(printf '%s' "$why" | tr '\n\r' '  ' | sed 's/\\/\\\\/g; s/"/\\"/g')
    printf '{"decision":"deny","reason":"%s"}\n' "$text"
    exit 0
  fi
  printf '%.256s\n' "$why" >&2
  exit 2
}

# check, explain, preset show…: unsupervised, no global fallback.
[ $# -eq 0 ] && [ -t 0 ] && [ -t 1 ] && [ -z "${CI:-}" ] && set -- guide
if [ $# -gt 0 ] && [ "$1" != hook ]; then
  PATH=$path
  [ -n "$version" ] || { printf '%s\n' "PREGATE: this project has no readable engine pin in .pregate/pregate.lock.json" >&2; exit 1; }
  installed || { printf '%s\n' "PREGATE: engine $version is not installed; run pregate prepare" >&2; exit 1; }
  if [ -x "$local_engine" ] && [ -s "$local_engine" ]; then
    exec "$local_engine" "$@"
  fi
  exec "$data/$version/pregate" "$@"
fi

hook_event=${2:-} hook_harness=${4:-}
# Pre decides enforcement before the engine exists. A checkout where pregate enable never ran,
# and one where pregate disable ran, exits 0 here. onFailure cannot block a hook that exits 0
# with empty stdout. An enabled project, including one with uncertainty open, still starts the
# engine. A payload path inside an enforced root starts it too. A probe that fails before any
# candidate was enforced exits 0.
if [ "$hook_event" = pre ]; then
  enforced=
  for candidate in "${CLAUDE_PROJECT_DIR:-}" "${CURSOR_PROJECT_DIR:-}" "${GROK_WORKSPACE_ROOT:-}" "$PWD"; do
    [ -n "$candidate" ] && consent_enforced "$candidate" && enforced=1 && break
  done
  if [ -z "$enforced" ]; then
    pre_in=$(mktemp 2>/dev/null) || exit 0
    cat > "$pre_in" || { rm -f "$pre_in"; exit 0; }
    pre_candidates=$(mktemp 2>/dev/null) || { rm -f "$pre_in"; exit 0; }
    # The workspace first, then every path that a known name carries. The payload can span lines.
    LC_ALL=C awk '
      function value(text) { sub(/"$/, "", text); sub(/^.*"/, "", text); return text }
      # JSON holds no raw control character but white space, so the payload is one record.
      BEGIN { RS = "\001" }
      NR == 1 {
        all = $0; gsub(/[\r\n]/, " ", all)
        rest = all; workspace = ""
        while (match(rest, /"workspacePaths"[ \t]*:[ \t]*\[[ \t]*"[^"\\]*"/)) { workspace = value(substr(rest, RSTART, RLENGTH)); rest = substr(rest, RSTART + RLENGTH) }
        if (workspace != "") print workspace
        rest = all
        while (match(rest, /"(cwd|workspaceRoot|workspace_root|file_path|filePath|TargetFile|Path|Cwd)"[ \t]*:[ \t]*"[^"\\]*"/)) {
          path = value(substr(rest, RSTART, RLENGTH)); rest = substr(rest, RSTART + RLENGTH)
          if (!(path in seen)) print path
          seen[path] = 1
        }
      }' "$pre_in" >"$pre_candidates" || { rm -f "$pre_in" "$pre_candidates"; exit 0; }
    # An edit names a file, which may not exist yet: its nearest existing folder decides.
    while IFS= read -r candidate; do
      while [ -n "$candidate" ] && [ ! -d "$candidate" ]; do
        case $candidate in /?*/*) candidate=${candidate%/*} ;; *) candidate= ;; esac
      done
      [ -n "$candidate" ] && consent_enforced "$candidate" && enforced=1 && break
    done <"$pre_candidates"
    rm -f "$pre_candidates"
    if [ -z "$enforced" ]; then
      rm -f "$pre_in"
      # Cursor's native preToolUse treats empty stdout as a failure when failClosed is set.
      [ "$hook_harness" = cursor ] && printf '%s\n' '{"permission":"allow"}'
      exit 0
    fi
    exec 0< "$pre_in" || { rm -f "$pre_in"; exit 0; }
    rm -f "$pre_in"
  fi
fi
[ -n "$version" ] || fail_closed "the lock names no valid engine version"
installed || fail_closed "engine $version is not installed; run pregate prepare"
PATH=$path
if [ -x "$local_engine" ] && [ -s "$local_engine" ]; then
  PREGATE_PROJECT_ENGINE=$local_engine exec "$local_engine" --supervise "$data" "$version" "$@"
fi
exec "$data/$version/pregate" --supervise "$data" "$version" "$@"
