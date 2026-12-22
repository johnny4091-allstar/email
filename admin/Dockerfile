# The update server in a container. No packages are installed, Node is all it needs.
FROM node:24-alpine
ENV NODE_ENV=production AEROGRAM_ADMIN_DATA=/data AEROGRAM_ADMIN_USER=1000:1000 HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY package.json server.mjs ./
COPY src ./src
COPY public ./public
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/health" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
