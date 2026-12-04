#!/bin/sh
# Starts the server of a try. Ctrl+C stops it.
exec node "$(dirname "$0")/server.mjs" start "$@"
