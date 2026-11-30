#!/bin/bash
# CI only. Install Homebrew formulae on a hosted macOS runner. Skip
# Homebrew's self-update, the usual cause of slow and flaky installs, and
# retry transient failures such as a failed sandbox check.
set -uo pipefail
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1
attempts=${BREW_INSTALL_ATTEMPTS:-3} delay=${BREW_INSTALL_DELAY_SECONDS:-15}
for attempt in $(seq 1 "$attempts"); do
  if brew install "$@"; then exit 0; fi
  if [ "$attempt" -lt "$attempts" ]; then
    echo "brew install $* failed (attempt $attempt of $attempts); retrying in ${delay}s" >&2
    sleep "$delay"
  fi
done
echo "brew install $* failed after $attempts attempts" >&2
exit 1
