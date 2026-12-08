"""Settings for the concierge agent. Secrets come from the environment, never from code."""
import json
import os
from pathlib import Path

from dotenv import load_dotenv

AGENT_DIR = Path(__file__).resolve().parent
APP_DIR = AGENT_DIR.parent
DATA_DIR = AGENT_DIR / "data"  # inside agent/ so the agent deploys on its own

# First file wins for each variable; real environment variables beat all of them.
for env_file in (AGENT_DIR / ".env", APP_DIR / ".env.local", APP_DIR / ".env", APP_DIR.parent / ".env"):
    if env_file.exists():
        load_dotenv(env_file, override=False)

API_KEY = os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_KEY")
MODEL = os.getenv("NORA_MODEL", "claude-sonnet-5-5")  # the model named in the demo brief
EFFORT = os.getenv("NORA_EFFORT", "medium")
# Spoken turns favor speed: less deliberation before Nora answers out loud.
VOICE_EFFORT = os.getenv("NORA_VOICE_EFFORT", "low")
MAX_STEPS = int(os.getenv("NORA_MAX_STEPS", "8"))
PORT = int(os.getenv("NORA_AGENT_PORT", "8100"))
# Nora's speaking voice (Microsoft neural voices via edge-tts; free, no key). en-IE-EmilyNeural is an Irish woman.
TTS_VOICE = os.getenv("NORA_VOICE", "en-IE-EmilyNeural")
TTS_RATE = os.getenv("NORA_VOICE_RATE", "+4%")
TTS_VOLUME = os.getenv("NORA_VOICE_VOLUME", "+25%")  # Emily is soft at the default level
# The free voice service is flaky: ask this many times at once and keep the first that answers,
# giving up on a stalled request quickly.
TTS_PARALLEL = int(os.getenv("NORA_TTS_PARALLEL", "2"))
TTS_CONNECT_TIMEOUT = int(os.getenv("NORA_TTS_CONNECT_TIMEOUT", "4"))
TTS_RECEIVE_TIMEOUT = int(os.getenv("NORA_TTS_RECEIVE_TIMEOUT", "5"))


def load(name: str):
    return json.loads((DATA_DIR / name).read_text())
