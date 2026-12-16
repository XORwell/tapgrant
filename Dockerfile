FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TAPGRANT_HOST=0.0.0.0 \
    TAPGRANT_PORT=8080 \
    TAPGRANT_DB=/data/tapgrant.db \
    TAPGRANT_POLICY=compare_code

WORKDIR /app

COPY pyproject.toml README.md ./
COPY tapgrant ./tapgrant

RUN pip install --no-cache-dir . \
    && addgroup --system tapgrant \
    && adduser --system --ingroup tapgrant --home /home/tapgrant tapgrant \
    && mkdir -p /data \
    && chown -R tapgrant:tapgrant /data /app

USER tapgrant

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD python -c "import os, urllib.request; port = os.environ.get('TAPGRANT_PORT', '8080'); urllib.request.urlopen(f'http://127.0.0.1:{port}/healthz', timeout=2)"

ENTRYPOINT ["tapgrant"]
CMD ["serve"]
