# Hermes runtime image (D-07a, 06.5.11.1 D-10): the upstream Hermes image at the pinned digest plus the
# merged iforge CLI and the iforge memory provider. It is a tenant's runtime image (the gateway and
# its dashboard) and the image of the sync sidecar.
#
# The sync sidecar runs the daemon as the container command with the iforge binary as the
# entrypoint; the Hermes app at /opt/hermes and its .venv are what profile discovery needs.
#
# The provider is root's and readable by all, among the image's bundled memory plugins: the agent's
# user cannot rewrite it, and it is not in the agent's state volume. Hermes loads it only where the
# config says `memory.provider: iforge`.
#
# The final stage starts FROM the Hermes base and only COPYs files and sets LABELs, so the base's
# USER, WORKDIR, ENTRYPOINT, CMD and HEALTHCHECK are inherited untouched. Do not add a RUN, USER,
# WORKDIR, ENTRYPOINT, CMD, HEALTHCHECK or ENV instruction after the final FROM.
#
# The pin lives in config/runtime-image-hermes.json and must equal iforge-hosted's
# deploy/runtime/hermes-image.json (upstream_image and version). scripts/check_runtime_image.sh
# --runtime hermes proves what a build contains.
#
#   docker build -f docker/iforge-runtime-hermes.Dockerfile \
#     --build-arg HERMES_BASE=<base_image> --build-arg HERMES_VERSION=<version> \
#     --build-arg IFORGE_SOURCE_COMMIT=<sha> --build-arg IFORGE_CLI_VERSION=<packages/cli version> .

ARG HERMES_BASE
ARG HERMES_VERSION
ARG IFORGE_SOURCE_COMMIT
ARG IFORGE_CLI_VERSION

FROM oven/bun:1.4.2 AS cli-build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts \
	&& bun run --cwd packages/cli build:native \
	&& mkdir -p /out/usr/local/bin \
	&& ln -s /opt/iforge-cli/iforge /out/usr/local/bin/iforge

FROM ${HERMES_BASE}

ARG HERMES_BASE
ARG HERMES_VERSION
ARG IFORGE_SOURCE_COMMIT
ARG IFORGE_CLI_VERSION

COPY --from=cli-build /src/packages/cli/dist-native/linux-x64/ /opt/iforge-cli/
COPY --from=cli-build /out/usr/local/bin/ /usr/local/bin/
COPY --chown=root:root --chmod=u=rwX,go=rX docker/runtime-plugins/hermes/iforge/ /opt/hermes/plugins/memory/iforge/

LABEL org.opencontainers.image.revision="${IFORGE_SOURCE_COMMIT}" \
	org.opencontainers.image.base.digest="${HERMES_BASE##*@}" \
	dev.iforge.cli.version="${IFORGE_CLI_VERSION}" \
	dev.iforge.hermes.version="${HERMES_VERSION}"
