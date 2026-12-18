#!/bin/sh
# Proves that Kamal 2.12.0 itself renders kamal-proxy on loopback for config/deploy.yml, or for
# config/deploy.web.yml (the dashboard) when that path is the first argument. Any other path
# exits 2 with a usage line.
#
# Docker's published ports bypass the host firewall, so the addresses kamal-proxy publishes
# 80 and 443 on decide what is reachable from the internet. This script renders kamal-proxy's
# `docker run` with Kamal's own classes and passes only when it publishes exactly
# 127.0.0.1:80:80 and 127.0.0.1:443:443 and keeps the `none` log driver. Its last line on
# success is:
#
#   kamal-proxy bind: --publish 127.0.0.1:80:80 --publish 127.0.0.1:443:443
#
# On a drift it exits nonzero with one line naming what it found (`published: ...` or
# `log driver: ...`).
#
# For config/deploy.web.yml it first checks the dashboard service's own facts, and prints, just
# before the bind line:
#
#   kamal-web: service=iforge-web roles=web accessories=0 host=cloud.iforge.dev app_port=3000
#     health=/sign-in forward_headers=true buffer_responses=false app_log_driver=journald
#     secret_env=CLERK_SECRET_KEY,VITE_SENTRY_DSN secrets=.kamal/secrets.web hooks=.kamal/hooks.web
#
# (one line). A value that differs exits nonzero with one line `web: <key>=<found>`.
#
# The render is local: a copy of the config, a throwaway secrets file holding fake values,
# a documentation address as DEPLOY_HOST. No host is contacted and no real secret is read.
#
# Run it in CI's Kamal render image (backend-ci.yml, `Kamal 2.12 render contract`), or locally
# in Kamal's own image with the repository mounted read-only:
#
#   docker run --rm -v "$PWD:/repo:ro" -w /repo --entrypoint sh \
#     ghcr.io/basecamp/kamal@sha256:7b5be276aa17bbe122887f6a1ff12865f4848111989699b9786083be95d98415 \
#     scripts/test-kamal-proxy-bind-render.sh [config/deploy.web.yml]
#
# POSIX sh on purpose: Kamal's image has no bash.
set -eu

config_rel="${1:-config/deploy.yml}"
case "${config_rel}" in
config/deploy.yml)
	mode=backend
	secrets_file=.kamal/secrets
	secret_names="KAMAL_REGISTRY_USERNAME KAMAL_REGISTRY_PASSWORD CLOUDFLARE_ORIGIN_CERT CLOUDFLARE_ORIGIN_KEY CHANNEL_WHATSAPP_BAILEYS_SIDECAR_TOKEN TS_AUTHKEY POSTGRES_PASSWORD PGBACKREST_REPO1_PATH PGBACKREST_REPO1_S3_BUCKET PGBACKREST_REPO1_S3_ENDPOINT PGBACKREST_REPO1_S3_KEY PGBACKREST_REPO1_S3_KEY_SECRET PGBACKREST_REPO1_CIPHER_PASS ADMIN_API_KEY CLERK_JWT_ISSUER SENTRY_DSN CLERK_SECRET_KEY CLERK_WEBHOOK_SIGNING_SECRET COMPOSIO_API_KEY DATABASE_URL ENCRYPTION_KEY FILE_STORE_S3_ACCESS_KEY_ID FILE_STORE_S3_ENDPOINT_URL FILE_STORE_S3_SECRET_ACCESS_KEY LLM_API_KEY MEMORY_EMBEDDING_API_KEY MEMORY_EMBEDDING_BASE_URL VAULT_ENCRYPTION_KEY DEPLOY_API_KEY METRICS_BEARER_TOKEN POSTHOG_API_KEY PLATFORM_WORKLOAD_SIGNING_KEY_REFS PLATFORM_WORKLOAD_SIGNING_KEY_PEM"
	;;
config/deploy.web.yml)
	mode=web
	secrets_file=.kamal/secrets.web
	secret_names="KAMAL_REGISTRY_USERNAME KAMAL_REGISTRY_PASSWORD CLOUDFLARE_ORIGIN_CERT CLOUDFLARE_ORIGIN_KEY CLERK_SECRET_KEY VITE_SENTRY_DSN"
	;;
*)
	echo "usage: $0 [config/deploy.yml|config/deploy.web.yml]" >&2
	exit 2
	;;
esac

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
render_root="$(mktemp -d)"
expected_version="0123456789abcdef0123456789abcdef01234567"

