// tools.ts
import {McpSdkServerConfigWithInstance} from '@anthropic-ai/claude-agent-sdk';

// What a call to one of the channel's tools does, for the progress reactions.
export type ToolAction = 'search' | 'read';

// The tools a channel's config gives Claude, in the form the SDK's query options take.
export interface ChannelTools {
    mcpServers: Record<string, McpSdkServerConfigWithInstance>;
    allowedTools: string[];
}

export function mergeTools(...sets: (ChannelTools | undefined)[]): ChannelTools {
    const merged: ChannelTools = {mcpServers: {}, allowedTools: []};
    for (const set of sets) {
        if (!set) continue;
        Object.assign(merged.mcpServers, set.mcpServers);
        merged.allowedTools.push(...set.allowedTools);
    }
    return merged;
}
