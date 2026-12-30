# squadchat image: API, WebSocket, workers and the web app in one Bun process.
# Self-hosting runs it with docker-compose.yml; squadchat Cloud runs the same image.
# Cross-built natively on $BUILDPLATFORM so linux/arm64 and linux/amd64 both build cleanly without QEMU stalls.

# The fonts live files use (ADR 0220): downloaded from the commits scripts/fonts/fonts.lock.json pins, each file
# checked against its SHA-256, then instanced and converted. Cached until the lock or the script changes.
FROM --platform=$BUILDPLATFORM python:3.13-slim AS fonts-build
RUN pip install --no-cache-dir --root-user-action=ignore "fonttools[woff]==4.60.1"
COPY scripts/fonts /fonts-src
RUN python -I /fonts-src/build.py /fonts-src/fonts.lock.json /fonts

# The built files alone. CI keeps this stage as an image of its own and gives it here (`fonts` in ci.yml), so its
# builds download no font until the lock, the script or these two stages change.
FROM scratch AS fonts
COPY --from=fonts-build /fonts /fonts

# What an earlier build compiled of the web app. Empty, so an image is compiled whole; CI's boot check gives its own
# folder here (`compiled` in ci.yml), with REACT_COMPILER_CACHE.
FROM scratch AS compiled

# Everything that doesn't change with each commit, for CI to keep between builds.
FROM oven/bun:1.4.4 AS base
WORKDIR /app
# The wiki sync worker uses Git's smart HTTP transport for connected repositories.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
# A named volume mounted on an empty image directory takes its owner: FILES_DIR and speech-local in docker-compose.yml.
RUN install -d -o bun -g bun /data/files /data/speech
COPY --from=fonts /fonts /app/fonts

FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS build-assets
ARG REACT_COMPILER_CACHE
WORKDIR /app
COPY . .
COPY --from=fonts /fonts /app/fonts
RUN --mount=type=bind,from=compiled,target=/compiled,rw \
    bun install --frozen-lockfile \
 && bun run --filter '@agenteschat/web' build \
 && bun build apps/server/runner/main.ts --target=node --banner '#!/usr/bin/env node' --outfile apps/web/dist/runner/agentes-runner.mjs

# The build tools (Vite, drizzle-kit and the native binaries they bring) stay out of the image: once the web app and
# the runner are built, the packages are installed again without devDependencies, and the download cache goes.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS deps
ARG TARGETARCH
ARG BUILDARCH
WORKDIR /app
COPY --from=build-assets /app /app
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
 && if [ "$TARGETARCH" != "$BUILDARCH" ]; then \
      CPU="$( [ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64 )"; \
      bun install --frozen-lockfile --production --ignore-scripts --os=linux --cpu="$CPU"; \
    else \
      bun install --frozen-lockfile --production; \
    fi \
 && bun pm cache rm
# Only the plain WebAssembly build of onnxruntime runs here (apps/voice): its builds for browsers' GPUs are 100 MB.
RUN find node_modules/.bun/onnxruntime-web@*/node_modules/onnxruntime-web/dist -type f \
      ! -name 'ort.wasm*' ! -name 'ort-wasm-simd-threaded.mjs' ! -name 'ort-wasm-simd-threaded.wasm' -delete
# `base` already carries /app/fonts in its cached layer.
RUN rm -rf /app/fonts

FROM base
COPY --from=deps --chown=bun:bun /app /app
# Tells one person's voice from another's in a call (apps/voice/src/voiceprint.ts, ADR 9010).
ADD --chown=bun:bun --chmod=644 \
  --checksum=sha256:53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx \
  /app/apps/voice/models/campplus_sv_zh_en_16k.onnx
# The root filesystem can be read-only: the server writes only to /tmp and FILES_DIR, and the
# base image already turns off Bun's transpiler cache (BUN_RUNTIME_TRANSPILER_CACHE_PATH=0).
ENV NODE_ENV=production \
    WEB_DIR=/app/apps/web/dist \
    FONTS_DIR=/app/fonts \
    PORT=3000
USER bun
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# ENTRYPOINT, not CMD, so `docker compose run --rm agentes migrate` reaches main.ts as argv. An
# absolute path: `docker run -w /work … setup` runs it from the directory being set up.
ENTRYPOINT ["bun", "/app/apps/server/src/main.ts"]
