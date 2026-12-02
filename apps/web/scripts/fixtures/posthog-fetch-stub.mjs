import { appendFileSync } from "node:fs";

// Preloaded into the built bun server by route-rules-parity.mjs. It answers the
// two PostHog hosts locally, so the parity run never reaches the network, and it
// logs every upstream request the server makes so the test can prove the proxy
// is not open.
const POSTHOG_HOSTS = new Set(["us.i.posthog.com", "us-assets.i.posthog.com"]);
const realFetch = globalThis.fetch;

function log(record) {
	const file = process.env.PARITY_STUB_LOG;
	if (file) appendFileSync(file, `${JSON.stringify(record)}\n`);
}

globalThis.fetch = async (input, init) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (!POSTHOG_HOSTS.has(url.host)) {
		log({ url: request.url, method: request.method });
		return realFetch(input, init);
	}
	const body = await request.arrayBuffer();
	const record = {
		url: request.url,
		method: request.method,
		headers: Object.fromEntries(request.headers),
		bodyLength: body.byteLength,
	};
	log(record);
	return Response.json(record, { headers: { "x-parity-stub": "posthog" } });
};
