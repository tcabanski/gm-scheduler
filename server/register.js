import { pathToFileURL } from 'node:url';

const date = { type: 3, name: 'date', description: 'Choose a future session date', autocomplete: true };
export const commands = [
  { type: 1, name: 'out', description: 'Mark yourself unavailable for a session', options: [date,
    { type: 3, name: 'reason', description: 'Optional reason (shared with the campaign unless private)', max_length: 180 },
    { type: 5, name: 'private', description: 'Only share with GM and scheduler admins' },
  ] },
  { type: 1, name: 'in', description: 'Mark yourself available again', options: [date] },
];

export async function register(env, request = fetch) {
  const { DISCORD_GUILD_ID: guild, DISCORD_CLIENT_ID: client, DISCORD_BOT_TOKEN: token } = env;
  if (!/^\d{17,20}$/.test(guild ?? '') || !/^\d{17,20}$/.test(client ?? '') || !token?.trim())
    throw new Error('Set DISCORD_GUILD_ID, DISCORD_CLIENT_ID and DISCORD_BOT_TOKEN');
  for (const command of commands) {
    const response = await request(`https://discord.com/api/v10/applications/${client}/guilds/${guild}/commands`, {
      method: 'POST', headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(command), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Registration failed for /${command.name} (HTTP ${response.status})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await register(process.env);
    console.log('Guild scheduling commands registered.');
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
