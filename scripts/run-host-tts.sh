#!/bin/bash
# Run the TTS server on the host with an existing Irodori-TTS checkout and its virtualenv
# (created with `uv sync --extra cu128`). Voices are kept in ./data/voices, like the container.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
IRODORI_DIR=${IRODORI_DIR:-$HOME/Irodori-TTS}
export TTS_VOICES_DIR=${TTS_VOICES_DIR:-$here/data/voices}
export PYTHONPATH=$IRODORI_DIR
exec "$IRODORI_DIR/.venv/bin/python" "$here/tts/server.py" --host 127.0.0.1 --port "${TTS_PORT:-8771}" "$@"
