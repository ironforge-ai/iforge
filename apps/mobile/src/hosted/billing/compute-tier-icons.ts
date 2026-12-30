import type { HostedDeployComputePlanSlug } from "@iforge/shared/api";
import type { LucideIcon } from "lucide-react-native";
import Cpu from "lucide-react-native/icons/cpu";
import Rocket from "lucide-react-native/icons/rocket";
import Zap from "lucide-react-native/icons/zap";

/** Each tier's glyph. Names, order and tints are in the shared tier table. */
export const COMPUTE_TIER_ICONS = {
	compute_basic: Cpu,
	compute_performance: Zap,
	compute_power: Rocket,
} as const satisfies Record<HostedDeployComputePlanSlug, LucideIcon>;
