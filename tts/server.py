"""Somehow Reader TTS server: a small HTTP wrapper around Irodori-TTS.

Runs either inside the `tts` container or directly on the host with the
Irodori-TTS virtualenv (fastapi / uvicorn / soundfile come with gradio):

    ~/Irodori-TTS/.venv/bin/python tts/server.py --host 127.0.0.1 --port 8771
"""

from __future__ import annotations

import argparse
import io
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path

import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from irodori_tts.inference_runtime import (
    InferenceRuntime,
    RuntimeKey,
    SamplingRequest,
    default_runtime_device,
    download_hf_checkpoint,
)

log = logging.getLogger("somehow-tts")

CHECKPOINT = os.environ.get("TTS_CHECKPOINT", "Aratako/Irodori-TTS-v4.1-Small")
DEVICE = os.environ.get("TTS_DEVICE", "") or default_runtime_device()
PRECISION = os.environ.get("TTS_PRECISION", "bf16" if DEVICE.startswith("cuda") else "fp32")
CODEC_DEVICE = os.environ.get("TTS_CODEC_DEVICE", "") or DEVICE
DEFAULT_STEPS = int(os.environ.get("TTS_NUM_STEPS", "0")) or None
VOICES_DIR = Path(os.environ.get("TTS_VOICES_DIR", Path(__file__).resolve().parent / "voices"))

DEFAULT_CAPTION = "落ち着いた声の女性が、聞き取りやすく穏やかに朗読している。"

app = FastAPI(title="Somehow Reader TTS")
_runtime: InferenceRuntime | None = None
_load_error: str | None = None
_lock = threading.Lock()


def _load_runtime() -> None:
    global _runtime, _load_error
    try:
        t0 = time.time()
        ckpt = CHECKPOINT
        if not Path(ckpt).exists():
            ckpt = download_hf_checkpoint(ckpt)
        _runtime = InferenceRuntime.from_key(
            RuntimeKey(
                checkpoint=ckpt,
                model_device=DEVICE,
                model_precision=PRECISION,
                codec_device=CODEC_DEVICE,
                codec_precision="fp32",
            )
        )
        log.info("model loaded in %.1fs (device=%s precision=%s)", time.time() - t0, DEVICE, PRECISION)
    except Exception as e:  # noqa: BLE001
        _load_error = f"{type(e).__name__}: {e}"
        log.exception("failed to load model")


def _require_runtime() -> InferenceRuntime:
    if _runtime is None:
        raise HTTPException(503, _load_error or "model is loading")
    return _runtime


# ---------------------------------------------------------------- voices

_VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _voice_dir(voice_id: str) -> Path:
    if not _VOICE_ID_RE.match(voice_id):
        raise HTTPException(400, "bad voice id")
    return VOICES_DIR / voice_id


def _voice_meta(voice_id: str) -> dict:
    d = _voice_dir(voice_id)
    meta_path = d / "voice.json"
    if not meta_path.exists():
        raise HTTPException(404, "voice not found")
    return json.loads(meta_path.read_text(encoding="utf-8"))


def _list_voices() -> list[dict]:
    out = []
    if VOICES_DIR.exists():
        for meta_path in sorted(VOICES_DIR.glob("*/voice.json")):
            out.append(json.loads(meta_path.read_text(encoding="utf-8")))
    out.sort(key=lambda v: v.get("created", 0))
    return out


