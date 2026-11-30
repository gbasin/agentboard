#!/bin/bash
# Source from CI orchestration. Retry readiness probes, never test execution.
wait_backend_ready() {
  local backend_pid=$1 timeout=$2
  local deadline=$((SECONDS + timeout)) remaining probe_timeout status=28
  while :; do
    if ! kill -0 "$backend_pid" 2>/dev/null; then
      echo "Backend process $backend_pid exited before tests; inspect archived fixture logs." >&2
      return 1
    fi
    remaining=$((deadline - SECONDS))
    if [ "$remaining" -le 0 ]; then return "$status"; fi
    probe_timeout=$remaining
    if [ "$probe_timeout" -gt 10 ]; then probe_timeout=10; fi
    if curl --max-time "$probe_timeout" -fsS http://127.0.0.1:4151/api/library/health >/dev/null; then
      return 0
    else
      status=$?
    fi
    if [ "$SECONDS" -lt "$deadline" ]; then sleep 1; fi
  done
}
# A fresh hosted runner stays above load 50 for about its first 25 minutes,
# and UI waits on the app's own screens then time out. Before the first
# batch's tests, wait until the 1-minute load average drops below the
# threshold. Start anyway after the timeout: the wait buys margin, it is
# not a precondition.
wait_load_settled() {
  local threshold=$1 timeout=$2 poll=${IOS_E2E_LOAD_POLL_SECONDS:-10}
  local deadline=$((SECONDS + timeout)) load
  while :; do
    load=$(sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1}')
    if awk -v l="$load" -v t="$threshold" 'BEGIN { exit !(l < t) }'; then
      echo "[ios-ci] load $load below $threshold after $((SECONDS - deadline + timeout)) s"
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "[ios-ci] load $load still at or above $threshold after $timeout s; starting tests"
      return 0
    fi
    sleep "$poll"
  done
}
