FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data APP_HOST=0.0.0.0 APP_PORT=8770
WORKDIR /srv
COPY pyproject.toml ./
COPY somehow_reader ./somehow_reader
RUN pip install --no-cache-dir . && mkdir -p /data
EXPOSE 8770
CMD ["somehow-reader"]
