FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS base
# 先保留既有資料卷的 UID/GID，避免系統套件升級時占用。
RUN addgroup -S -g 101 app && adduser -S -u 100 -G app app \
    && apk --no-cache upgrade busybox busybox-binsh ssl_client libcrypto3 libssl3 \
    && apk add --no-cache nodejs
WORKDIR /app

FROM base AS build
RUN apk add --no-cache npm
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit
COPY . .
RUN npm test && npm run build

FROM base
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/src/core ./src/core
COPY --from=build /app/src/utils ./src/utils
COPY --from=build /app/src/data ./src/data
COPY package.json vite.config.js ./
RUN mkdir -p records /home/app/.shicaobugua \
    && chown app:app records /home/app/.shicaobugua && chmod 700 /home/app/.shicaobugua
USER app
EXPOSE 5173
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:5173/', {method:'HEAD'}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "0.0.0.0", "--port", "5173", "--strictPort", "--configLoader", "runner"]

ARG SHICAO_GIT_REVISION
LABEL org.opencontainers.image.revision="${SHICAO_GIT_REVISION:?use node scripts/docker-compose.mjs for a Git-labelled build}"
