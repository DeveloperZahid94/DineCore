# syntax=docker/dockerfile:1.7
# Builds one of the Angular apps: --build-arg APP=customer-web | staff-web | platform-admin
ARG APP=customer-web

FROM node:24-alpine AS build
ARG APP
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npx nx build ${APP} --configuration=production --skip-nx-cache

FROM nginx:1.29-alpine AS runtime
ARG APP
# API_ORIGIN (e.g. https://api.example.com) is injected at container start:
#  - into the CSP (nginx template) and
#  - into <meta name="dc-api"> (entrypoint script), so one image serves any environment.
ENV API_ORIGIN=http://localhost:3000 \
    EXTRA_CONNECT_SRC=""
COPY deploy/nginx/spa.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/nginx/15-api-origin.envsh /docker-entrypoint.d/15-api-origin.envsh
COPY --from=build /src/dist/apps/${APP}/browser /usr/share/nginx/html
RUN chmod +x /docker-entrypoint.d/15-api-origin.envsh
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
