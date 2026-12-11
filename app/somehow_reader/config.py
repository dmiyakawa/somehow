from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _list(name: str, default: str) -> list[str]:
    return [x.strip() for x in os.environ.get(name, default).split(",") if x.strip()]


@dataclass(frozen=True)
class Settings:
    data_dir: Path = Path(os.environ.get("DATA_DIR", "./data"))
    tts_url: str = os.environ.get("TTS_URL", "http://127.0.0.1:8771").rstrip("/")
    openrouter_api_key: str = os.environ.get("OPENROUTER_API_KEY", "")
    openrouter_base: str = os.environ.get("OPENROUTER_BASE", "https://openrouter.ai/api/v1").rstrip("/")
    default_model: str = os.environ.get("OPENROUTER_DEFAULT_MODEL", "anthropic/claude-sonnet-5.5")
    suggested_models: list[str] = field(
        default_factory=lambda: _list(
            "OPENROUTER_MODELS",
            "anthropic/claude-sonnet-5.5,anthropic/claude-haiku-5.5,"
            "google/gemini-3.8-flash,deepseek/deepseek-v4.1-flash",
        )
    )
    user_agent: str = "SomehowReader/0.1"


settings = Settings()
