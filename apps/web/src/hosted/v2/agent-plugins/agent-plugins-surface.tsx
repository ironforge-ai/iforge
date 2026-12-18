"use client";
import { agentPluginsSurfaceClasses } from "@iforge/shared/ui";
import { agentSurfaceCopy, pluginStateCopy } from "@iforge/shared/view";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useRouter } from "@tanstack/react-router";
import { AlertCircle, Blocks, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiErrorPanel } from "@/components/api-error-panel";
import { useSetBreadcrumbSegmentTitle } from "@/components/breadcrumb-title";
import { EmptyState } from "@/components/empty-state";
import { HERO_GRID_CLASS, HeroCardSkeleton } from "@/components/entity-card";
import { FilterChip } from "@/components/filter-chip";
import { IconChip } from "@/components/icon-chip";
import { ListToolbar } from "@/components/list-toolbar";
import { PageHeader } from "@/components/page-header";
import { SectionLabel } from "@/components/section-label";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { Spinner } from "@/components/ui/spinner";
import { agentReadinessState } from "@/hosted/agents/agent-readiness-state";
import { useAgentDeployment } from "@/hosted/agents/deployment-hooks";
import { missingProjectionBudgetSpent } from "@/hosted/hosted-agent-resolution";
import type { HostedRuntime } from "@/hosted/runtimes";
import { agentPluginDetailHref, agentSectionHref, parseAgentPathname } from "@/lib/agent-routes";
import { useOpenApi } from "@/lib/api";
import { isApiNotFoundError, normalizeApiError } from "@/lib/api-errors";
import { shouldBlockQueryError } from "@/lib/query-state";
import { AgentPluginCard, type AgentPluginPendingAction } from "./agent-plugin-card";
import { AgentPluginDetail } from "./agent-plugin-detail";
import {
	type AgentPluginGroup,
	type AgentPluginInventoryItem,
	agentPluginInstallability,
	agentPluginMatches,
	assignAgentPluginGroups,
	buildAgentPluginInventory,
	pluginDisplayName,
	pluginHasUpdate,
} from "./agent-plugin-model";
import {
	AGENT_PLUGIN_DESIRED_QUERY_KEY,
	agentPluginDesiredStateQueryOptions,
} from "./agent-plugin-query";
import {
	CloudAgentPluginsNotice,
	InstalledPluginsReadiness,
	isPluginRuntimeRequiredError,
	isPluginRuntimeUnsupportedError,
	PluginNotReadyAlert,
} from "./agent-plugin-states";

type PendingPluginMutation = {
	name: string;
	action: Exclude<AgentPluginPendingAction, null>;
} | null;

