"use client";

import { Info } from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isHostedPostHogEnabled } from "@/hosted/posthog";

export const ANALYTICS_NOTICE_STORAGE_KEY = "iforge.analytics-notice.dismissed";

export const ANALYTICS_NOTICE_TEXT =
	"iforge counts product usage with PostHog to improve the dashboard. Session recordings and typed input are never captured.";

type NoticeStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): NoticeStorage | null {
	try {
		return typeof window !== "undefined" ? window.localStorage : null;
	} catch {
		// Blocked storage: the notice shows each visit rather than failing.
		return null;
	}
}

export function isAnalyticsNoticeDismissed(storage: NoticeStorage | null): boolean {
	try {
		return storage?.getItem(ANALYTICS_NOTICE_STORAGE_KEY) != null;
	} catch {
		return false;
	}
}

export function dismissAnalyticsNotice(storage: NoticeStorage | null): void {
	try {
		storage?.setItem(ANALYTICS_NOTICE_STORAGE_KEY, "1");
	} catch {
		// Storage can be unavailable; the dismissal then lasts only for this page.
	}
}

export function AnalyticsNoticeView({ onDismiss }: { onDismiss: () => void }) {
	return (
		<div data-hosted="true" data-analytics-notice="true" className="px-4 pt-3">
			<Alert className="border-info-muted bg-info-muted text-info-muted-foreground">
				<Info aria-hidden />
				<AlertDescription className="flex flex-wrap items-center justify-between gap-3">
					<span>{ANALYTICS_NOTICE_TEXT}</span>
					<Button type="button" size="sm" variant="outline" onClick={onDismiss}>
						Dismiss
					</Button>
				</AlertDescription>
			</Alert>
		</div>
	);
}

export function AnalyticsNotice({
	enabled = isHostedPostHogEnabled(),
	storage = defaultStorage(),
}: {
	enabled?: boolean;
	storage?: NoticeStorage | null;
} = {}) {
	const [dismissed, setDismissed] = useState(() => isAnalyticsNoticeDismissed(storage));
	if (!enabled || dismissed) return null;
	return (
		<AnalyticsNoticeView
			onDismiss={() => {
				dismissAnalyticsNotice(storage);
				setDismissed(true);
			}}
		/>
	);
}
