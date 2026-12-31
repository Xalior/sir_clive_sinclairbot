// tools.ts
import {McpSdkServerConfigWithInstance, Options} from '@anthropic-ai/claude-agent-sdk';

// What a call to one of the channel's tools does, for the progress reactions.
export type ToolAction = 'search' | 'read' | 'web';

// The tools a channel's config gives Claude, in the form the SDK's query options take.
export interface ChannelTools {
    // The Claude Code built-in tools to turn on. All others stay off.
    tools?: string[];
    mcpServers: Record<string, McpSdkServerConfigWithInstance>;
    allowedTools: string[];
    hooks?: NonNullable<Options['hooks']>;
}

export function mergeTools(...sets: (ChannelTools | undefined)[]): Required<ChannelTools> {
    const merged: Required<ChannelTools> = {tools: [], mcpServers: {}, allowedTools: [], hooks: {}};
    for (const set of sets) {
        if (!set) continue;
        merged.tools.push(...set.tools ?? []);
        Object.assign(merged.mcpServers, set.mcpServers);
        merged.allowedTools.push(...set.allowedTools);
        for (const [event, matchers] of Object.entries(set.hooks ?? {})) {
            const name = event as keyof typeof merged.hooks;
            merged.hooks[name] = [...merged.hooks[name] ?? [], ...matchers];
        }
    }
    return merged;
}
