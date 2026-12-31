// web.ts
import {lookup} from 'node:dns/promises';
import {BlockList} from 'node:net';
import {z} from 'zod';
import {HookCallback} from '@anthropic-ai/claude-agent-sdk';
import {ChannelTools, ToolAction} from './tools';

// The Claude Code tool that searches the web on Anthropic's servers. It returns
// titles and links, and does not open pages.
const WEB_SEARCH = 'WebSearch';
// The Claude Code tool that opens a page. It runs on the bot's host, so it can
// reach every address that the host can.
const WEB_FETCH = 'WebFetch';
const LOOKUP_TIMEOUT_MS = 10000;

// A channel's web_fetch setting: true or false, or true with domains to refuse.
// A blocked domain includes everything below it.
export const webFetchSchema = z.union([
    z.boolean(),
    z.object({
        block: z.array(z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'Use a plain lowercase domain, such as example.com')),
    }).strict(),
]);

export type WebFetch = z.infer<typeof webFetchSchema>;

const PRIVATE_IPV4: [string, number][] = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const privateIpv4 = new BlockList();
for (const [net, prefix] of PRIVATE_IPV4) privateIpv4.addSubnet(net, prefix, 'ipv4');

// Public IPv6 is 2000::/3. Teredo and 6to4 addresses in it hold an IPv4 address.
const publicIpv6 = new BlockList();
publicIpv6.addSubnet('2000::', 3, 'ipv6');
const tunnelIpv6 = new BlockList();
tunnelIpv6.addSubnet('2001::', 32, 'ipv6');
tunnelIpv6.addSubnet('2002::', 16, 'ipv6');

const isPublic = (address: string, family: number): boolean => family === 4
    ? !privateIpv4.check(address, 'ipv4')
    : publicIpv6.check(address, 'ipv6') && !tunnelIpv6.check(address, 'ipv6');

const isBlocked = (host: string, block: string[]): boolean =>
    block.some((domain) => host === domain || host.endsWith(`.${domain}`));

// Why Claude must not open the URL, or undefined when its host is not blocked and
// every address of the host is public.
async function refusal(url: unknown, block: string[]): Promise<string | undefined> {
    try {
        const {protocol, hostname} = new URL(String(url));
        if (protocol !== 'https:' && protocol !== 'http:') return 'Only web addresses can be opened.';
        if (isBlocked(hostname.replace(/\.+$/, ''), block)) {
            console.error(`Web fetch refused, blocked domain: ${hostname}`);
            return 'This address cannot be opened.';
        }
        const addresses = await Promise.race([
            lookup(hostname.replace(/^\[|\]$/g, ''), {all: true}),
            new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error('DNS lookup timed out')), LOOKUP_TIMEOUT_MS).unref();
            }),
        ]);
        if (addresses.length > 0 && addresses.every(({address, family}) => isPublic(address, family))) return undefined;
        console.error(`Web fetch refused, not a public address: ${hostname}`);
    } catch (error) {
        console.error(`Web fetch refused: ${error}`);
    }
    return 'This address cannot be opened.';
}

// Decides every WebFetch call. The tool is not in allowedTools, so a call that
// this hook does not allow, for example because the hook failed, does not run.
const checkFetch = (block: string[]): HookCallback => async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== WEB_FETCH) return {};
    const reason = await refusal((input.tool_input as {url?: unknown} | undefined)?.url, block);
    return {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: reason ? 'deny' : 'allow',
            permissionDecisionReason: reason,
        },
    };
};

// The web tools that the channel turns on, or undefined when it turns on none.
export function webTools(search: boolean, fetch: WebFetch): ChannelTools | undefined {
    if (!search && !fetch) return undefined;
    return {
        tools: [...(search ? [WEB_SEARCH] : []), ...(fetch ? [WEB_FETCH] : [])],
        mcpServers: {},
        allowedTools: search ? [WEB_SEARCH] : [],
        hooks: fetch ? {PreToolUse: [{matcher: WEB_FETCH, hooks: [checkFetch(fetch === true ? [] : fetch.block)]}]} : {},
    };
}

// The action of a call to a web tool, or undefined when the call is to any other tool.
export function webAction(toolName: string): ToolAction | undefined {
    return toolName === WEB_SEARCH || toolName === WEB_FETCH ? 'web' : undefined;
}
