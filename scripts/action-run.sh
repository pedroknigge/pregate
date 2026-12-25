#!/usr/bin/env bash
# Commands for the composite action. Each mode has its own default. check scans the
# tree. audit takes no extra flags (it rejects --all). ratchet is check --ratchet and
# stops before running when base is empty, including when a SARIF path is set. fitness runs
# the adopted verifiers, which are project code: it belongs in a job of its own.
set -euo pipefail

mode=${PREGATE_MODE:-check}
base=${PREGATE_BASE:-}
args=${PREGATE_ARGS:-}
sarif=${PREGATE_SARIF:-}
no_fitness=${PREGATE_NO_FITNESS:-false}

case "$mode" in
  check|audit|ratchet|fitness) ;;
  *)
    echo "action-run: unknown mode '$mode' (expected check, audit, ratchet or fitness)" >&2
    exit 2
    ;;
esac

if [ "$mode" = "ratchet" ] && [ -z "$base" ]; then
  echo "action-run: mode ratchet requires the base input (a git ref or SHA). Nothing was checked." >&2
  exit 1
fi

deferred=""
case "$no_fitness" in
  ""|false) ;;
  true) deferred="--no-fitness" ;;
  *)
    echo "action-run: no-fitness must be true or false, not '$no_fitness'" >&2
    exit 2
    ;;
esac
if [ -n "$deferred" ] && [ "$mode" != "check" ] && [ "$mode" != "ratchet" ]; then
  echo "action-run: no-fitness applies to the check and ratchet modes, not to $mode. Nothing was checked." >&2
  exit 2
fi
if [ "$mode" = "fitness" ] && [ -n "$sarif" ]; then
  echo "action-run: mode fitness has no SARIF report. Remove the sarif input. Nothing was checked." >&2
  exit 2
fi

# An empty args input means the mode default, not a flag the caller typed.
if [ -z "$args" ] && [ "$mode" = "check" ]; then
  args="--all"
fi

# The report holds the reason of a failure; the job log would otherwise show only an exit code.
if [ -n "$sarif" ]; then
  trap '[ "$?" -eq 0 ] || echo "action-run: the check did not pass. The findings and the reason are in $sarif." >&2' EXIT
fi

if [ "$mode" = "fitness" ]; then
  pregate fitness run --all
elif [ "$mode" = "ratchet" ]; then
  # shellcheck disable=SC2086
  if [ -n "$sarif" ]; then
    pregate check --ratchet --base "$base" $deferred --format sarif > "$sarif"
  else
    pregate check --ratchet --base "$base" $deferred
  fi
elif [ "$mode" = "audit" ]; then
  if [ -n "$sarif" ]; then
    # shellcheck disable=SC2086
    pregate audit $args --sarif > "$sarif"
  else
    # shellcheck disable=SC2086
    pregate audit $args
  fi
else
  if [ -n "$sarif" ]; then
    # shellcheck disable=SC2086
    pregate check $args $deferred --format sarif > "$sarif"
  else
    # shellcheck disable=SC2086
    pregate check $args $deferred
  fi
fi
