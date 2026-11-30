#!/bin/bash
# CI only. Source from ci-e2e.sh. A 3-CPU hosted runner reaches load 250-700
# while the Simulator boots, and the fixture backend then waits seconds for CPU.
# Raise this shell's priority before it starts tmux, the backend and fixtures,
# so they inherit it, then restore it before xcodebuild: a raised test runner
# competes with the Simulator's SpringBoard, which then denies app launches.
# Turn off Simulator logging, and run the host log daemon as a background task.
# Each step is best effort: a host without passwordless sudo keeps defaults.
ci_set_priority() {
  sudo -n renice "$1" -p "$$" >/dev/null 2>&1 || true
  echo "[ios-ci] priority: shell $$ nice $(ps -o nice= -p "$$" | tr -d ' ')"
}
ci_raise_priority() { ci_set_priority -15; }
ci_restore_priority() { ci_set_priority 0; }
ci_quiet_simulator() {
  local udid=$1 pid
  xcrun simctl spawn "$udid" log config --mode "level:off" >/dev/null 2>&1 || true
  for pid in $(pgrep -x diagnosticd 2>/dev/null); do
    sudo -n taskpolicy -b -p "$pid" >/dev/null 2>&1 || true
  done
  echo "[ios-ci] quiet simulator: logging off, diagnosticd background"
}
