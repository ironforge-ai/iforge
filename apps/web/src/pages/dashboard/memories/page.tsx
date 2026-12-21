"use client";

import { detailLayoutClasses } from "@iforge/shared/ui";

import { getProjectResourceDefinition } from "@iforge/shared/view";
import { lazy, Suspense } from "react";
import { MemoriesPageActions, MemoriesSurface } from "@/components/memories/memories-surface";
import { PageHeader } from "@/components/page-header";
import { CENTERED_PAGE_WIDTH_CLASS } from "@/components/page-width";
import { cn } from "@/lib/utils";

const MEMORIES_RESOURCE = getProjectResourceDefinition("memories");

const IS_HOSTED_BUILD = import.meta.env.VITE_IFORGE_HOSTED === "true";
const HostedSyncStateBanner = IS_HOSTED_BUILD
	? lazy(() =>
			import("@/hosted/agents/hosted-sync-state-banner").then((m) => ({
				default: m.HostedSyncStateBanner,
			})),
		)
	: null;

export default function MemoriesPage() {
	return (
		<div className={cn(CENTERED_PAGE_WIDTH_CLASS.page, detailLayoutClasses.page)}>
			<PageHeader
				title="Memories"
				description={MEMORIES_RESOURCE.managementDescription}
				actions={<MemoriesPageActions />}
			/>
			<Suspense fallback={null}>
				{HostedSyncStateBanner ? <HostedSyncStateBanner listEmpty={false} /> : null}
			</Suspense>
			<MemoriesSurface />
		</div>
	);
}
