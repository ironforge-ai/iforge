/**
 * The exact decimal-string USD formatter — the ONE money formatter the
 * dashboard uses for billing figures.
 *
 * The implementation lives in `@iforge/shared/view` (billing-format.ts), where
 * web and mobile share it. This module stays in `lib/` because OSS-reachable
 * surfaces need it too (the companion install price, 06-UI-SPEC S2), and the
 * OSS boundary (`hosted/oss-clean.test.ts`) forbids a static `@/hosted/*`
 * import outside `hosted/`. `hosted/billing/format.ts` re-exports the same
 * function, so there is still exactly one implementation.
 */
export { formatUsdExact } from "@iforge/shared/view";
