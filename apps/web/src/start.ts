import {
	sentryGlobalFunctionMiddleware,
	sentryGlobalRequestMiddleware,
} from "@sentry/tanstackstart-react";
import {
	type AnyRequestMiddleware,
	createCsrfMiddleware,
	createIsomorphicFn,
	createStart,
} from "@tanstack/react-start";
import { createClerkRequestMiddleware } from "@/clerk-middleware.server";
import { clerkCookieGuard } from "@/lib/clerk-cookie-guard";
import { env } from "@/lib/env";
import { dashboardOriginsFromEnv, originGuardOptions } from "@/lib/request-origin-guard";
import { securityHeaders } from "@/security-headers.server";

const getClerkRequestMiddleware = createIsomorphicFn()
	.client(() => undefined)
	.server(() => createClerkRequestMiddleware());

const getSecurityHeaders = createIsomorphicFn()
	.client(() => undefined)
	.server(() => securityHeaders);

// The origin guard runs first, before security headers, Sentry and Clerk, so a
// forged request never reaches Clerk, a page handler or a server function.
const csrfMiddleware = createCsrfMiddleware(originGuardOptions(dashboardOriginsFromEnv));

// The cookie guard runs second, still before Clerk reads any cookie: a duplicated
// host-only Clerk cookie (cookie tossing from a sibling host) is refused here.
const requestMiddleware: AnyRequestMiddleware[] = [csrfMiddleware];
requestMiddleware.push(clerkCookieGuard);

if (import.meta.env.PROD && !env.VITE_IFORGE_DESKTOP_BUILD) {
	const middleware = getSecurityHeaders();
	if (middleware) requestMiddleware.push(middleware);
}

if (env.VITE_SENTRY_DSN) {
	requestMiddleware.push(sentryGlobalRequestMiddleware);
}

if (!env.VITE_DEV_AUTH_BYPASS && !env.VITE_IFORGE_DESKTOP_BUILD) {
	const clerkRequestMiddleware = getClerkRequestMiddleware();
	if (clerkRequestMiddleware) requestMiddleware.push(clerkRequestMiddleware);
}

export const startInstance = createStart(() => ({
	requestMiddleware,
	functionMiddleware: env.VITE_SENTRY_DSN ? [sentryGlobalFunctionMiddleware] : [],
}));
