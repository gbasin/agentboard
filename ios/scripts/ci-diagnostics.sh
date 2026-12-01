#!/bin/bash
# Source from CI scripts. Phase stdout stays available for command substitution.
ci_snapshot() {
  {
    printf '\n=== %s phase=%s ===\n' "$(date -u +%FT%TZ)" "${1:-periodic}"
    uptime
    printf 'processes=%s\n' "$(ps -A -o pid= | wc -l | tr -d ' ')"
    ps -Ao pid,ppid,%cpu,%mem,rss,etime,comm | sort -k3 -nr | head -25
    printf -- '--- by resident memory ---\n'
    ps -Ao pid,ppid,%cpu,%mem,rss,etime,comm | sort -k5 -nr | head -10
    df -h / | tail -1
    if command -v vm_stat >/dev/null 2>&1; then vm_stat; fi
  } >> "$CI_DIAGNOSTICS_PATH/resources.log" 2>&1 || true
}

ci_diagnostics_start() {
  CI_DIAGNOSTICS_PATH="${IOS_CI_DIAGNOSTICS_DIR:-/tmp/ab-ios-diagnostics}/$1-$$"
  export CI_DIAGNOSTICS_PATH
  mkdir -p "$CI_DIAGNOSTICS_PATH"
  {
    printf 'ImageOS=%s\nImageVersion=%s\nDEVELOPER_DIR=%s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}" "${DEVELOPER_DIR:-}"
    printf 'CPUs=%s\nMemoryBytes=%s\n' "$(sysctl -n hw.ncpu 2>/dev/null || echo unknown)" "$(sysctl -n hw.memsize 2>/dev/null || echo unknown)"
    printf 'CoreSimulatorVersion='
    /usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' /Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/Info.plist 2>/dev/null || printf 'unknown\n'
  } > "$CI_DIAGNOSTICS_PATH/environment.txt"
  printf 'phase\tstarted_utc\tduration_seconds\texit_status\n' > "$CI_DIAGNOSTICS_PATH/phases.tsv"
  ci_snapshot start
  # Sleep is a child we explicitly reap when the sampler is stopped.
  (
    sampler_sleep=
    trap 'kill "$sampler_sleep" 2>/dev/null || true; exit 0' TERM INT
    while :; do
      sleep "${IOS_CI_SAMPLE_INTERVAL:-30}" & sampler_sleep=$!
      wait "$sampler_sleep" || exit 0
      ci_snapshot periodic
    done
  ) &
  CI_DIAGNOSTICS_PID=$!
}

ci_diagnostics_stop() {
  if [ -n "${CI_DIAGNOSTICS_PID:-}" ]; then
    kill "$CI_DIAGNOSTICS_PID" 2>/dev/null || true
    wait "$CI_DIAGNOSTICS_PID" 2>/dev/null || true
    unset CI_DIAGNOSTICS_PID
    ci_snapshot stop
  fi
  return 0
}

# Native List reorder runs as a system drag session owned by the Simulator's
# druid daemon. When druid exits during a session the drag has no effect, and
# only the Simulator log and crash reports show it. On Xcode 27.2 the
# Simulator rejects the system-wide level change in ci_quiet_simulator, so the
# log stays available. Keep druid's own log, launchd and runningboard reports
# of its exits, the app's drag log, and any druid crash report.
ci_capture_drag_log() {
  [ -n "${CI_DIAGNOSTICS_PATH:-}" ] || return 0
  xcrun simctl spawn "$1" log show --start "$2" --style compact \
    --predicate 'process == "druid" OR subsystem == "com.apple.DragUI" OR ((process == "runningboardd" OR process == "launchd_sim") AND eventMessage CONTAINS "druid") OR (process == "AgentboardSpike" AND category == "Dragging")' \
    > "$CI_DIAGNOSTICS_PATH/drag-ui.log" 2>&1 || true
  # launchd keeps the daemon's last exit reason, such as a memory idle exit.
  xcrun simctl spawn "$1" launchctl print "user/$(id -u)/com.apple.DragUI.druid" \
    > "$CI_DIAGNOSTICS_PATH/druid-launchd.txt" 2>&1 || true
  find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name 'druid*' -newer "$CI_DIAGNOSTICS_PATH/environment.txt" \
    -exec cp {} "$CI_DIAGNOSTICS_PATH/" \; 2>/dev/null || true
}

ci_phase() (
  set -e
  # The EXIT trap records failures without wrapping the command in an if, which
  # would disable errexit inside shell functions. State changes stay local.
  # Bash 3.2 unwinds function locals before its EXIT trap on errexit. These
  # variables belong to this subshell so the trap retains them on every path.
  phase=$1 started=$SECONDS started_utc=
  shift
  started_utc=$(date -u +%FT%TZ)
  trap 'status=$?; duration=$((SECONDS - started)); printf "%s\t%s\t%s\t%s\n" "$phase" "$started_utc" "$duration" "$status" >> "$CI_DIAGNOSTICS_PATH/phases.tsv"; printf "[ios-ci] %s: %ss (exit %s)\n" "$phase" "$duration" "$status" >&2; printf "\n=== %s phase=%s:end ===\n" "$(date -u +%FT%TZ)" "$phase" >> "$CI_DIAGNOSTICS_PATH/resources.log"; exit "$status"' EXIT
  printf '[ios-ci] %s: starting %s\n' "$phase" "$started_utc" >&2
  # Keep resource probes off phase boundaries; the sampler records periodic usage.
  printf '\n=== %s phase=%s:start ===\n' "$started_utc" "$phase" >> "$CI_DIAGNOSTICS_PATH/resources.log"
  "$@"
)
