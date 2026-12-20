import { describe, expect, it } from "bun:test";
import {
	applyEgressTransparentRuntimeEnv,
	buildEgressEngineEnv,
	MANAGED_EGRESS_PLACEHOLDER_VALUE,
} from "../src/runtime/egress-env";

describe("runtime egress env projection", () => {
	it("applies hosted transparent CA env without proxy variables", () => {
		const env: NodeJS.ProcessEnv = {
			HTTPS_PROXY: "http://stale.invalid:8080",
			OPENCLAW_PROXY_URL: "http://stale.invalid:8080",
			CLAWDI_EGRESS_PROFILE_BUNDLE: "/tmp/profiles.json",
			CLAWDI_EGRESS_SECRET_FILE: "/tmp/secrets.json",
			CLAWDI_EGRESS_SYSTEM_CA_CERT: "/tmp/system-ca.crt",
			CLAWDI_EGRESS_FUTURE_CONTROL: "future",
		};

		applyEgressTransparentRuntimeEnv(env);

		expect(env.HTTPS_PROXY).toBeUndefined();
		expect(env.HTTP_PROXY).toBeUndefined();
		expect(env.OPENCLAW_PROXY_URL).toBeUndefined();
		expect(env.CLAWDI_EGRESS_PROFILE_BUNDLE).toBeUndefined();
		expect(env.CLAWDI_EGRESS_SECRET_FILE).toBeUndefined();
		expect(env.CLAWDI_EGRESS_SYSTEM_CA_CERT).toBeUndefined();
		expect(env.CLAWDI_EGRESS_FUTURE_CONTROL).toBeUndefined();
		expect(env.NODE_USE_ENV_PROXY).toBeUndefined();
		expect(env.SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
		expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/certs/ca-certificates.crt");
		expect(env.REQUESTS_CA_BUNDLE).toBe("/etc/ssl/certs/ca-certificates.crt");
		expect(env.CLAWDI_PROVIDER_PLACEHOLDER_TOKEN).toBe("iforge-egress-placeholder");
	});

	it("recognises the iforge placeholder only (D-19 (b), no alias)", () => {
		const env: NodeJS.ProcessEnv = {};

		applyEgressTransparentRuntimeEnv(env);

		expect(MANAGED_EGRESS_PLACEHOLDER_VALUE).toBe("iforge-egress-placeholder");
		expect(env.CLAWDI_PROVIDER_PLACEHOLDER_TOKEN).toBe(MANAGED_EGRESS_PLACEHOLDER_VALUE);
		expect(env.CLAWDI_PROVIDER_PLACEHOLDER_TOKEN).not.toContain("clawdi");
	});

	it("builds a minimal egress engine env", () => {
		const env = buildEgressEngineEnv(
			{
				PATH: "/usr/bin",
				LANG: "C.UTF-8",
				NODE_OPTIONS: "--inspect",
				CLAWDI_AUTH_TOKEN: "runtime-auth",
				CLAWDI_EGRESS_ENV_FILE: "/run/iforge/egress.env",
				CLAWDI_EGRESS_PROFILE_BUNDLE: "/run/iforge/egress-profiles.json",
				CLAWDI_EGRESS_SECRET_FILE: "/run/iforge/egress-secrets.json",
				HTTPS_PROXY: "http://proxy.invalid:8080",
			},
			{ home: "/run/iforge/egress-ca" },
		);

		expect(env).toEqual({
			PATH: "/usr/bin",
			LANG: "C.UTF-8",
			CLAWDI_EGRESS_ENV_FILE: "/run/iforge/egress.env",
			HOME: "/run/iforge/egress-ca",
		});
	});

	it("passes only addon config when the egress engine is configured directly", () => {
		const env = buildEgressEngineEnv(
			{
				PATH: "/usr/bin",
				CLAWDI_EGRESS_PROFILE_BUNDLE: "/run/iforge/egress-profiles.json",
				CLAWDI_EGRESS_SECRET_FILE: "/run/iforge/egress-secrets.json",
				CLAWDI_EGRESS_ENGINE_BINARY_PATH: "/opt/mitmdump",
			},
			{ home: "/run/iforge/egress-ca" },
		);

		expect(env).toEqual({
			PATH: "/usr/bin",
			CLAWDI_EGRESS_ENV_FILE: "",
			CLAWDI_EGRESS_PROFILE_BUNDLE: "/run/iforge/egress-profiles.json",
			CLAWDI_EGRESS_SECRET_FILE: "/run/iforge/egress-secrets.json",
			HOME: "/run/iforge/egress-ca",
		});
	});
});
