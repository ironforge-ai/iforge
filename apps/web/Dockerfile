# syntax=docker/dockerfile:1.7

FROM oven/bun:1.4.0 AS deps

WORKDIR /app

COPY package.json bun.lock turbo.json tsconfig.base.json biome.json ./
COPY patches/libsignal@6.0.0.patch patches/libsignal@6.0.0.patch
COPY apps/web/package.json apps/web/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/whatsapp-baileys-sidecar/package.json packages/whatsapp-baileys-sidecar/package.json

RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS builder

ARG VITE_IFORGE_API_URL=http://localhost:8000
ARG VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_IFORGE_HOSTED=
ARG VITE_IFORGE_TERMINAL_WITHHELD=
ARG VITE_IFORGE_HOSTED_RUNTIMES=
ARG VITE_IFORGE_DEPLOY_API_URL=http://localhost:50021
ARG VITE_STRIPE_PUBLISHABLE_KEY
ARG VITE_IFORGE_RUNTIME_HOST_SUFFIXES
ARG VITE_POSTHOG_TOKEN
ARG VITE_SENTRY_DSN

ENV VITE_IFORGE_API_URL="${VITE_IFORGE_API_URL}" \
    VITE_CLERK_PUBLISHABLE_KEY="${VITE_CLERK_PUBLISHABLE_KEY}" \
    VITE_IFORGE_HOSTED="${VITE_IFORGE_HOSTED}" \
    VITE_IFORGE_TERMINAL_WITHHELD="${VITE_IFORGE_TERMINAL_WITHHELD}" \
    VITE_IFORGE_HOSTED_RUNTIMES="${VITE_IFORGE_HOSTED_RUNTIMES}" \
    VITE_IFORGE_DEPLOY_API_URL="${VITE_IFORGE_DEPLOY_API_URL}" \
    VITE_STRIPE_PUBLISHABLE_KEY="${VITE_STRIPE_PUBLISHABLE_KEY}" \
    VITE_IFORGE_RUNTIME_HOST_SUFFIXES="${VITE_IFORGE_RUNTIME_HOST_SUFFIXES}" \
    VITE_POSTHOG_TOKEN="${VITE_POSTHOG_TOKEN}" \
    VITE_SENTRY_DSN="${VITE_SENTRY_DSN}" \
    NITRO_PRESET=bun \
    NODE_ENV=production

COPY . .

RUN bun run --cwd apps/web build

FROM oven/bun:1.4.0 AS runtime

ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000

WORKDIR /app

COPY --from=builder --chown=bun:bun /app /app

WORKDIR /app/apps/web

USER bun

EXPOSE 3000

CMD ["bun", ".output/server/index.mjs"]
