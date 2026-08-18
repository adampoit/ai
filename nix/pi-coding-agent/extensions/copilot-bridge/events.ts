import type { AgentMessage } from "@earendil-works/pi-agent-core";

export const COPILOT_BRIDGE_CONTEXT_EVENT = "copilot-bridge:context";

export type CopilotBridgeContextEvent = {
	at: number;
	messages: AgentMessage[];
	thinkingLevel?: string;
	model?: { provider: string; modelId: string } | null;
};
