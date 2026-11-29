#!/bin/bash
set -e
cd "$(dirname "$0")"
export LD_LIBRARY_PATH="$PWD/vendor${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PYTHONTZPATH="$PWD/vendor/zoneinfo"
exec .venv/bin/python app.py
