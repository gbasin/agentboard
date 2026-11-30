#!/bin/bash
# CI only. Source from ci-e2e.sh. A 3-CPU hosted runner stays at load 250-700
# while the Simulator runs, and the fixture backend then waits seconds for CPU.
# Raise this shell's priority before it starts tmux, the backend and fixtures,
# so every process it launches inherits the raised priority. Turn off
# Simulator logging, and run the host log daemon as a background task.
# Each step is best effort: a host without passwordless sudo keeps defaults.
ci_raise_priority() {
  sudo -n renice -n -15 -p "$$" >/dev/null 2>&1 || true
  echo "[ios-ci] priority: shell $$ nice $(ps -o nice= -p "$$" | tr -d ' ')"
}
ci_quiet_simulator() {
  local udid=$1 pid
  xcrun simctl spawn "$udid" log config --mode "level:off" >/dev/null 2>&1 || true
  for pid in $(pgrep -x diagnosticd 2>/dev/null); do
    sudo -n taskpolicy -b -p "$pid" >/dev/null 2>&1 || true
  done
  echo "[ios-ci] quiet simulator: logging off, diagnosticd background"
}
