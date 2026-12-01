FROM node:22.23.5-bookworm-slim AS frontend
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json index.html ./
COPY src ./src
COPY public ./public
RUN npm run build

FROM python:3.14.10-slim
COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /bin/uv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DB_PATH=/data/portal.db \
    UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=0 PATH="/app/.venv/bin:$PATH"
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev --no-install-project \
 && mkdir /data && chown 10001:10001 /data
COPY app.py answers_adapter.py support.py quoting.py ./
COPY scope_answers ./scope_answers
COPY knowledge ./knowledge
COPY evaluation ./evaluation
COPY --from=frontend /build/dist ./dist
USER 10001:10001
EXPOSE 8004
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8004/health',timeout=2)"
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8004", "--no-proxy-headers"]
