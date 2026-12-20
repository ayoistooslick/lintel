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
RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
 && mv /root/.local/bin/uv /usr/local/bin/uv \
 && mv /root/.local/bin/uvx /usr/local/bin/uvx \
 && uv --version

WORKDIR /app

# Dependencies first, so a source change does not reinstall them.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

# Tabbycat's Vue front end is compiled here, once. Building it at runtime needs
# more memory than the free plan gives a service (Node aborts with "JavaScript
# heap out of memory", then "build-vue exited with code 134"). Every tournament
# copies these prepared files and never runs npm.
RUN bun scripts/prebuild-tabbycat.ts

RUN groupadd --system lintel \
 && useradd --system --gid lintel --home-dir /var/lib/lintel --shell /usr/sbin/nologin lintel \
 && mkdir -p /var/lib/lintel \
 && chown -R lintel:lintel /var/lib/lintel

ENV HOME=/var/lib/lintel
USER lintel

EXPOSE 3000

# Liveness only: this answers as long as the process serves HTTP. Readiness
# (metadata database + object storage) is /api/health/ready.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["bun", "src/server/index.ts"]
