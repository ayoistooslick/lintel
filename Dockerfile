# Lintel backend image.
#
# The app is a Bun HTTP server, but hosting a tournament needs more than Bun:
# Tabbycat's prepare step runs git, npm and Python, and backups use the
# PostgreSQL client tools. The image installs those once so a Render deploy has
# them at runtime.
FROM oven/bun:1.4.5-debian

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    LINTEL_DATA_DIR=/var/lib/lintel \
    LINTEL_TABBYCAT_BUNDLE_DIR=/opt/lintel-tabbycat \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    UV_MANAGED_PYTHON=1 \
    PORT=3000

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      tar \
      python3 \
      python3-venv \
      python3-dev \
      build-essential \
      postgresql-client \
      nodejs \
      npm \
 && rm -rf /var/lib/apt/lists/*

# uv manages the Python 3.11 environment each Tabbycat version runs in.
# Keep managed interpreters outside /root: the image is built as root but the
# service runs as the unprivileged lintel user. A venv created from an
# interpreter under /root contains a symlink that lintel cannot execute.
RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
 && mv /root/.local/bin/uv /usr/local/bin/uv \
 && mv /root/.local/bin/uvx /usr/local/bin/uvx \
 && install -d -m 0755 /opt/uv-python /opt/lintel-tabbycat \
 && uv --version

WORKDIR /app

# Dependencies first, so a source change does not reinstall them.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

# Create the runtime identity before building Tabbycat so the finished image
# can verify the exact files as the same unprivileged user that serves requests.
RUN groupadd --system lintel \
 && useradd --system --gid lintel --home-dir /var/lib/lintel --shell /usr/sbin/nologin lintel \
 && mkdir -p /var/lib/lintel \
 && chown -R lintel:lintel /var/lib/lintel

# Tabbycat's Vue front end and Python environment are compiled here, once.
# The managed Python installation is deliberately pinned to /opt/uv-python
# above; the venv's interpreter symlink must never point into /root/.local.
RUN umask 022 && bun scripts/prebuild-tabbycat.ts && chmod 0755 /opt/uv-python /opt/lintel-tabbycat

ENV HOME=/var/lib/lintel
USER lintel

# Exercise the bundled tools as the real service account. The image build must
# fail here rather than shipping a venv whose interpreter lives under /root.
RUN set -eu; \
    python_bin=/opt/lintel-tabbycat/v2.12.1/venv/bin/python; \
    gunicorn_bin=/opt/lintel-tabbycat/v2.12.1/venv/bin/gunicorn; \
    test -r /opt/lintel-tabbycat/v2.12.1/code/tabbycat/manage.py; \
    test -r /opt/lintel-tabbycat/v2.12.1/code/tabbycat/static/vue/js/app.js; \
    test -r "$python_bin" && test -x "$python_bin"; \
    test -r "$gunicorn_bin" && test -x "$gunicorn_bin"; \
    python_target="$(readlink -f "$python_bin")"; \
    case "$python_target" in /root/*) echo "Tabbycat Python resolves inside /root: $python_target" >&2; exit 1 ;; esac; \
    case "$python_target" in /opt/uv-python/*) ;; *) echo "Tabbycat Python must resolve inside /opt/uv-python, got: $python_target" >&2; exit 1 ;; esac; \
    "$python_bin" -c 'import django; print("Django", django.get_version())'; \
    "$gunicorn_bin" --version

EXPOSE 3000

# Liveness only: this answers as long as the process serves HTTP. Readiness
# (metadata database + object storage) is /api/health/ready.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["bun", "src/server/index.ts"]
