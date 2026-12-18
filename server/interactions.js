import { createPublicKey, verify } from 'node:crypto';
import { attendance, change } from './attendance.js';
import { campaignTx, discordDecision } from './campaigns.js';
import { HttpError } from './input.js';

const snowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const slotId = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
const reject = message => { throw new HttpError(400, message); };
const privateReply = (content, components = [], type = 4) => ({
  type, data: { content, ...(type === 4 ? { flags: 64 } : {}), allowed_mentions: { parse: [] }, components },
});
const choices = rows => ({ type: 8, data: { choices: rows } });
const button = (label, custom_id, style = 2) => ({ type: 2, label, custom_id, style });
const row = (...components) => ({ type: 1, components });
const text = value => String(value ?? '').replace(/[\\`*_~|<>@#\[\]]/g, '\\$&').replace(/[\r\n]/g, ' ');
const dateLabel = slot => `${slot.date}${slot.extra ? ' (extra)' : ''}${slot.skipped ? ' (skipped)' : ''}`;
const dateTime = slot => `${dateLabel(slot)} · <t:${Math.floor(slot.startsAt.getTime() / 1000)}:f>`;
const choiceLabel = (slot, next) => {
  const timeZone = slot.timezone;
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(slot.startsAt);
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short' }).format(slot.startsAt);
  return `${slot.skipped ? 'Skipped · ' : slot.id === next ? 'Next · ' : ''}${weekday} ${slot.date} · ${time}${slot.extra ? ' · extra' : ''}`;
};
const headcount = (slot, state) => `${state.count} of ${state.total} ${slot.skipped ? 'available · skipped' : 'expected'}`;
const outNames = state => {
  const names = state.out.map(a => text(a.name)).join(', ');
  // ponytail: bound the confirmation to Discord's message limit; the web attendance view has the full list.
  return `Out: ${names.length > 1000 ? `${names.slice(0, 1000)}… (see web attendance for full list)` : names || 'None'}`;
};
const stillSkipped = slot => slot.skipped ? '\nThe game is still skipped.' : '';
const future = (slot, now) => slot && !slot.cancelled && slot.startsAt > now;
const route = c => c.settings?.guildId && c.settings?.schedulingChannelId;
const matches = (c, guild, channel) => c.status === 'active' && route(c) &&
  c.settings.guildId === guild && c.settings.schedulingChannelId === channel;
const routed = (db, guild, channel) => db.campaign.findMany({ where: {
  status: 'active', AND: [
    { settings: { path: ['guildId'], equals: guild } },
    { settings: { path: ['schedulingChannelId'], equals: channel } },
  ],
}, take: 2 });

async function receipt(tx, interaction) {
  if (!snowflake(interaction.id)) reject('Invalid interaction ID.');
  const { count } = await tx.discordReceipt.createMany({ data: [{ id: interaction.id }], skipDuplicates: true });
  return count === 1;
}
const duplicate = () => privateReply('This request was already handled.');

async function dates(tx, c, member, command, now) {
  const slots = await tx.slot.findMany({ where: {
    campaignId: c.id, cancelled: false, startsAt: { gt: now },
  }, orderBy: [{ startsAt: 'asc' }, { date: 'asc' }] });
  if (command === 'out') return slots;
  const absences = await tx.absence.findMany({ where: { castId: member.id, slotId: { in: slots.map(s => s.id) } } });
  const ids = new Set(absences.map(a => a.slotId));
  return slots.filter(s => ids.has(s.id));
}

function chooser(slots, page = 0) {
  if (!slots.length) return privateReply('You have no outstanding future absences.');
  if (!Number.isSafeInteger(page) || page < 0 || page * 25 >= slots.length) reject('This list has changed. Run /in again.');
  const options = slots.slice(page * 25, (page + 1) * 25).map(s => ({ label: dateLabel(s), value: s.id }));
  const components = [row({ type: 3, custom_id: 'in-choose', placeholder: 'Choose a date', options })];
  const nav = [];
  if (page) nav.push(button('Previous', `in-page:${page - 1}`));
  if ((page + 1) * 25 < slots.length) nav.push(button('Next', `in-page:${page + 1}`));
  if (nav.length) components.push(row(...nav));
  return privateReply('Which session are you back in for?', components);
}

function reasonModal(slot, existing) {
  return { type: 9, data: {
    custom_id: `${existing ? 'edit-submit' : 'out-submit'}:${slot.id}`, title: existing ? 'Edit absence reason' : 'Mark yourself out',
    components: [
      { type: 18, label: 'Reason (optional)', description: 'Shared with the campaign by default. Select the option below to share privately.', component: {
        type: 4, custom_id: 'reason', style: 2, required: false, max_length: 180,
        ...(existing?.reason ? { value: existing.reason } : {}),
      } },
      { type: 18, label: 'Only share with GM and scheduler admins', component: { type: 23, custom_id: 'private', default: Boolean(existing?.private) } },
    ],
  } };
}

function modalValues(data) {
  const fields = Array.isArray(data.components) ? data.components.map(c => c?.type === 18 ? c.component : null) : [];
  const reason = fields.find(c => c?.type === 4 && c.custom_id === 'reason')?.value ?? '';
  const privacy = fields.find(c => c?.type === 23 && c.custom_id === 'private');
  if (fields.length !== 2 || typeof reason !== 'string' || reason.length > 180 || typeof privacy?.value !== 'boolean') reject('Invalid reason or privacy setting.');
  return { reason, private: privacy.value };
}

async function updateAttendance(tx, c, slot, actor, interaction, patch) {
  if (!await receipt(tx, interaction)) return duplicate();
  const changed = await change(tx, c, slot, actor, patch);
  const message = patch.edit ? (changed ? 'Reason updated for' : 'Reason unchanged for') : patch.out
    ? (changed ? 'You are marked out for' : 'You are already out for') : (changed ? 'You are back in for' : 'You are already in for');
  const state = await attendance(tx, c, slot);
  return privateReply(`${message} ${dateTime(slot)}.\n${headcount(slot, state)}\n${outNames(state)}${stillSkipped(slot)}`, patch.out ? [row(button('Undo (back in)', `back:${slot.id}`, 1))] : []);
}

function manage(c, slot, state, gm, member, config, page = 0) {
  if (!gm) {
    const own = state.out.find(a => a.castId === member.id);
    const controls = own ? [button("I'm Back In", `back:${slot.id}`, 1), button('Edit reason', `edit:${slot.id}`)]
      : [button("I'm Out", `out:${slot.id}`, 1)];
    return privateReply(`${dateTime(slot)}\n**${own ? 'You are out' : 'You are in'}** · ${headcount(slot, state)}\n${outNames(state)}${own?.reason ? `\nYour reason: ${text(own.reason)}${own.private ? ' (GM and scheduler admins only)' : ''}` : ''}`, [row(...controls)]);
  }
  // ponytail: paginate live state rather than persist private snapshots or exceed Discord's 2,000-char limit.
  const lines = state.out.map(a => `• ${text(a.name)}${a.reason ? `: ${text(a.reason)}` : ''}${a.private ? ' (GM and scheduler admins only)' : ''}`);
  const pages = [''];
  for (const line of lines) {
    if (pages.at(-1).length + line.length > 1400) pages.push('');
    pages[pages.length - 1] += `${line}\n`;
  }
  if (!Number.isSafeInteger(page) || page < 0 || page >= pages.length) reject('Attendance has changed. Open Manage Attendance again.');
  const action = slot.skipped ? 'restore' : 'skip';
  const controls = [button(slot.skipped ? 'Restore session' : 'Skip session', `${action}:${slot.id}`, slot.skipped ? 1 : 4),
    { type: 2, style: 5, label: 'View session', url: `${config.origin}/campaigns/${encodeURIComponent(c.id)}?around=${encodeURIComponent(slot.id)}` }];
  if (page) controls.push(button('Previous', `manage:${slot.id}:${page - 1}`));
  if (page + 1 < pages.length) controls.push(button('Next', `manage:${slot.id}:${page + 1}`));
  return privateReply(`${dateTime(slot)}\n**${headcount(slot, state)}**\n${pages[page] || 'No absences.'}${pages.length > 1 ? `\nPage ${page + 1}/${pages.length}` : ''}`, [row(...controls)]);
}

async function command(tx, c, member, gm, actor, i, now) {
  const data = i.data;
  if (gm || !['out', 'in'].includes(data.name)) reject('Only linked players can use /out or /in here.');
  const options = data.options ?? [];
  const allowed = data.name === 'out' ? ['date', 'reason', 'private'] : ['date'];
  if (!Array.isArray(options) || options.some(o => !allowed.includes(o?.name)) || new Set(options.map(o => o.name)).size !== options.length)
    reject('Invalid command options.');
  const date = options.find(o => o.name === 'date');
  const slots = await dates(tx, c, member, data.name, now);
  if (i.type === 4) {
    if (!date?.focused || typeof date.value !== 'string') return choices([]);
    const query = date.value.trim().toLowerCase();
    const next = (data.name === 'out' ? slots : await dates(tx, c, member, 'out', now)).find(s => !s.skipped)?.id;
    return choices(slots.map(s => ({ name: choiceLabel(s, next), value: s.date })).filter(s => s.name.toLowerCase().includes(query)).slice(0, 25));
  }
  const reasonOption = options.find(o => o.name === 'reason');
  const privateOption = options.find(o => o.name === 'private');
  const reason = reasonOption ? reasonOption.value : '';
  const privacy = privateOption ? privateOption.value : false;
  if (typeof reason !== 'string' || reason.length > 180 || typeof privacy !== 'boolean') reject('Invalid reason or privacy setting.');
  if (date && typeof date.value !== 'string') reject('Choose a valid session date.');
  if (!date && data.name === 'in' && slots.length !== 1) return chooser(slots);
  const slot = date ? slots.find(s => s.date === date.value.trim()) : slots.find(s => data.name === 'in' || !s.skipped);
  if (!slot) reject(data.name === 'out' ? 'No matching future session.' : 'No outstanding absence for that future date.');
  return updateAttendance(tx, c, slot, actor, i, { out: data.name === 'out', reason, private: privacy });
}

async function component(tx, c, member, gm, actor, i, now, config) {
  const data = i.data;
  const [action, id, arg, ...rest] = data.custom_id.split(':');
  if (i.type === 3 && !gm && action === 'in-page' && !arg && /^\d+$/.test(id ?? '')) return chooser(await dates(tx, c, member, 'in', now), Number(id));
  const target = action === 'in-choose' && i.type === 3 && id === undefined && data.values?.length === 1 ? data.values[0] : id;
  if (action === 'in-choose' && (i.type !== 3 || id !== undefined)) reject('Invalid attendance control.');
  if (rest.length || !slotId(target)) reject('Invalid attendance control.');
  const slot = await tx.slot.findUnique({ where: { id: target } });
  if (!future(slot, now) || slot.campaignId !== c.id) reject('This session is no longer available.');
  if (i.type === 5) {
    if (gm || arg || !['out-submit', 'edit-submit'].includes(action)) reject('Invalid attendance form.');
    return updateAttendance(tx, c, slot, actor, i, { out: true, edit: action === 'edit-submit', ...modalValues(data) });
  }
  if (action === 'manage') {
    if (arg !== undefined && (!gm || !/^\d+$/.test(arg))) reject('Invalid attendance control.');
    return manage(c, slot, await attendance(tx, c, slot), gm, member, config, arg === undefined ? 0 : Number(arg));
  }
  if (gm) {
    if (action === 'cancel' && !arg) return privateReply(`No change made for ${dateTime(slot)}.`, [], 7);
    if (['skip', 'restore'].includes(action) && !arg) {
      const { revision, summary } = await discordDecision(tx, c, slot, actor, action, undefined, config.admins);
      if (!/^[\w-]{1,20}$/.test(revision)) throw new Error('Invalid decision revision');
      const state = await attendance(tx, c, slot);
      return privateReply(`**${action === 'skip' ? 'Skip' : 'Restore'} session ${dateTime(slot)}?**\n${text(summary).slice(0, 800)}\n${headcount(slot, state)}\n${outNames(state)}`, [row(
        button(action === 'skip' ? 'Skip session' : 'Restore session', `confirm-${action}:${slot.id}:${revision}`, action === 'skip' ? 4 : 1), button('Cancel', `cancel:${slot.id}`),
        { type: 2, style: 5, label: 'View session', url: `${config.origin}/campaigns/${encodeURIComponent(c.id)}?around=${encodeURIComponent(slot.id)}` },
      )]);
    }
    if (['confirm-skip', 'confirm-restore'].includes(action) && /^[\w-]{1,20}$/.test(arg ?? '')) {
      if (!await receipt(tx, i)) return duplicate();
      const decision = action.slice(8);
      const { movement } = await discordDecision(tx, c, slot, actor, decision, undefined, config.admins);
      await discordDecision(tx, c, slot, actor, decision, arg, config.admins);
      const current = await tx.slot.findUnique({ where: { id: slot.id } });
      const state = await attendance(tx, c, current);
      return privateReply(`${current.skipped ? `Skipped session ${slot.number}` : `Restored session ${current.number}`} for ${dateTime(current)}.\n${headcount(current, state)}\n${outNames(state)}\n${text(movement)}`, [], 7);
    }
    reject('This control is not available to the GM.');
  }
  if (arg) reject('Invalid attendance control.');
  if (action === 'back' || action === 'in-choose') return updateAttendance(tx, c, slot, actor, i, { out: false });
  if (action === 'out' || action === 'edit') {
    const existing = await tx.absence.findUnique({ where: { slotId_castId: { slotId: slot.id, castId: member.id } } });
    if (action === 'edit' && existing) return reasonModal(slot, existing);
    if (action === 'out' && !existing) return reasonModal(slot);
    reject('Attendance has changed. Open Manage Attendance again.');
  }
  reject('This attendance control is not available to you.');
}

async function dispatch(db, config, i) {
  const dm = i.guild_id === undefined;
  const actor = dm ? i.user?.id : i.member?.user?.id;
  if (!snowflake(actor)) reject('A linked Discord account is required.');
  if (dm && i.type === 3 && i.data?.custom_id === 'dm:off') {
    return db.$transaction(async tx => {
      if (!await receipt(tx, i)) return duplicate();
      await tx.discordPreference.upsert({ where: { accountId: actor }, create: { accountId: actor, enabled: false }, update: { enabled: false, failed: false } });
      return privateReply('Scheduling DMs are disabled.');
    }, { maxWait: 300, timeout: 2000 });
  }
  let guild = i.guild_id;
  let channel = i.channel_id ?? i.channel?.id;
  if (i.channel_id && i.channel?.id && i.channel_id !== i.channel.id) reject('Invalid interaction channel.');
  if (dm) {
    const id = typeof i.data?.custom_id === 'string' ? i.data.custom_id.split(':')[1] : undefined;
    if (i.type !== 3 || !slotId(id)) reject('Use this command in the campaign scheduling channel.');
    const slot = await db.slot.findUnique({ where: { id }, include: { campaign: true } });
    if (!slot || slot.campaign.gmId !== actor) reject('Only the assigned GM can use this DM control.');
    guild = slot.campaign.settings?.guildId;
    channel = slot.campaign.settings?.schedulingChannelId;
  }
  if (!snowflake(guild) || !snowflake(channel)) reject('No active campaign is configured for this channel.');
  if (await db.discordGuild.findFirst({ where: { channelId: channel } })) reject('Use the campaign scheduling channel, not a global channel.');
  const campaigns = await routed(db, guild, channel);
  if (campaigns.length !== 1) reject('No unique active campaign is configured for this channel.');
  // Discord requires an initial response within three seconds. Bound campaign lock/transaction waits.
  const quickDb = { $transaction: (work, options) => db.$transaction(work, { ...options, maxWait: 300, timeout: 2000 }) };
  return campaignTx(quickDb, campaigns[0].id, c => matches(c, guild, channel), async (tx, c, now) => {
    if (await tx.discordGuild.findFirst({ where: { channelId: channel } })) reject('Use the campaign scheduling channel, not a global channel.');
    if ((await routed(tx, guild, channel)).length !== 1) reject('No unique active campaign is configured for this channel.');
    const gm = c.gmId === actor;
    if (dm && !gm) reject('Only the assigned GM can use this DM control.');
    const control = (i.type === 3 || i.type === 5) && typeof i.data?.custom_id === 'string' && i.data.custom_id.length <= 100;
    const action = control ? i.data.custom_id.split(':')[0] : '';
    if (control && i.type === 3 && (gm || config.admins?.has(actor)) &&
        ['manage', 'skip', 'restore', 'confirm-skip', 'confirm-restore', 'cancel'].includes(action)) {
      return component(tx, c, null, true, actor, i, now, config);
    }
    const members = await tx.castMember.findMany({ where: { campaignId: c.id, retired: false, discordId: actor } });
    if (members.length !== 1 || members[0].isGm !== gm) reject('A unique active linked cast member is required.');
    if (i.type === 2 || i.type === 4) return command(tx, c, members[0], gm, actor, i, now);
    if (control) return component(tx, c, members[0], gm, actor, i, now, config);
    reject('Unsupported interaction.');
  });
}

export function mountInteractions(app, db, config) {
  let key;
  if (typeof config.publicKey === 'string' && /^[\da-f]{64}$/i.test(config.publicKey)) {
    key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(config.publicKey, 'hex')]), format: 'der', type: 'spki' });
  }
  app.post('/discord/interactions', async (req, res) => {
    const signature = req.headers['x-signature-ed25519'];
    const stamp = req.headers['x-signature-timestamp'];
    if (!key || !config.botToken || !snowflake(config.clientId) || typeof signature !== 'string' || !/^[\da-f]{128}$/i.test(signature) ||
        typeof stamp !== 'string' || !/^\d{10}$/.test(stamp) || Math.abs(Date.now() - Number(stamp) * 1000) > 300000) return res.sendStatus(401);
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 65536) return res.sendStatus(413);
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    if (!verify(null, Buffer.concat([Buffer.from(stamp), body]), key, Buffer.from(signature, 'hex'))) return res.sendStatus(401);
    let i;
    try { i = JSON.parse(body); } catch { return res.sendStatus(400); }
    if (!i || i.application_id !== config.clientId) return res.sendStatus(401);
    if (i.type === 1) return res.json({ type: 1 });
    try {
      return res.json(await dispatch(db, config, i));
    } catch (err) {
      // Never echo database errors or private/internal values from a failed request.
      return res.json(i.type === 4 ? choices([]) : privateReply(err instanceof HttpError ? text(err.message).slice(0, 1800) : 'Could not complete this request. Please try again.'));
    }
  });
}
