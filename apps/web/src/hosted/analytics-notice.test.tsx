import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "@/components/ui/button";
import {
	ANALYTICS_NOTICE_STORAGE_KEY,
	AnalyticsNotice,
	AnalyticsNoticeView,
	dismissAnalyticsNotice,
} from "@/hosted/analytics-notice";

function memoryStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
	};
}

function findButtons(node: ReactNode): ReactElement<{ onClick?: () => void }>[] {
	if (Array.isArray(node)) return node.flatMap(findButtons);
	if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return [];
	const own = node.type === Button ? [node] : [];
	return [...own, ...findButtons(node.props.children)];
}

describe("AnalyticsNotice", () => {
	test("renders the disclosure when analytics are enabled and not dismissed", () => {
		const markup = renderToStaticMarkup(<AnalyticsNotice enabled storage={memoryStorage()} />);
		expect(markup).toContain("PostHog");
		expect(markup).toContain("Session recordings and typed input are never captured.");
		expect(markup).toContain("Dismiss");
	});

	test("renders nothing when PostHog is disabled", () => {
		const markup = renderToStaticMarkup(
			<AnalyticsNotice enabled={false} storage={memoryStorage()} />,
		);
		expect(markup).toBe("");
	});

	test("dismissing writes the storage key and later renders show nothing", () => {
		const storage = memoryStorage();
		const [button] = findButtons(
			AnalyticsNoticeView({ onDismiss: () => dismissAnalyticsNotice(storage) }),
		);
		expect(button).toBeDefined();
		button?.props.onClick?.();
		expect(storage.getItem(ANALYTICS_NOTICE_STORAGE_KEY)).not.toBeNull();
		expect(ANALYTICS_NOTICE_STORAGE_KEY).toBe("iforge.analytics-notice.dismissed");
		expect(renderToStaticMarkup(<AnalyticsNotice enabled storage={storage} />)).toBe("");
	});

	test("names PostHog and says no session recordings and no typed input", () => {
		const markup = renderToStaticMarkup(<AnalyticsNoticeView onDismiss={() => {}} />);
		expect(markup).toContain("iforge counts product usage with PostHog");
		expect(markup).toContain("Session recordings");
		expect(markup).toContain("typed input");
	});
});
