# syntax=docker/dockerfile:1.7
# Builds one of the Angular apps: --build-arg APP=customer-web | staff-web | platform-admin
ARG APP=customer-web

FROM node:24-alpine AS build
ARG APP
WORKDIR /src
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npx nx build ${APP} --configuration=production --skip-nx-cache

# Unprivileged nginx (runs as uid 101, listens on 8080, conf.d writable for the templates).
FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime
ARG APP
# API_ORIGIN (e.g. https://api.example.com) is injected at container start:
#  - into the CSP (nginx template) and
#  - into <meta name="dc-api"> (entrypoint script), so one image serves any environment.
# FRAME_ANCESTORS / X_FRAME_OPTIONS: customer-web sets 'self' / SAMEORIGIN (its /preview frames /demo).
ENV API_ORIGIN=http://localhost:3000 \
    EXTRA_CONNECT_SRC="" \
    FRAME_ANCESTORS="'none'" \
    X_FRAME_OPTIONS=DENY
COPY deploy/nginx/spa.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --chmod=755 deploy/nginx/15-api-origin.envsh /docker-entrypoint.d/15-api-origin.envsh
# The entrypoint rewrites index.html (sed -i), so the web root belongs to the nginx user.
COPY --from=build --chown=101:101 /src/dist/apps/${APP}/browser /usr/share/nginx/html
USER root
RUN chown 101:101 /usr/share/nginx/html
USER 101
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
