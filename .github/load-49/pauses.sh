#!/usr/bin/env bash
# Run tests while the process is paused again and again, as on a machine that gives it no CPU for a while.
# Usage: pauses.sh <seconds paused> <seconds running> <test arguments...>
paused=$1 running=$2
shift 2
bun test "$@" &
pid=$!
while kill -STOP "$pid" 2>/dev/null; do sleep "$paused"; kill -CONT "$pid" 2>/dev/null; sleep "$running"; done
wait "$pid"
