// docs.ts
import {execFile} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {z} from 'zod';
import {z as z4} from 'zod/v4';
import {createSdkMcpServer, tool} from '@anthropic-ai/claude-agent-sdk';
import {ChannelTools, ToolAction} from './tools';

// The MCP server name, so each folder's tool is mcp__docs__<id>.
const SERVER_NAME = 'docs';
const SEARCH_MAX_WORDS = 12;
// How many of the best files are read to find and rank their lines.
const SEARCH_READ_FILES = 100;
const SEARCH_MAX_FILES = 8;
const SEARCH_LINES_PER_FILE = 3;
const EXCERPT_CHARS = 300;
const READ_MAX_CHARS = 50000;
const BINARY_CHECK_BYTES = 8000;
const RIPGREP_TIMEOUT_MS = 30000;
const RIPGREP_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const ACTIONS = ['search', 'read'] as const;

// One folder in a channel's config. The id is the tool name, so it is limited to
// characters that are valid in an MCP tool name.
const docSchema = z.object({
    id: z.string().regex(/^[a-z0-9_]+$/),
    name: z.string().trim().min(1),
    path: z.string().trim().min(1),
    about: z.string().trim().min(1),
});

export const docsSchema = z.array(docSchema).superRefine((docs, ctx) => {
    const ids = docs.map((doc) => doc.id);
    if (new Set(ids).size !== ids.length) {
        ctx.addIssue({code: z.ZodIssueCode.custom, message: 'Docs ids must be unique'});
    }
});

export type Doc = z.infer<typeof docSchema>;

interface LineHit {
    line: number;
    score: number;
    excerpt: string;
}

interface FileHit {
    file: string;
    score: number;
    lines: LineHit[];
}

const isHidden = (name: string): boolean => name.startsWith('.');

// Runs ripgrep in the folder and returns the file paths it lists, relative to
// the folder. It starts ripgrep directly, with no shell, and without the bot's
// environment. ripgrep leaves out hidden files and symlinks by default.
function ripgrep(root: string, args: string[]): Promise<string[]> {
    return new Promise((resolve, reject) => {
        execFile('rg', ['--no-config', '--no-ignore', '--null', ...args, '--', '.'], {
            cwd: root,
            env: {PATH: process.env.PATH},
            maxBuffer: RIPGREP_MAX_OUTPUT_BYTES,
            timeout: RIPGREP_TIMEOUT_MS,
        }, (error, stdout) => {
            // Exit code 1 means that nothing matched.
            if (error && error.code !== 1) return reject(error);
            resolve(stdout.split('\0').filter(Boolean).map((file) => path.normalize(file)));
        });
    });
}

// The text of a file, or undefined when it is binary: a file with a NUL byte.
// The first bytes are checked alone, so most binary files are not read in full.
async function readText(file: string): Promise<string | undefined> {
    const handle = await fs.open(file);
    try {
        const {buffer, bytesRead} = await handle.read(Buffer.alloc(BINARY_CHECK_BYTES), 0, BINARY_CHECK_BYTES, 0);
        if (buffer.subarray(0, bytesRead).includes(0)) return undefined;
        const content = await fs.readFile(file);
        return content.includes(0) ? undefined : content.toString('utf8');
    } finally {
        await handle.close();
    }
}

// The start of a long line can be far from the match, so the excerpt is the text around it.
function excerpt(line: string, at: number): string {
    const start = Math.max(0, Math.min(at - EXCERPT_CHARS / 2, line.length - EXCERPT_CHARS));
    const end = start + EXCERPT_CHARS;
    return `${start > 0 ? '...' : ''}${line.slice(start, end).trim()}${end < line.length ? '...' : ''}`;
}

function searchText(file: string, text: string, words: string[]): FileHit | undefined {
    const name = file.toLowerCase();
    const found = new Set(words.filter((word) => name.includes(word)));
    const lines: LineHit[] = [];
    text.split(/\r?\n/).forEach((line, index) => {
        const lower = line.toLowerCase();
        const matched = words.filter((word) => lower.includes(word));
        if (matched.length === 0) return;
        matched.forEach((word) => found.add(word));
        lines.push({
            line: index + 1,
            score: matched.length,
            excerpt: excerpt(line, lower.indexOf(matched[0])),
        });
    });
    if (found.size === 0) return undefined;
    lines.sort((a, b) => b.score - a.score || a.line - b.line);
    return {file, score: found.size, lines: lines.slice(0, SEARCH_LINES_PER_FILE)};
}

const depth = (file: string): number => file.split(path.sep).length;

