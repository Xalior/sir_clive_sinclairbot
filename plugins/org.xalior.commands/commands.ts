// ping.ts
import { Plugin } from '../../src/plugin.ts';
import {client_id, DiscordAccounts, DiscordMessage} from "../../src/discord.ts";
import packageJson from "../../package.json"
import {Client} from "discord.js";
import {Express} from "express";
import {env} from "../../src/env.ts";
import {botName, dmAuthor, readResponse} from "../../src/responses.ts";
import {ensureAuthenticated, Verification, Verifications} from "../../src/auth.ts";
import { v4 as uuidv4 } from 'uuid';

const startup_time = new Date();

const escapeHtml = (text: string): string => text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Verifications cannot tell an expired token from a used or unknown one, so the page names both likely causes.
const deadLinkPage = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>This link no longer works</title></head>
<body>
<h1>This link no longer works</h1>
<p>It has expired, or it was already used. To get a new link, send <code>!register</code> again on Discord.</p>
</body>
</html>`;

function formatDuration(ms: number): string {
    const seconds = Math.floor((ms / 1000) % 60);
    const minutes = Math.floor((ms / (1000 * 60)) % 60);
    const hours = Math.floor((ms / (1000 * 60 * 60)) % 24);
    const days = Math.floor(ms / (1000 * 60 * 60 * 24));

    let formattedDuration = '';

    if (days > 0) {
        formattedDuration += `${days}d `;
    }
    if (hours > 0) {
        formattedDuration += `${hours}h `;
    }
    if (minutes > 0) {
        formattedDuration += `${minutes}m `;
    }
    if (seconds > 0 || formattedDuration === '') {
        formattedDuration += `${seconds}s`;
    }

    return formattedDuration.trim();
}

export class CommandManager extends Plugin {
    constructor(discord_client: Client, express_app: Express) {
        // Step 1: confirmation page — no state changes on GET. The bind only
        // happens via the CSRF-protected POST below, so a link/img pointed at
        // this URL can't silently bind a victim's identity to someone else's
        // Discord account.
        express_app.get('/u/:uuid', ensureAuthenticated, async (req, res) => {
            const verification_code = await Verifications.get(req.params.uuid);
            if(!verification_code) return res.status(404).send(deadLinkPage);

            res.send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Link your Discord account</title></head>
<body>
<h1>Link your Discord account</h1>
<p>This will link your Discord account to your ${escapeHtml(botName())} account. Only continue if you requested this with <code>!register</code>.</p>
<form method="POST" action="/u/${encodeURIComponent(req.params.uuid)}">
    <input type="hidden" name="_csrf" value="${res.locals.csrfToken}">
    <button type="submit">Link account</button>
</form>
</body>
</html>`);
        })

        // Step 2: the actual bind, behind CSRF
        express_app.post('/u/:uuid', ensureAuthenticated, async (req, res) => {
            const verification_code = await Verifications.get(req.params.uuid);
            if(!verification_code) return res.status(404).send(deadLinkPage);

            let discord_account = await this.getDiscordUser(verification_code.discord_id);
            if(!discord_account) {
                discord_account = {
                    discord_id: verification_code.discord_id,
                    claim_id: '',
                }
            }

            discord_account.claim_id = req.user.me.sub;

            await DiscordAccounts.upsert(discord_account.discord_id, discord_account);
            await Verifications.destroy(verification_code.verification_id);
            await this._discord_client.users.send(discord_account.discord_id, `Your discord account has been linked to your ${botName()} account.`);

            return res.send('Account Linked');
        })
        super(discord_client, express_app,"org.xalior.commands");
    }

    public async messageCreate(discord_message: DiscordMessage, config?: any): Promise<void> {
        return this.message(discord_message, discord_message.message.content, config);
    }

    public async messageDirectCreate(discord_message: DiscordMessage): Promise<void> {
        return this.message(discord_message, discord_message.message.content);
    }

    public async message(discord_message: DiscordMessage, content: string, config?: any): Promise<void> {
        return this.execute_command(discord_message);
    }

    private async execute_command(discord_message: DiscordMessage) : Promise<void> {
        const content = discord_message.message.content // Take the message content
            .replace('<@' + client_id + '>', '') // Remove any mentions of the bot
            .trim(); // Remove any leading or trailing whitespace

        if (!content.startsWith('!')) return;

        const command = content.split(' ')[0].toLowerCase();
        const args = content.split(' ').slice(1);
        switch (command) {
            case '!help':
                await dmAuthor(discord_message.message, readResponse('./plugins/org.xalior.commands/responses/help.md'), '🤖');
                break;
            case "!ping":
                await discord_message.message.reply('pong!');
                break;
            case "!uptime":
                const elapsedTime = new Date().getTime() - startup_time.getTime();
                await discord_message.message.reply(`Uptime: ${formatDuration(elapsedTime)}`);
                break;
            case "!version":
                await discord_message.message.reply(`${botName()} - version ${packageJson.version}
More Details: ${packageJson.homepage}
Bugs: ${packageJson.bugs.url}`);
                break;
            case "!register":
                console.log(discord_message.message.author.id);
                let discord_user = await this.getDiscordUser(discord_message.message.author.id);

                // Part 1, the discord user exists...
                if(discord_user?.claim_id) {

                    // Tell user they already did that, in a private DM, and confirm we've acted on this message
                    await dmAuthor(discord_message.message, `You are already registered, visit https://${env.HOSTNAME}/me to see your account.`, "🔒");
                    return;
                }
                const verification:Verification = {
                    verification_id: uuidv4(),
                    discord_id: discord_message.message.author.id,
                }

                // Store the verification code, but only for 15minutes - this should give enough time to join NBN if not a member already
                await Verifications.upsert(verification.verification_id, verification, 15 * 60);

                // Tell user, in DM, the secret link to complete registration, and confirm we've acted on this message
                await dmAuthor(discord_message.message, `Visit https://${env.HOSTNAME}/u/${verification.verification_id} to complete your registration.`, "🔓");
                break;
        }
    }
}