def _save_voice(name: str, caption: str | None, wav_bytes: bytes, source: str) -> dict:
    voice_id = uuid.uuid4().hex[:12]
    d = _voice_dir(voice_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / "ref.wav").write_bytes(wav_bytes)
    meta = {
        "id": voice_id,
        "name": name,
        "caption": caption or "",
        "source": source,
        "created": time.time(),
    }
    (d / "voice.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    return meta


# ---------------------------------------------------------------- synthesis


def _synthesize(
    text: str,
    *,
    caption: str | None,
    ref_wav: str | None,
    seed: int | None,
    num_steps: int | None,
    duration_scale: float,
) -> tuple[bytes, float, float]:
    runtime = _require_runtime()
    caption = (caption or "").strip() or None
    req = SamplingRequest(
        text=text,
        caption=caption,
        ref_wav=ref_wav,
        no_ref=ref_wav is None,
        num_steps=num_steps or DEFAULT_STEPS,
        duration_scale=duration_scale,
        max_seconds=45.0,
        seed=seed,
    )
    with _lock:
        t0 = time.time()
        result = runtime.synthesize(req, log_fn=None)
        elapsed = time.time() - t0
    audio = result.audio.detach().float().cpu()
    if audio.dim() > 1:
        audio = audio.squeeze(0) if audio.shape[0] == 1 else audio.mean(dim=0)
    buf = io.BytesIO()
    sf.write(buf, audio.numpy(), result.sample_rate, format="WAV", subtype="PCM_16")
    duration = audio.shape[-1] / result.sample_rate
    return buf.getvalue(), elapsed, duration


class SynthesizeBody(BaseModel):
    text: str = Field(min_length=1, max_length=400)
    voice_id: str | None = None
    caption: str | None = None
    seed: int | None = 1234
    num_steps: int | None = Field(default=None, ge=1, le=100)
    duration_scale: float = Field(default=1.0, ge=0.5, le=2.0)


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok" if _runtime else ("error" if _load_error else "loading"),
        "error": _load_error,
        "checkpoint": CHECKPOINT,
        "device": DEVICE,
        "precision": PRECISION,
        "default_caption": DEFAULT_CAPTION,
    }


@app.post("/v1/synthesize")
def synthesize(body: SynthesizeBody) -> Response:
    ref_wav = None
    caption = body.caption
    if body.voice_id:
        meta = _voice_meta(body.voice_id)
        ref_wav = str(_voice_dir(body.voice_id) / "ref.wav")
        if caption is None:
            caption = meta.get("caption") or None
    elif caption is None:
        caption = DEFAULT_CAPTION
    wav, elapsed, duration = _synthesize(
        body.text,
        caption=caption,
        ref_wav=ref_wav,
        seed=body.seed,
        num_steps=body.num_steps,
        duration_scale=body.duration_scale,
    )
    return Response(
        wav,
        media_type="audio/wav",
        headers={"X-Synth-Seconds": f"{elapsed:.3f}", "X-Audio-Seconds": f"{duration:.3f}"},
    )


class VoiceDesignBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    caption: str = Field(min_length=1, max_length=300)
    sample_text: str = Field(
        default="むかしむかし、ある山のふもとの小さな村に、ひとりのおじいさんが住んでいました。",
        min_length=1,
        max_length=300,
    )
    seed: int | None = None


@app.get("/v1/voices")
def list_voices() -> list[dict]:
    return _list_voices()


@app.post("/v1/voices")
def design_voice(body: VoiceDesignBody) -> dict:
    """Generate a sample from a caption and keep it as the reference for a stable voice."""
    wav, _, _ = _synthesize(
        body.sample_text,
        caption=body.caption,
        ref_wav=None,
        seed=body.seed,
        num_steps=None,
        duration_scale=1.0,
    )
    return _save_voice(body.name, body.caption, wav, "design")


@app.post("/v1/voices/upload")
async def upload_voice(
    name: str = Form(...), caption: str = Form(""), file: UploadFile = File(...)
) -> dict:
    data = await file.read()
    if len(data) > 30 * 1024 * 1024:
        raise HTTPException(413, "file too large")
    try:
        audio, sr = sf.read(io.BytesIO(data), always_2d=False)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"cannot read audio: {e}") from e
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    return _save_voice(name, caption, buf.getvalue(), "upload")


@app.get("/v1/voices/{voice_id}/sample.wav")
def voice_sample(voice_id: str) -> FileResponse:
    _voice_meta(voice_id)
    return FileResponse(_voice_dir(voice_id) / "ref.wav", media_type="audio/wav")


@app.delete("/v1/voices/{voice_id}")
def delete_voice(voice_id: str) -> dict:
    _voice_meta(voice_id)
    d = _voice_dir(voice_id)
    for p in d.iterdir():
        p.unlink()
    d.rmdir()
    return {"deleted": voice_id}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default=os.environ.get("TTS_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("TTS_PORT", "8771")))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    VOICES_DIR.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=_load_runtime, daemon=True).start()
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
