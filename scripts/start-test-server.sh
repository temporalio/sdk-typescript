#!/usr/bin/env bash
set -euo pipefail

cd -- "$1"

healthy() {
  temporal operator cluster health --address 127.0.0.1:7233 --command-timeout 1s 2>/dev/null
}

if healthy >/dev/null; then
  echo 'A Temporal server is already serving on localhost:7233; use an isolated test runner.' >&2
  exit 1
fi

# Disable graceful poll shutdown because it can make Core panic on worker shutdown.
temporal server start-dev \
  --db-filename temporal.sqlite \
  --sqlite-pragma journal_mode=WAL \
  --sqlite-pragma synchronous=OFF \
  --headless \
  --dynamic-config-value system.enableActivityEagerExecution=true \
  --dynamic-config-value history.enableRequestIdRefLinks=true \
  --dynamic-config-value frontend.activityAPIsEnabled=true \
  --dynamic-config-value activity.enableStandalone=true \
  --dynamic-config-value activity.startDelayEnabled=true \
  --dynamic-config-value 'activity.longPollTimeout="5000ms"' \
  --dynamic-config-value history.enableChasm=true \
  --dynamic-config-value history.enableTransitionHistory=true \
  --dynamic-config-value frontend.enableCancelWorkerPollsOnShutdown=false \
  </dev/null > devserver.log 2>&1 &
server=$!

for ((attempt = 0; attempt < 30; attempt++)); do
  kill -0 "$server" 2>/dev/null || break
  if healthy; then
    exit 0
  fi
  sleep 1
done

kill "$server" 2>/dev/null || true
cat devserver.log >&2
exit 1
