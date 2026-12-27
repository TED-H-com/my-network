FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# The package already includes both Linux CPU builds. Only CUDA needs a separate download.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig*.json vite.config.ts ./
COPY src ./src
COPY scripts/prune-onnxruntime.ts ./scripts/
COPY tools/packaging/prune-onnxruntime.ts ./tools/packaging/
# BuildKit sets TARGETARCH; the legacy builder does not, so fall back to the build machine's.
ARG TARGETARCH
RUN npm run build \
    && ONNXRUNTIME_NODE_INSTALL=skip npm prune --omit=dev \
    && node scripts/prune-onnxruntime.ts "${TARGETARCH:-$(dpkg --print-architecture)}"

FROM node:24-bookworm-slim AS models
WORKDIR /app
COPY package.json ./
COPY src/shared/errors.ts ./src/shared/
COPY src/server/face/models.ts ./src/server/face/
COPY tools/packaging/fetch-models.ts ./tools/packaging/
COPY scripts/fetch-models.ts ./scripts/
RUN node scripts/fetch-models.ts /opt/my-network/models
COPY third_party/opencv_zoo/LICENSE-YuNet.txt third_party/opencv_zoo/LICENSE-SFace.txt third_party/opencv_zoo/NOTICE.md /opt/my-network/models/

FROM node:24-bookworm-slim AS runtime
ARG VERSION=local
LABEL org.opencontainers.image.source="https://github.com/TED-H-com/my-network" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"
WORKDIR /app
# Digital cards are set in Noto Sans CJK; the serif faces (about 53 MB) are never used.
# fontconfig gives the card renderer its configuration and a font cache built here, not at first use.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk fontconfig tini ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /usr/share/fonts/opentype/noto/NotoSerifCJK-*.ttc \
    && fc-cache -f \
    && install -d -m 0700 -o node -g node /data
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=models /opt/my-network/models /opt/my-network/models
COPY package.json LICENSE ./
COPY third_party ./third_party
RUN chmod 0755 dist/cli/main.js && ln -s /app/dist/cli/main.js /usr/local/bin/mynetwork
ENV NODE_ENV=production \
    MYNETWORK_CONTAINER=1 \
    MYNETWORK_DATA_DIR=/data \
    MYNETWORK_HOST=0.0.0.0 \
    MYNETWORK_PORT=8787 \
    MYNETWORK_WEB_DIR=/app/dist/web \
    MYNETWORK_MODEL_DIR=/opt/my-network/models \
    MYNETWORK_FACE_MODELS=manual
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "mynetwork"]
CMD ["serve"]
