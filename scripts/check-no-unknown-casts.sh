#!/usr/bin/env bash
# Fails when a test casts through `unknown` (an untyped fake the compiler cannot check). Use test/helpers/ instead.
set -u
cd "$(dirname "$0")/.."
if grep -rn --include='*.ts' 'as unknown as' test/; then
  echo "check-no-unknown-casts: found 'as unknown as' in test/ (use test/helpers/fake-docker.ts or make-stack.ts)" >&2
  exit 1
fi
echo "check-no-unknown-casts: none in test/"
