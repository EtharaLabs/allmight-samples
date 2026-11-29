#!/bin/sh
set -eu
cd "$(dirname "$0")"
export LD_LIBRARY_PATH="$PWD/vendor${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$PWD/.venv/bin/python" -W ignore::DeprecationWarning web.py
