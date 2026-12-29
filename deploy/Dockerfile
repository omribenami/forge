# Forge server image.
#
#   docker build -f deploy/Dockerfile -t forge:latest .        (from the repository root)
#
# Stage "web" builds the HUD (web/ -> src/forge/static) when web/package.json exists; without it
# the image still builds and serves the API only (or pass --build-arg BUILD_HUD=0). Stage "forma"
# fetches the pinned Forma CAD binary (FORMA_VERSION / FORMA_SHA256). The runtime is Python 3.12 on
# Debian trixie with the PrusaSlicer CLI, OpenSCAD, Forma, ffmpeg and DejaVu fonts, running as an
# unprivileged user in the dialout and video groups (USB serial printer, USB webcams).
#
# Headless tools: Debian's prusa-slicer and openscad are GUI builds, but their command-line modes
# (`prusa-slicer --export-gcode ...`, `openscad -o out.stl in.scad`) never open a display, so no
# Xvfb is needed. README.md, "Verify an image", lists the checks.

ARG PYTHON_IMAGE=python:3.12-slim-trixie
ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------------------- HUD
FROM ${NODE_IMAGE} AS web
WORKDIR /build
# auto: build the HUD when web/package.json exists; 0: never (an API-only image).
ARG BUILD_HUD=auto
# The whole context is bind-mounted (deploy/Dockerfile.dockerignore keeps node_modules, data and
# virtualenvs out) so a missing web/ is not an error.
RUN --mount=type=bind,target=/ctx \
    --mount=type=cache,target=/root/.npm \
    set -eu; \
    mkdir -p /build/src/forge/static; \
    if [ "$BUILD_HUD" != 0 ] && [ -f /ctx/web/package.json ]; then \
        cp -a /ctx/web /build/web; \
        cd /build/web; \
        if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi; \
        npm run build; \
        if [ -z "$(ls -A /build/src/forge/static)" ] && [ -d dist ]; then cp -a dist/. /build/src/forge/static/; fi; \
        test -f /build/src/forge/static/index.html || { echo "HUD build produced no index.html" >&2; exit 1; }; \
    else \
        echo "building without the HUD (BUILD_HUD=$BUILD_HUD, web/package.json present: $(test -f /ctx/web/package.json && echo yes || echo no))"; \
    fi

# -------------------------------------------------------------------------- Forma
# Forma (github.com/wrong-nebula/forma, GPLv3): the headless CAD engine behind engine "forma"
# designs. One static binary from the upstream release, pinned by version and sha256.
FROM ${PYTHON_IMAGE} AS forma
ARG FORMA_VERSION=0.4.6
ARG FORMA_SHA256=28716daf052b2cbb61773b75af420fb7f5ccf04e3617fb230baa583d2966fcd4
RUN python -c "import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], '/tmp/forma.tar.gz')" \
        "https://github.com/wrong-nebula/forma/releases/download/v${FORMA_VERSION}/forma-linux-x86_64-musl.tar.gz" \
 && echo "${FORMA_SHA256}  /tmp/forma.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/forma.tar.gz -C /usr/local/bin forma \
 && chmod 0755 /usr/local/bin/forma \
 && /usr/local/bin/forma --version

# ------------------------------------------------------------------------ runtime
FROM ${PYTHON_IMAGE} AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
        prusa-slicer openscad ffmpeg fonts-dejavu fontconfig ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=forma /usr/local/bin/forma /usr/local/bin/forma
# Runs the physics of the Quest workshop (src/forge/api/physics.py).
COPY --from=web /usr/local/bin/node /usr/local/bin/node

WORKDIR /app

# Dependencies first (cached until pyproject.toml changes).
COPY pyproject.toml ./
RUN python -c "import tomllib; print('\n'.join(tomllib.load(open('pyproject.toml','rb'))['project']['dependencies']))" \
        > /tmp/requirements.txt \
 && pip install -r /tmp/requirements.txt \
 && rm /tmp/requirements.txt

COPY src/ src/
COPY profiles/ profiles/
COPY --from=web /build/src/forge/static/ src/forge/static/
# Editable: the HUD files stay in src/forge/static (they are git-ignored, so a wheel would drop them).
RUN pip install --no-deps -e . && forge_path="$(python -c 'import forge, os; print(os.path.dirname(forge.__file__))')" \
 && test "$forge_path" = /app/src/forge

ARG FORGE_UID=1000
ARG FORGE_GID=1000
RUN groupadd --gid "${FORGE_GID}" forge \
 && useradd --uid "${FORGE_UID}" --gid forge --groups dialout,video --create-home --home-dir /home/forge \
        --shell /usr/sbin/nologin forge \
 && mkdir -p /data /config \
 && chown forge:forge /data /config

ENV FORGE_CONFIG=/config/forge.yaml \
    FORGE_PORT=8484 \
    HOME=/home/forge

USER forge
EXPOSE 8484
VOLUME ["/data", "/config"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/api/health' % os.environ.get('FORGE_PORT', '8484'), timeout=4).read()" || exit 1

ENTRYPOINT ["forge", "--config", "/config/forge.yaml"]