// ripgrep finds the files that hold each word, and only the best of them are read
// for their lines. Files with the most of the search words come first, then files
// with the most of them on one line, then files nearest the top of the folder.
async function search(doc: Doc, query: string): Promise<string> {
    const words = Array.from(new Set(query.toLowerCase().split(/\s+/).filter(Boolean)));
    if (words.length === 0) return 'No results.';
    if (words.length > SEARCH_MAX_WORDS) return `Too many words. Use ${SEARCH_MAX_WORDS} or fewer.`;
    const root = await fs.realpath(doc.path);

    const [files, ...matches] = await Promise.all([
        ripgrep(root, ['--files']),
        ...words.map((word) => ripgrep(root, ['--files-with-matches', '--ignore-case', '--fixed-strings', `--regexp=${word}`])),
    ]);
    const found = new Map<string, Set<string>>();
    const add = (file: string, word: string) => {
        const has = found.get(file);
        if (has) has.add(word);
        else found.set(file, new Set([word]));
    };
    words.forEach((word, index) => matches[index].forEach((file) => add(file, word)));
    for (const file of files) {
        const name = file.toLowerCase();
        words.filter((word) => name.includes(word)).forEach((word) => add(file, word));
    }
    const candidates = Array.from(found, ([file, has]) => ({file, score: has.size, depth: depth(file)}))
        .sort((a, b) => b.score - a.score || a.depth - b.depth || (a.file < b.file ? -1 : 1));

    const hits: FileHit[] = [];
    for (const {file} of candidates) {
        if (hits.length === SEARCH_READ_FILES) break;
        const text = await readText(path.join(root, file));
        const hit = text === undefined ? undefined : searchText(file, text, words);
        if (hit) hits.push(hit);
    }
    if (hits.length === 0) return 'No results.';
    hits.sort((a, b) => b.score - a.score || (b.lines[0]?.score ?? 0) - (a.lines[0]?.score ?? 0));
    const shown = hits.slice(0, SEARCH_MAX_FILES).map((hit) => [
        `${hit.file} (${hit.score} of ${words.length} words)`,
        ...hit.lines.map((line) => `  line ${line.line}: ${line.excerpt}`),
    ].join('\n'));
    if (hits.length > SEARCH_MAX_FILES) shown.push('[More files match. Use more specific words to find them.]');
    return shown.join('\n\n');
}

// The real path of a file Claude asked for, or undefined when there is no such
// file, it is hidden, or it is outside the folder. The check is on the path
// after symlinks resolve, so a link cannot lead to a file the folder does not hold.
async function resolveFile(root: string, file: string): Promise<string | undefined> {
    if (file.split(/[\\/]/).some(isHidden)) return undefined;
    const real = await fs.realpath(path.resolve(root, file)).catch(() => undefined);
    if (!real) return undefined;
    const relative = path.relative(root, real);
    // A path outside the root starts with "..", so the hidden check refuses it too.
    if (path.isAbsolute(relative) || relative.split(path.sep).some(isHidden)) return undefined;
    return (await fs.stat(real)).isFile() ? real : undefined;
}

async function read(doc: Doc, file: string, from: number): Promise<string> {
    const root = await fs.realpath(doc.path);
    const real = await resolveFile(root, file);
    if (!real) return `No such file: "${file}".`;
    const text = await readText(real);
    if (text === undefined) return `"${file}" is a binary file, not text.`;
    const lines = text.split(/\r?\n/);
    if (from > lines.length) return `"${file}" has only ${lines.length} lines.`;

    const shown: string[] = [];
    let length = 0;
    for (const line of lines.slice(from - 1)) {
        if (shown.length > 0 && length + line.length + 1 > READ_MAX_CHARS) break;
        // Only a first line can be over the limit on its own.
        shown.push(line.length > READ_MAX_CHARS
            ? `${line.slice(0, READ_MAX_CHARS)} [Line cut at ${READ_MAX_CHARS} characters.]`
            : line);
        length += line.length + 1;
    }
    const last = from + shown.length - 1;
    const more = last < lines.length ? `\n\n[More text follows. Read again from line ${last + 1}.]` : '';
    return `File: ${file}\nLines ${from} to ${last} of ${lines.length}\n\n${shown.join('\n')}${more}`;
}

function docTool(doc: Doc) {
    return tool(
        doc.id,
        [
            `Search or read the text files in "${doc.name}".`,
            `Contents: ${doc.about}`,
            'Use action "search" with a few key words first, then action "read" with an exact file path from the results.',
            'Search matches words, not meaning, so try other words when it finds nothing useful.',
        ].join(' '),
        {
            action: z4.enum(ACTIONS),
            query: z4.string().describe('The search words for "search", or the exact file path for "read".'),
            line: z4.number().int().min(1).optional().describe('For "read", the line to start from. The default is 1.'),
        },
        async ({action, query, line}) => {
            try {
                const text = action === 'search' ? await search(doc, query) : await read(doc, query, line ?? 1);
                return {content: [{type: 'text' as const, text}]};
            } catch (error) {
                // A file system error holds the host path, so it goes to the log and not to Claude.
                console.error(`Docs ${doc.id} ${action} failed: ${error}`);
                return {content: [{type: 'text' as const, text: `The ${action} failed.`}], isError: true};
            }
        },
        {annotations: {readOnlyHint: true}},
    );
}

// The tools for a channel's folders, one per folder, or undefined when the channel has none.
export function docsTools(docs: Doc[]): ChannelTools | undefined {
    if (docs.length === 0) return undefined;
    return {
        mcpServers: {[SERVER_NAME]: createSdkMcpServer({name: SERVER_NAME, tools: docs.map(docTool)})},
        allowedTools: docs.map((doc) => `mcp__${SERVER_NAME}__${doc.id}`),
    };
}

// The action of a call to a docs tool, or undefined when the call is to any other tool.
export function docsAction(toolName: string, input: unknown): ToolAction | undefined {
    if (!toolName.startsWith(`mcp__${SERVER_NAME}__`)) return undefined;
    const action = (input as {action?: unknown} | undefined)?.action;
    return ACTIONS.find((known) => known === action);
}
