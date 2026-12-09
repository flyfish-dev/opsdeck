#!/bin/bash
cd "$(dirname "$0")" || exit 1
exec node --env-file-if-exists=.env scripts/serve.mjs