export function AgentPluginsSurface({
	agentId,
	runtime,
	eventStreamActive = false,
}: {
	agentId: string;
	runtime: HostedRuntime;
	eventStreamActive?: boolean;
}) {
	const api = useOpenApi();
	const queryClient = useQueryClient();
	const router = useRouter();
	const pathname = useLocation({ select: (location) => location.pathname });
	const selectedPlugin = parseAgentPathname(pathname)?.pluginName ?? null;
	const mutationLock = useRef(false);
	const [pending, setPending] = useState<PendingPluginMutation>(null);
	const [query, setQuery] = useState("");
	const [category, setCategory] = useState("all");
	// Failure count at the last manual check, so a check that is still 404 restarts the budget.
	const [missingBudgetBase, setMissingBudgetBase] = useState(0);
	const [isCheckingInstalled, setIsCheckingInstalled] = useState(false);
	const [notReadyState, setNotReadyState] = useState<{ agentId: string; name: string } | null>(
		null,
	);
	const [unsupportedState, setUnsupportedState] = useState<{
		agentId: string;
		names: ReadonlySet<string>;
	}>({ agentId, names: new Set() });
	const groupState = useRef<{
		agentId: string;
		assignments: ReadonlyMap<string, AgentPluginGroup>;
	}>({ agentId, assignments: new Map() });
	if (groupState.current.agentId !== agentId) {
		groupState.current = { agentId, assignments: new Map() };
	}
	const convergenceLog = useRef<{ agentId: string; seen: Map<string, string> }>({
		agentId,
		seen: new Map(),
	});
	if (convergenceLog.current.agentId !== agentId) {
		convergenceLog.current = { agentId, seen: new Map() };
	}
	const catalogQuery = api.useQuery("get", "/v1/plugin-catalog", {});
	const desiredQuery = useQuery(
		agentPluginDesiredStateQueryOptions(api, agentId, eventStreamActive, missingBudgetBase),
	);
	const deployments = useAgentDeployment(agentId, eventStreamActive);
	const installMutation = api.useMutation(
		"put",
		"/v1/agents/{agent_id}/agent-plugins/{plugin_name}",
	);
	const removeMutation = api.useMutation(
		"delete",
		"/v1/agents/{agent_id}/agent-plugins/{plugin_name}",
	);

	const refreshDesired = () =>
		queryClient.invalidateQueries({ queryKey: AGENT_PLUGIN_DESIRED_QUERY_KEY });
	const openPlugin = (name: string) => {
		void router
			.navigate({ href: agentPluginDetailHref(agentId, name), resetScroll: false })
			.catch(() => toast.error("Couldn't open plugin details"));
	};
	const closePlugin = () => {
		void router
			.navigate({ href: agentSectionHref(agentId, "plugins"), replace: true, resetScroll: false })
			.catch(() => toast.error("Couldn't return to plugins"));
	};
	/** P4 and P5: the two 409s that are states, not errors. Returns true when handled. */
	const handleInstallConflict = (error: unknown, name: string): boolean => {
		if (isPluginRuntimeRequiredError(error)) {
			setNotReadyState({ agentId, name });
			return true;
		}
		if (isPluginRuntimeUnsupportedError(error)) {
			setUnsupportedState((current) => ({
				agentId,
				names: new Set([...(current.agentId === agentId ? current.names : []), name]),
			}));
			return true;
		}
		return false;
	};
	/**
	 * 06.5.7 D-23/P6: an accepted install on a Cloud Agent is saved, not applied. Only a plugin
	 * the read-back shows converged is announced as updated or ready.
	 */
	const announceSaved = async (name: string, updating: boolean) => {
		const refreshed = await desiredQuery.refetch();
		const converged = refreshed.data?.plugins.some(
			(plugin) => plugin.plugin_name === name && plugin.convergence === "installed",
		);
		if (converged) {
			toast.success(updating ? "Plugin updated" : "Plugin ready");
		} else {
			toast.success("Plugin saved", { description: pluginStateCopy.savedNotApplied.body });
		}
	};
	const install = async (item: AgentPluginInventoryItem) => {
		if (!item.catalog || mutationLock.current) return;
		mutationLock.current = true;
		setPending({ name: item.name, action: "install" });
		setNotReadyState(null);
		const updating = pluginHasUpdate(item);
		try {
			await installMutation.mutateAsync({
				params: { path: { agent_id: agentId, plugin_name: item.name } },
				body: { version: item.catalog.version },
			});
			await announceSaved(item.name, updating);
		} catch (error) {
			if (handleInstallConflict(error, item.name)) return;
			toast.error(updating ? agentSurfaceCopy.couldnTUpdatePlugin : "Couldn't install plugin", {
				description: normalizeApiError(error),
			});
			throw error;
		} finally {
			mutationLock.current = false;
			setPending(null);
		}
	};
	const remove = async (item: AgentPluginInventoryItem) => {
		if (!item.desired || mutationLock.current) return;
		mutationLock.current = true;
		setPending({ name: item.name, action: "remove" });
		try {
			await removeMutation.mutateAsync({
				params: { path: { agent_id: agentId, plugin_name: item.name } },
			});
			await refreshDesired();
			toast.success("Plugin removed");
			if (selectedPlugin === item.name) closePlugin();
		} catch (error) {
			toast.error("Couldn't remove plugin", { description: normalizeApiError(error) });
			throw error;
		} finally {
			mutationLock.current = false;
			setPending(null);
		}
	};
	const retry = async (item: AgentPluginInventoryItem) => {
		if (
			!item.catalog ||
			item.desired?.convergence !== "failed" ||
			!agentPluginInstallability(item.catalog, runtime).installable ||
			mutationLock.current
		) {
			return;
		}
		mutationLock.current = true;
		setPending({ name: item.name, action: "retry" });
		setNotReadyState(null);
		try {
			await installMutation.mutateAsync({
				params: { path: { agent_id: agentId, plugin_name: item.name } },
				body: { version: item.catalog.version },
			});
			await announceSaved(item.name, false);
		} catch (error) {
			if (handleInstallConflict(error, item.name)) return;
			toast.error("Couldn't retry plugin", { description: normalizeApiError(error) });
			throw error;
		} finally {
			mutationLock.current = false;
			setPending(null);
		}
	};

	const catalogError = shouldBlockQueryError(catalogQuery.error, catalogQuery.data)
		? catalogQuery.error
		: null;
	const desiredError = shouldBlockQueryError(desiredQuery.error, desiredQuery.data)
		? desiredQuery.error
		: null;
	// 404 on the installed read: the agent row is not registered yet (D-19), a readiness state
	// when a live deployment backs the agent, never the generic installed-plugins error.
	const desiredNotFound = desiredError !== null && isApiNotFoundError(desiredError);
	const readinessState = agentReadinessState({
		deployment: deployments.deployment,
		budgetSpent: missingProjectionBudgetSpent(desiredQuery.failureCount, missingBudgetBase),
	});
	const shownReadinessState = readinessState === "not_found" ? null : readinessState;
	const installedReadinessShown =
		desiredNotFound && !deployments.isLoading && shownReadinessState !== null;
	const desiredGenericError =
		desiredNotFound && (deployments.isLoading || installedReadinessShown) ? null : desiredError;
	const checkInstalled = () => {
		if (isCheckingInstalled) return;
		setMissingBudgetBase(desiredQuery.failureCount);
		setIsCheckingInstalled(true);
		void Promise.allSettled([desiredQuery.refetch(), deployments.refetch()]).finally(() =>
			setIsCheckingInstalled(false),
		);
	};
	const installedReadiness: ReactNode =
		installedReadinessShown && shownReadinessState ? (
			<InstalledPluginsReadiness
				state={shownReadinessState}
				agentHref={agentSectionHref(agentId)}
				isChecking={isCheckingInstalled}
				onCheck={checkInstalled}
			/>
		) : null;
	const unsupportedNames = unsupportedState.agentId === agentId ? unsupportedState.names : null;
	const inventory = useMemo(() => {
		const built = buildAgentPluginInventory(
			catalogQuery.data?.plugins ?? [],
			desiredError ? [] : (desiredQuery.data?.plugins ?? []),
		);
		if (!unsupportedNames?.size) return built;
		// P5: a 409 plugin_runtime_not_supported is the server saying this runtime is not listed.
		return built.map((item) =>
			item.catalog && unsupportedNames.has(item.name)
				? {
						...item,
						catalog: {
							...item.catalog,
							runtimes: item.catalog.runtimes.filter((value) => value !== runtime),
						},
					}
				: item,
		);
	}, [
		catalogQuery.data?.plugins,
		desiredError,
		desiredQuery.data?.plugins,
		unsupportedNames,
		runtime,
	]);
	const notReadyName = notReadyState?.agentId === agentId ? notReadyState.name : null;
	const notReadyAlert = notReadyName ? (
		<PluginNotReadyAlert
			isRetrying={pending?.name === notReadyName}
			onRetry={() => {
				const item = inventory.find((entry) => entry.name === notReadyName);
				if (item) void install(item).catch(() => undefined);
			}}
		/>
	) : null;
	const installedEmpty =
		desiredError === null &&
		desiredQuery.data !== undefined &&
		desiredQuery.data.plugins.length === 0;
	const initialLoading =
		(desiredQuery.data === undefined && !desiredError) ||
		(catalogQuery.data === undefined && !catalogError);
	if (!initialLoading) {
		groupState.current.assignments = assignAgentPluginGroups(
			groupState.current.assignments,
			inventory,
		);
	}
	const selectedItem =
		!initialLoading && selectedPlugin
			? inventory.find((item) => item.name === selectedPlugin)
			: null;
	useSetBreadcrumbSegmentTitle(
		selectedItem ? agentPluginDetailHref(agentId, selectedItem.name) : null,
		selectedItem ? pluginDisplayName(selectedItem) : null,
	);
	const categories = useMemo(
		() =>
			[
				...new Set(
					(catalogQuery.data?.plugins ?? []).map((entry) => entry.category).filter(Boolean),
				),
			].sort((left, right) => left.localeCompare(right)),
		[catalogQuery.data?.plugins],
	);
	const selectedCategory = category === "all" || categories.includes(category) ? category : "all";

	useEffect(() => {
		const plugins = desiredQuery.data?.plugins;
		if (!plugins) return;
		const seen = convergenceLog.current.seen;
		const live = new Set<string>();
		for (const plugin of plugins) {
			live.add(plugin.installation_id);
			const previous = seen.get(plugin.installation_id);
			seen.set(plugin.installation_id, plugin.convergence);
			if (previous !== "not_observed" || plugin.convergence === "not_observed") continue;
			const title =
				catalogQuery.data?.plugins.find((entry) => entry.name === plugin.plugin_name)
					?.display_name ?? plugin.plugin_name;
			if (plugin.convergence === "installed") {
				toast.success(`${title} is ready to use`);
			} else {
				toast.error(`${title} installation failed`, {
					description: "Open the plugin to retry or remove it.",
				});
			}
		}
		for (const id of seen.keys()) {
			if (!live.has(id)) seen.delete(id);
		}
	}, [desiredQuery.data, catalogQuery.data]);

	return (
		<div data-hosted="true" data-v2="true" className={agentPluginsSurfaceClasses.root}>
			{selectedItem ? (
				<>
					{notReadyAlert}
					<AgentPluginDetail
						item={selectedItem}
						runtime={runtime}
						catalogError={catalogError}
						pendingAction={pending?.name === selectedItem.name ? pending.action : null}
						desiredStateError={desiredGenericError !== null}
						installedReadiness={installedReadiness}
						desiredStateRetrying={desiredQuery.isFetching}
						mutationsBlocked={pending !== null}
						onBack={closePlugin}
						onInstall={install}
						onRemove={remove}
						onRetry={retry}
						onRetryCatalog={() => void catalogQuery.refetch()}
						onRetryDesired={() => void desiredQuery.refetch()}
					/>
				</>
			) : (
				<>
					<PageHeader
						title={agentSurfaceCopy.plugins}
						description="Add tools and knowledge to this agent."
						icon={
							<IconChip tint="bg-identity-7-bg text-identity-7-fg">
								<Blocks />
							</IconChip>
						}
					/>
					<CloudAgentPluginsNotice />
					{notReadyAlert}
					{initialLoading ? (
						<AgentPluginGridSkeleton />
					) : (
						<AgentPluginCatalog
							inventory={inventory}
							runtime={runtime}
							catalogError={catalogError}
							desiredError={desiredGenericError}
							installedReadiness={installedReadiness}
							installedEmpty={installedEmpty}
							desiredRetrying={desiredQuery.isFetching}
							pending={pending}
							query={query}
							categories={categories}
							category={selectedCategory}
							groupAssignments={groupState.current.assignments}
							onQueryChange={setQuery}
							onCategoryChange={setCategory}
							onOpen={openPlugin}
							onInstall={install}
							onRemove={remove}
							onRetry={retry}
							onRetryCatalog={() => void catalogQuery.refetch()}
							onRetryDesired={() => void desiredQuery.refetch()}
						/>
					)}
				</>
			)}
		</div>
	);
}

