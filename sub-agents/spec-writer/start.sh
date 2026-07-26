#!/usr/bin/env bash
#
# start.sh - Start the spec-writer sub-agent server
#
# Usage: ./start.sh
#
# This script sets up the Python environment, installs dependencies if needed,
# and starts the FastAPI server on port 8080 (matching step7-async-aidlc.ts).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Use Python 3.10 via pyenv
export PYENV_VERSION=3.10.20

echo "==> Using Python $(python --version 2>&1)"

# Install requirements if not already installed
if ! python -c "import fastapi, uvicorn, strands" 2>/dev/null; then
    echo "==> Installing dependencies..."
    pip install -r requirements.txt --quiet
fi

echo "==> Starting spec-writer sub-agent on http://0.0.0.0:8080"
echo "    Press Ctrl+C to stop"
echo ""

exec uvicorn main:app --host 0.0.0.0 --port 8080
