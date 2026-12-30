import { Cpu, type LucideIcon, Rocket, Zap } from "lucide-react";
import type { ComputePlanSlug } from "@/hosted/billing/contracts";

/** Each tier's glyph. Names, order and tints are in the shared tier table. */
export const COMPUTE_TIER_ICONS = {
	compute_basic: Cpu,
	compute_performance: Zap,
	compute_power: Rocket,
} as const satisfies Record<ComputePlanSlug, LucideIcon>;
