#!/bin/sh
# Project launcher: resolves the lock's engine in <DATA>/<version>/ and never falls back to the
# global PATH launcher. Hook calls use the engine's --supervise path (same protocol as the global
# installation). Run `pregate prepare` to verify and cache the pinned engine before hooks run.

path=$PATH
PATH=/usr/bin:/bin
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

# One consent line. ce_kind is "proposal" or "consent". Assignments stay in the caller.
ce_take() {
  case $ce_kind in
    proposal)
      case $1 in *"\"root\":\"$ce_d\""*) ce_proposal=1 ;; esac
      return ;;
  esac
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
# A long directory (the e2e suite enables a repo per test) is one awk, except under bash, whose
# own reads of those files are cheaper than a process. Opening each file from dash, or walking
# the lines in bash, costs more than the supervision budget.
ce_scan() {
  [ -d "$1" ] || return 0
  ce_kind=$2
  ce_n=0
  for ce_record in "$1"/*.json; do
    [ -f "$ce_record" ] || return 0
    ce_n=$((ce_n + 1))
    [ "$ce_n" -gt 4 ] && break
  done
  if [ "$ce_n" -gt 4 ] && [ -z "${BASH_VERSION:-}" ]; then
    # One process, and the last line counts even without a newline. A disable record that
    # sorts last must still win, or a crash there blocks.
    ce_flags=$(awk -v d="$ce_d" -v g="$ce_g" -v kind="$ce_kind" '
      {
        line = $0
        if (index(line, "\"root\":\"" d "\"")) {
          if (kind == "proposal") prop = 1
          else {
            if (index(line, "\"disabled\":true")) roff = 1
            if (index(line, "\"common\":\"" g "\"")) ron = 1
          }
        }
        if (kind != "proposal" && index(line, "\"repo\":\"" g "\"")) {
          if (index(line, "\"disabled\":true")) poff = 1
          else pon = 1
        }
      }
      END { printf "%d %d %d %d %d\n", roff+0, poff+0, ron+0, pon+0, prop+0 }
    ' "$1"/*.json) || return 0
    ce_roff=${ce_flags%% *}
    ce_rest=${ce_flags#* }
    ce_poff=${ce_rest%% *}
    ce_rest=${ce_rest#* }
    ce_ron=${ce_rest%% *}
    ce_rest=${ce_rest#* }
    ce_pon=${ce_rest%% *}
    ce_prop=${ce_rest#* }
    ce_prop=${ce_prop%% *}
    [ "$ce_roff" = 1 ] && ce_root_off=1
    [ "$ce_poff" = 1 ] && ce_project_off=1
    [ "$ce_ron" = 1 ] && ce_root_on=1
    [ "$ce_pon" = 1 ] && ce_repo_on=1
    [ "$ce_prop" = 1 ] && ce_proposal=1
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
  ce_root_off=; ce_project_off=; ce_root_on=; ce_repo_on=; ce_proposal=
  ce_scan "$data/consent" consent
  ce_scan "$data/proposals" proposal
  if [ -n "$ce_project_off" ] || [ -n "$ce_root_off" ]; then return 1; fi
  if [ -n "$ce_root_on" ] || [ -n "$ce_repo_on" ] || [ -n "$ce_proposal" ]; then return 0; fi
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
    if [ -n "$records" ]; then
      printf '%s' "$records" | grep -qF '"disabled":true' && return 1
      grep -hF "\"repo\":\"$g\"" "$data/consent/"*.json 2>/dev/null | grep -qF '"disabled":true' && return 1
      { [ -n "$unknown" ] || printf '%s' "$records" | grep -qF "\"common\":\"$g\""; } && return 0
    fi
    [ -z "$unknown" ] && [ -e "$d/.git" ] && [ "$g" != "$r" ] && grep -qF "{\"repo\":\"$g\"}" "$data/consent/"*.json 2>/dev/null && return 0
    grep -qF "\"root\":\"$r\"," "$data/proposals/"*.json 2>/dev/null && return 0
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
    printf '%s\n' "PREGATE NOTE engine-failure: ${2:-the project engine did not answer}. This call was not checked. Not blocked." >&2
    exit 0
  fi
  hint=${2:-"Run pregate prepare in this project, then pregate doctor."}
  case ${1:-pre} in
  stop)
    printf '{"decision":"block","reason":"PREGATE could not verify this turn: %s; report it to the user"}\n' "$hint"
    exit 2 ;;
  session-start)
    printf '{"systemMessage":"PREGATE could not prepare this session: %s. %s"}\n' "$hint" "$hint"
    exit 0 ;;
  post-invocation)
    exit 0 ;;
  *) why="PREGATE could not evaluate: $hint; report it to the user"
    if [ "$hook_harness" = agy ]; then
      text=$(printf '%s' "$why" | tr '\n\r' '  ' | sed 's/\\/\\\\/g; s/"/\\"/g')
      printf '{"decision":"deny","reason":"%s"}\n' "$text"
      exit 0
    fi ;;
  esac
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
    pre_flat=$(mktemp 2>/dev/null) || { rm -f "$pre_in" "$pre_candidates"; exit 0; }
    tr '\n\r' '  ' <"$pre_in" >"$pre_flat" || { rm -f "$pre_in" "$pre_candidates" "$pre_flat"; exit 0; }
    workspace=$(sed -n 's/.*"workspacePaths"[[:space:]]*:[[:space:]]*\[[[:space:]]*"\([^"\\]*\)".*/\1/p' "$pre_flat") || workspace=
    [ -n "$workspace" ] && printf '%s\n' "$workspace" >>"$pre_candidates"
    grep -oE '"(cwd|workspaceRoot|workspace_root|file_path|filePath|TargetFile|Path|Cwd)"[[:space:]]*:[[:space:]]*"[^"\\]*"' "$pre_flat" 2>/dev/null \
      | sed -n 's/.*"\([^"\\]*\)"$/\1/p' >>"$pre_candidates"
    # An edit names a file, which may not exist yet: its nearest existing folder decides.
    while IFS= read -r candidate; do
      while [ -n "$candidate" ] && [ ! -d "$candidate" ]; do
        case $candidate in /?*/*) candidate=${candidate%/*} ;; *) candidate= ;; esac
      done
      [ -n "$candidate" ] && consent_enforced "$candidate" && enforced=1 && break
    done <"$pre_candidates"
    rm -f "$pre_candidates" "$pre_flat"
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
[ -n "$version" ] || fail_closed pre "the lock names no valid engine version"
installed || fail_closed pre "engine $version is not installed; run pregate prepare"
PATH=$path
if [ -x "$local_engine" ] && [ -s "$local_engine" ]; then
  PREGATE_PROJECT_ENGINE=$local_engine exec "$local_engine" --supervise "$data" "$version" "$@"
fi
exec "$data/$version/pregate" --supervise "$data" "$version" "$@"
