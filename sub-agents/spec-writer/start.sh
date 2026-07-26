#!/usr/bin/env bash
#
# start.sh - Start the spec-writer sub-agent server
#
# Usage: ./start.sh
#
# This script sets up the Python environment, installs dependencies if needed,
# and starts the FastAPI server on port 8080 (matching step7-async-aidlc.ts).
#
# The server binds 127.0.0.1 by default because the dashboard stream carries
# document previews and conversation text over plain HTTP. Export
# SPEC_WRITER_HOST=0.0.0.0 (and SPEC_WRITER_DASHBOARD_TOKEN) to expose it.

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

HOST="${SPEC_WRITER_HOST:-127.0.0.1}"
PORT="${SPEC_WRITER_PORT:-8080}"

echo "==> Starting spec-writer sub-agent on http://${HOST}:${PORT}"
echo "    Dashboard: http://localhost:${PORT}/dashboard/"
echo "    Press Ctrl+C to stop"
echo ""

exec uvicorn main:app --host "$HOST" --port "$PORT"
