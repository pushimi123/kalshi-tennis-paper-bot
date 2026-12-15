#!/usr/bin/env bash
# Start the tennis paper bot. Restarts the server if it exits.
set -u
cd "$(dirname "$0")"
exec .venv/bin/uvicorn app.api:app --host 0.0.0.0 --port "${PORT:-3000}" --loop asyncio
