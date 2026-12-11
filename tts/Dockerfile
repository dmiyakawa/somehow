# Irodori-TTS on CUDA. The PyTorch cu128 wheels bundle the CUDA runtime, so a plain
# Python image is enough; the host needs the NVIDIA driver and nvidia-container-toolkit.
FROM python:3.12-slim
ARG IRODORI_REPO=https://github.com/Aratako/Irodori-TTS.git
ARG IRODORI_REF=89f9d8f
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/opt/venv \
    HF_HOME=/hf TTS_VOICES_DIR=/voices TTS_HOST=0.0.0.0 TTS_PORT=8771
RUN apt-get update && apt-get install -y --no-install-recommends git ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.6 /uv /usr/local/bin/uv
WORKDIR /opt/irodori
RUN git clone "$IRODORI_REPO" . && git checkout "$IRODORI_REF" \
    && uv sync --frozen --extra cu128 --no-dev \
    && rm -rf /root/.cache
ENV PATH=/opt/venv/bin:$PATH PYTHONPATH=/opt/irodori
COPY server.py /opt/somehow-tts/server.py
EXPOSE 8771
CMD ["python", "/opt/somehow-tts/server.py"]