function AgentPluginCatalog({
	inventory,
	runtime,
	catalogError,
	desiredError,
	installedReadiness,
	installedEmpty,
	desiredRetrying,
	pending,
	query,
	categories,
	category,
	groupAssignments,
	onQueryChange,
	onCategoryChange,
	onOpen,
	onInstall,
	onRemove,
	onRetry,
	onRetryCatalog,
	onRetryDesired,
}: {
	inventory: AgentPluginInventoryItem[];
	runtime: HostedRuntime;
	catalogError: unknown | null;
	desiredError: unknown | null;
	installedReadiness: ReactNode;
	installedEmpty: boolean;
	desiredRetrying: boolean;
	pending: PendingPluginMutation;
	query: string;
	categories: string[];
	category: string;
	groupAssignments: ReadonlyMap<string, AgentPluginGroup>;
	onQueryChange: (query: string) => void;
	onCategoryChange: (category: string) => void;
	onOpen: (name: string) => void;
	onInstall: (item: AgentPluginInventoryItem) => Promise<unknown>;
	onRemove: (item: AgentPluginInventoryItem) => Promise<unknown>;
	onRetry: (item: AgentPluginInventoryItem) => Promise<unknown>;
	onRetryCatalog: () => void;
	onRetryDesired: () => void;
}) {
	const items = inventory.filter(
		(item) =>
			(category === "all" || item.catalog?.category === category) &&
			agentPluginMatches(item, query),
	);
	const groups = [
		{
			id: "installed" as const,
			label: agentSurfaceCopy.installed,
			items: items.filter((item) => groupAssignments.get(item.name) === "installed"),
		},
		{
			id: "available" as const,
			label: agentSurfaceCopy.available,
			items: items.filter((item) => groupAssignments.get(item.name) === "available"),
		},
	];
	const noMatches = (Boolean(query.trim()) || category !== "all") && items.length === 0;

	if (inventory.length === 0) {
		return catalogError ? (
			<ApiErrorPanel
				error={catalogError}
				onRetry={onRetryCatalog}
				title="Couldn't load available plugins"
			/>
		) : desiredError ? (
			<ApiErrorPanel
				error={desiredError}
				onRetry={onRetryDesired}
				title="Couldn't load installed plugins"
			/>
		) : (
			<>
				{installedReadiness}
				<EmptyState icon={Blocks} title="No plugins available" />
			</>
		);
	}

	return (
		<div className={agentPluginsSurfaceClasses.root} data-testid="agent-plugins-surface">
			<ListToolbar
				search={
					<SearchInput
						value={query}
						onChange={onQueryChange}
						placeholder={agentSurfaceCopy.searchPlugins}
						ariaLabel="Search plugins"
					/>
				}
				filters={
					<>
						<FilterChip active={category === "all"} onClick={() => onCategoryChange("all")}>
							All
							<span className={agentPluginsSurfaceClasses.filterCount}>{inventory.length}</span>
						</FilterChip>
						{categories.map((value) => (
							<FilterChip
								key={value}
								active={category === value}
								onClick={() => onCategoryChange(value)}
							>
								{value}
								<span className={agentPluginsSurfaceClasses.filterCount}>
									{inventory.filter((item) => item.catalog?.category === value).length}
								</span>
							</FilterChip>
						))}
					</>
				}
			/>
			{desiredError ? (
				<DesiredStateErrorAlert isRetrying={desiredRetrying} onRetry={onRetryDesired} />
			) : null}
			{catalogError ? (
				<ApiErrorPanel
					error={catalogError}
					onRetry={onRetryCatalog}
					title="Couldn't load available plugins"
				/>
			) : null}
			{installedReadiness}
			{installedEmpty && !query.trim() && category === "all" ? (
				<EmptyState
					variant="inset"
					title={pluginStateCopy.installedEmpty.title}
					description={pluginStateCopy.installedEmpty.body}
				/>
			) : null}
			{groups.map((group) =>
				group.items.length > 0 ? (
					<section key={group.id} className={agentPluginsSurfaceClasses.section}>
						<SectionLabel count={group.items.length}>{group.label}</SectionLabel>
						<div className={HERO_GRID_CLASS}>
							{group.items.map((item) => (
								<AgentPluginCard
									key={item.name}
									item={item}
									runtime={runtime}
									pendingAction={pending?.name === item.name ? pending.action : null}
									mutationsBlocked={pending !== null}
									onOpen={onOpen}
									onInstall={onInstall}
									onRemove={onRemove}
									onRetry={onRetry}
								/>
							))}
						</div>
					</section>
				) : null,
			)}
			{noMatches ? (
				<EmptyState
					variant="inset"
					title={agentSurfaceCopy.noPluginsFound}
					description={agentSurfaceCopy.tryADifferentSearchOrCategory}
				/>
			) : null}
		</div>
	);
}

function DesiredStateErrorAlert({
	isRetrying,
	onRetry,
}: {
	isRetrying: boolean;
	onRetry: () => void;
}) {
	return (
		<Alert>
			<AlertCircle />
			<AlertTitle>Couldn't load installed plugins</AlertTitle>
			<AlertDescription>Showing Store plugins without installed status.</AlertDescription>
			<AlertAction>
				<Button size="sm" variant="outline" disabled={isRetrying} onClick={onRetry}>
					{isRetrying ? <Spinner /> : <RefreshCw />}
					Retry
				</Button>
			</AlertAction>
		</Alert>
	);
}

function AgentPluginGridSkeleton() {
	return (
		<div className={HERO_GRID_CLASS}>
			<span className={agentPluginsSurfaceClasses.screenReaderOnly}>Loading plugins</span>
			{Array.from({ length: 4 }).map((_, index) => (
				<HeroCardSkeleton key={`plugin-skeleton-${index}`} iconSize="sm" />
			))}
		</div>
	);
}
