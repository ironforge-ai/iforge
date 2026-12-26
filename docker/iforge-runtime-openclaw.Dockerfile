# Tenant runtime image: the upstream OpenClaw image at the pinned digest plus the merged iforge CLI
# and the iforge add-on, a native OpenClaw plugin at /opt/iforge-openclaw-plugin that gives each turn
# the owner's saved notes and saves an asked-for "remember". The plugin does nothing until the runtime's config loads that path.
#
# The final stage starts FROM the OpenClaw base and only COPYs files and sets LABELs, so the base's
# USER, WORKDIR, ENTRYPOINT, CMD and HEALTHCHECK (which iforge-hosted's compute driver relies on:
# `node openclaw.mjs ...`, state in /home/node/.openclaw) are inherited untouched. Do not add a RUN,
# USER, WORKDIR, ENTRYPOINT, CMD or HEALTHCHECK instruction after the final FROM.
#
# The pin lives in config/runtime-image.json and must equal iforge-hosted's
# deploy/runtime/openclaw-image.json. scripts/check_runtime_image.sh proves what a build contains.
#
#   docker build -f docker/iforge-runtime-openclaw.Dockerfile \
#     --build-arg OPENCLAW_BASE=<base_image> --build-arg OPENCLAW_VERSION=<version> \
#     --build-arg IFORGE_SOURCE_COMMIT=<sha> --build-arg IFORGE_CLI_VERSION=<packages/cli version> .

ARG OPENCLAW_BASE
ARG OPENCLAW_VERSION
ARG IFORGE_SOURCE_COMMIT
ARG IFORGE_CLI_VERSION

FROM oven/bun:1.4.2 AS cli-build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts \
	&& bun run --cwd packages/cli build:native \
	&& mkdir -p /out/usr/local/bin \
	&& ln -s /opt/iforge-cli/iforge /out/usr/local/bin/iforge

FROM ${OPENCLAW_BASE}

ARG OPENCLAW_BASE
ARG OPENCLAW_VERSION
ARG IFORGE_SOURCE_COMMIT
ARG IFORGE_CLI_VERSION

COPY --from=cli-build /src/packages/cli/dist-native/linux-x64/ /opt/iforge-cli/
COPY --from=cli-build /out/usr/local/bin/ /usr/local/bin/
# Root's and not group-writable, whatever the umask of the checkout the image is built from.
COPY --chown=root:root --chmod=u=rwX,go=rX docker/runtime-plugins/openclaw/ /opt/iforge-openclaw-plugin/

LABEL org.opencontainers.image.revision="${IFORGE_SOURCE_COMMIT}" \
	org.opencontainers.image.base.digest="${OPENCLAW_BASE##*@}" \
	dev.iforge.cli.version="${IFORGE_CLI_VERSION}" \
	dev.iforge.openclaw.version="${OPENCLAW_VERSION}"
