# syntax=docker/dockerfile:1.7
# Reproducible OCI image for pi-review (interactive Pi + headless pi-review CLI)
ARG NODE_IMAGE=node:22-slim
ARG PI_CODING_AGENT_VERSION=1.10.0

FROM ${NODE_IMAGE} AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
COPY profiles ./profiles
COPY scripts ./scripts

RUN npm run build && chmod +x /app/dist/src/cli/index.js

FROM ${NODE_IMAGE} AS runtime

ARG PI_CODING_AGENT_VERSION=1.10.0

LABEL org.opencontainers.image.title="pi-review" \
      org.opencontainers.image.description="Local multi-agent code review package for Pi (interactive + headless CLI)" \
      org.opencontainers.image.version="0.1.0"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Pin the exact Pi CLI version matching package.json
RUN npm install -g "@earendil-works/pi-coding-agent@${PI_CODING_AGENT_VERSION}" \
    && npm cache clean --force

WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/profiles ./profiles

# Wire headless CLI entrypoint and keep worker extension outside default Pi discovery paths
RUN ln -sf /app/dist/src/cli/index.js /usr/local/bin/pi-review \
    && chmod +x /app/dist/src/cli/index.js \
    && mkdir -p /etc/nono/profiles /workspace /output \
    && cp /app/profiles/nono-review-investigator.json /etc/nono/profiles/review-investigator.json \
    && cp /app/profiles/nono-review-validator.json /etc/nono/profiles/review-validator.json

# Create non-root user; /workspace is intended as a read-only bind mount and /output as a private writable dir
RUN groupadd --gid 10001 pi-review \
    && useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash pi-review \
    && chown -R pi-review:pi-review /output /home/pi-review \
    && chmod 0555 /workspace

ENV NODE_ENV=production \
    PI_REVIEW_PROVIDER=openai-codex \
    PI_REVIEW_WORKER_EXTENSION=/app/dist/src/worker/index.js \
    PI_REVIEW_COORDINATOR_EXTENSION=/app/dist/src/coordinator/index.js

USER pi-review
WORKDIR /workspace

# Default to headless CLI; for interactive Pi override entrypoint:
#   docker run -it --entrypoint pi <image> -e /app/dist/src/coordinator/index.js
ENTRYPOINT ["pi-review"]
CMD ["--help"]