cleanup() {
	rm -rf -- "${render_root}"
}
trap cleanup EXIT INT TERM

test "$(kamal version)" = "2.12.0"
mkdir -p "${render_root}/config" "${render_root}/.kamal"
cp "${repo_root}/${config_rel}" "${render_root}/${config_rel}"

# Every secret name the config loads, each with a fake value. The proxy's TLS pair is read when
# kamal-proxy's run command is rendered.
umask 077
for key in ${secret_names}; do
	printf '%s=fake-render-value\n' "${key}" >> "${render_root}/${secrets_file}"
done
chmod 600 "${render_root}/${secrets_file}"

cd "${render_root}"
DEPLOY_HOST=192.0.2.10 \
	DEPLOY_IMAGE_VERSION="${expected_version}" \
	IFORGE_WEB_DEPLOY_HOST=192.0.2.20 \
	IFORGE_WEB_DEPLOY_SSH_USER=iforge-render \
	ruby - "${render_root}/${config_rel}" "${expected_version}" "${mode}" <<'RUBY'
require "kamal"
require "pathname"
require "shellwords"

config_path, expected_version, mode = ARGV
config = Kamal::Configuration.create_from(
  config_file: Pathname.new(config_path),
  version: expected_version
)

def values_after(command, flag)
  command.each_cons(2).select { |pair| pair[0] == flag }.map { |pair| pair[1] }
end

# The dashboard's own facts, read from Kamal's classes. Raises on the first mismatch.
def check_web(config)
  expect = lambda do |key, found, wanted|
    unless found == wanted
      $stderr.puts "web: #{key}=#{Array(found).join(',')}"
      exit 1
    end
    found
  end

  role = config.role(:web)
  options = role.proxy.deploy_options
  app_run = Kamal::Commands::App.new(config, role: role, host: role.hosts.first).run
  app_command = Shellwords.split(app_run.flatten.map(&:to_s).join(" "))
  secret_keys = role.env(role.hosts.first).secrets_io.string.lines.map { |line| line.split("=", 2).first }

  expect.call("service", config.service, "iforge-web")
  expect.call("roles", config.roles.map(&:name), [ "web" ])
  expect.call("accessories", config.accessories.size, 0)
  expect.call("host", options[:host], [ "cloud.iforge.dev" ])
  expect.call("app_port", role.proxy.app_port, 3000)
  expect.call("health", options[:"health-check-path"], "/sign-in")
  expect.call("forward_headers", options[:"forward-headers"], true)
  expect.call("buffer_responses", options[:"buffer-responses"], false)
  expect.call("app_log_driver", values_after(app_command, "--log-driver"), [ "journald" ])
  expect.call("secret_env", secret_keys, [ "CLERK_SECRET_KEY", "VITE_SENTRY_DSN" ])
  expect.call("secrets", config.secrets_path.to_s, ".kamal/secrets.web")
  expect.call("hooks", config.hooks_path.to_s, ".kamal/hooks.web")

  puts "kamal-web: service=#{config.service} roles=#{config.roles.map(&:name).join(',')} " \
       "accessories=#{config.accessories.size} host=#{options[:host].join(',')} " \
       "app_port=#{role.proxy.app_port} health=#{options[:"health-check-path"]} " \
       "forward_headers=#{options[:"forward-headers"]} buffer_responses=#{options[:"buffer-responses"]} " \
       "app_log_driver=#{values_after(app_command, "--log-driver").join(',')} " \
       "secret_env=#{secret_keys.join(',')} secrets=#{config.secrets_path} hooks=#{config.hooks_path}"
end

check_web(config) if mode == "web"

run = Kamal::Commands::Proxy.new(config, host: config.proxy_hosts.first).run
# Kamal joins some option groups into one element (`"--publish 80:80 --publish 443:443"`), so read
# the command as the shell will: one word per argument, quotes removed.
command = Shellwords.split(run.flatten.map(&:to_s).join(" "))

published = values_after(command, "--publish")
expected_published = [ "127.0.0.1:80:80", "127.0.0.1:443:443" ]
unless published == expected_published
  $stderr.puts "published: #{published.join(' ')}"
  exit 1
end

log_drivers = values_after(command, "--log-driver")
unless log_drivers == [ "none" ]
  $stderr.puts "log driver: #{log_drivers.join(' ')}"
  exit 1
end

puts "kamal-proxy bind: #{published.map { |value| "--publish #{value}" }.join(' ')}"
RUBY
