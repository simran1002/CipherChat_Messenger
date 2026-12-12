# ── Build stage ───────────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Baked at build time — Vite inlines this into the bundle
ARG VITE_API_URL=http://localhost:8080
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build

# ── Runtime: static files behind an unprivileged nginx ───────────────────────
# nginxinc/nginx-unprivileged runs as uid/gid 101 (`nginx`), listens on 8080 and keeps its pid and
# temp files under /tmp, so the container works with runAsNonRoot + readOnlyRootFilesystem
# (infrastructure/kubernetes/frontend.yaml gives it emptyDirs for /tmp and /var/cache/nginx).
# nginx.conf must `listen 8080` — a non-root process cannot bind 80.
FROM nginxinc/nginx-unprivileged:1.31-alpine AS runtime
# apk upgrade pulls OS security fixes published after the base image was built.
# APK_REFRESH is passed by CI (the run id) so this layer is rebuilt on every run; otherwise the
# build cache reuses the layer and OS fixes published after the base image never land.
ARG APK_REFRESH=0
USER root
RUN apk upgrade --no-cache
USER 101
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q --spider http://127.0.0.1:8080/healthz || exit 1
