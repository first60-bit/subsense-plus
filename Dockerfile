FROM node:24-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ liblzma-dev bzip2 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends libjemalloc2 liblzma5 bzip2 ca-certificates ffmpeg && \
    ln -s "$(ls /usr/lib/*-linux-gnu/libjemalloc.so.2)" /usr/local/lib/libjemalloc.so.2 && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app /app
RUN mkdir -p /app/data && chmod +x /app/entrypoint.sh
ENV NODE_ENV=production
ENV PORT=3100
ENV HOST=0.0.0.0
ENV ENABLE_SUBTITLE_SYNC=true
ENV DEFAULT_FPS_CORRECTION=auto
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 CMD node -e "const port = process.env.PORT || 3100; require('http').get('http://localhost:' + port + '/health', (res) => process.exit(res.statusCode === 200 ? 0 : 1))"
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["npm", "start"]
