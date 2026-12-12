#!/bin/sh
set -eu
exec flock --no-fork /tmp/iam-test-infra.lock "$@"
