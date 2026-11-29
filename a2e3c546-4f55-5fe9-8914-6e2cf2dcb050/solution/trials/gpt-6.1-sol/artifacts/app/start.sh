#!/bin/bash
set -e
cd "$(dirname "$0")"
export LD_LIBRARY_PATH="$PWD/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export PYTHONTZPATH="$PWD/runtime/zoneinfo"
export PYTHONHOME="$PWD/runtime"
exec .venv/bin/python app.py
