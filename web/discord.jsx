import { useRef, useState } from 'react';
import { Badge, Check, Field, Form, State, Task, useLoad, when } from './common.jsx';

function RetryLoad({ state, retry, children }) {
  return <><State state={state}>{children}</State>{state.error && <button onClick={retry}>Try again</button>}</>;
}

function DMPreference({ initial, api }) {
  const [preference, set] = useState(initial);
  const { enabled, failed, configured } = preference;
  const status = useRef(null);
  async function save(enabled) {
    set(await api('/notifications', 'POST', { enabled }));
    status.current?.focus({ preventScroll: true });
  }
  return <>
    <p ref={status} tabIndex={-1} role="status">Attendance DMs: <strong>{failed ? 'Delivery failed' : !enabled ? 'Off' : configured ? 'On' : 'Unavailable'}</strong></p>
    {!configured && <p className="quiet">Discord delivery is not configured.</p>}
    {failed && <p className="error" role="alert">Discord could not deliver a DM. Allow direct messages from the bot's server, then retry.</p>}
    <Task success="">{(run, busy) => <div className="actions">
      {(!enabled || failed) && <button disabled={busy || !configured} onClick={() => run(() => save(true))}>{busy ? 'Updating…' : failed ? 'Retry test DM' : 'Enable & send test DM'}</button>}
      {(enabled || failed) && <button disabled={busy} onClick={() => run(() => save(false))}>Disable DMs</button>}
    </div>}</Task>
  </>;
}

export function Notifications({ api }) {
  const [attempt, retry] = useState(0);
  const state = useLoad(() => api('/notifications'), [attempt]);
  return <section className="notification-settings">
    <h3>Discord notifications</h3>
    <p className="quiet">Get attendance updates for games you GM. Optional and off by default; enabling sends a test DM.</p>
    <RetryLoad state={state} retry={() => retry(v => v + 1)}>
      {initial => <DMPreference initial={initial} api={api} />}
    </RetryLoad>
  </section>;
}

function GuildForm({ guild, save }) {
  return <Form label={guild ? 'Save guild settings' : 'Add guild'} onSave={data => save({
    guildId: data.get('guildId'), channelId: data.get('channelId'),
    timezone: data.get('timezone').trim(), hour: Number(data.get('hour')),
  })}>
    <div className="fields">
      <Field label="Discord guild ID" name="guildId" defaultValue={guild?.guildId} readOnly={!!guild} required pattern="[0-9]{17,20}" />
      <Field label="Weekly announcement channel ID" name="channelId" defaultValue={guild?.channelId} required pattern="[0-9]{17,20}" />
      <Field label="Guild timezone" name="timezone" list="iana-zones" defaultValue={guild?.timezone ?? 'America/Chicago'} required />
      <Field label="Monday hour (0–23)" name="hour" type="number" min="0" max="23" defaultValue={guild?.hour ?? 15} required />
    </div>
  </Form>;
}

function GuildSettings({ initial, api }) {
  const [guilds, setGuilds] = useState(initial);
  const [version, reset] = useState(0);
  const [added, setAdded] = useState('');
  async function save(data) {
    const saved = await api('/admin/discord', 'PUT', data);
    setGuilds(rows => [...rows.filter(row => row.guildId !== saved.guildId), saved].sort((a, b) => a.guildId.localeCompare(b.guildId)));
  }
  return <div className="stack">
    {!guilds.length && <p className="panel">No Discord guilds configured yet.</p>}
    {guilds.map(guild => <section key={guild.guildId} className="panel">
      <h2>Guild {guild.guildId}</h2>
      <GuildForm guild={guild} save={save} />
    </section>)}
    <section className="panel">
      <h2>Add a guild</h2>
      {added && <p className="success" role="status">Guild {added} added.</p>}
      <GuildForm key={version} save={async data => {
        if (guilds.some(guild => guild.guildId === data.guildId)) throw new Error('This guild already exists. Edit its settings above.');
        await save(data);
        setAdded(data.guildId);
        reset(v => v + 1);
      }} />
    </section>
  </div>;
}

export function DiscordSettings({ api }) {
  const [attempt, retry] = useState(0);
  const state = useLoad(() => api('/admin/discord'), [attempt]);
  const [campaignAttempt, retryCampaigns] = useState(0);
  const campaigns = useLoad(() => api('/campaigns'), [campaignAttempt]);
  return <>
    <header className="hero">
      <p className="eyebrow">Superadmin / Discord</p>
      <h1>Discord scheduling</h1>
      <p>Set each guild's Monday announcement channel and local posting time.</p>
      <p className="quiet">The 24-hour and 1-hour session reminders go to both the guild's upcoming games channel (the weekly announcement channel below) and the respective campaign's scheduling channel.</p>
    </header>
    <RetryLoad state={state} retry={() => retry(v => v + 1)}>
      {initial => <GuildSettings initial={initial} api={api} />}
    </RetryLoad>
    <section className="panel campaign-channel-settings">
      <h2>Campaign scheduling channels</h2>
      <p className="quiet">Configure the Discord channel for each campaign.</p>
      <RetryLoad state={campaigns} retry={() => retryCampaigns(v => v + 1)}>
        {rows => rows.length ? <ul className="campaign-channel-list">{rows.map(c => <li key={c.id}>
          <span>{c.name}</span>
          <a className="button" href={`/campaigns/${c.id}?tab=configure`} aria-label={`Configure ${c.name}`}>Configure</a>
        </li>)}</ul> : <p className="quiet">No campaigns yet.</p>}
      </RetryLoad>
    </section>
  </>;
}

function AbsenceEditor({ row, castId, change, busy }) {
  const absence = row.out.find(item => item.castId === castId);
  return <div className="absence-editor">
    <p role="status">{row.gm ? 'Selected player' : 'Your attendance'}: <strong>{absence ? 'Out' : 'In'}</strong></p>
    {absence && <Task success="">{(run, pending) => <div className="actions">
      <button className="primary" disabled={busy || pending} onClick={() => run(() => change({ out: false }))}>Mark in</button>
    </div>}</Task>}
    {(!absence || !row.gm) && <details className="panel">
      <summary>{absence ? 'Edit absence' : 'Mark out'}</summary>
      <Form label={absence ? 'Save absence' : 'Confirm out'} success="" onSave={async data => {
        const result = await change({ out: true, reason: data.get('reason').trim(), private: row.gm || data.has('private'), ...(absence && { edit: true }) });
        return result.changed;
      }}>
        <Field label="Reason (optional)"><textarea name="reason" maxLength={180} defaultValue={absence?.reason ?? ''} /></Field>
        {!row.gm && <Check label="Only share with GM and scheduler admins" name="private" checked={absence?.private ?? false} />}
        <p className="quiet">{row.gm ? 'Reasons you enter are visible only to the player, assigned GM and scheduler admins.' : 'Reasons are shared with the group by default.'} Marking out does not skip the session.</p>
      </Form>
    </details>}
  </div>;
}

function AttendanceRow({ row, zone, api, update, admin }) {
  const [selected, select] = useState(row.players[0]?.castId ?? '');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const feedback = useRef(null);
  const [readError, setReadError] = useState('');
  const [notice, setNotice] = useState('');
  const [version, refresh] = useState(0);
  const castId = row.gm ? (row.players.some(player => player.castId === selected) ? selected : row.players[0]?.castId) : row.castId;
  async function reload() {
    try {
      const rows = await api('/attendance');
      update(row.slotId, rows.find(item => item.slotId === row.slotId));
      refresh(v => v + 1);
      setReadError('');
    } catch (error) {
      setReadError(`Attendance was saved, but the latest schedule could not be loaded: ${error.message}`);
    }
  }
  async function change(data) {
    if (locked.current || readError) throw new Error('Refresh attendance before making another change.');
    locked.current = true;
    setBusy(true);
    setNotice('');
    try {
      const result = await api(`/attendance/${encodeURIComponent(row.slotId)}`, 'PUT', { ...data, ...(row.gm && { castId }) });
      setNotice(result.changed ? 'Attendance saved.' : 'Attendance unchanged.');
      await reload();
      feedback.current?.focus({ preventScroll: true });
      return result;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return <article className="panel attendance-row" aria-label={`${row.campaignName} · ${when(row.startsAt, zone)}`}>
    <div className="section-head">
      <h2>{row.campaignName}</h2>
      <Badge status={row.gm ? admin ? 'Superadmin' : 'GM' : 'Player'} />
    </div>
    <p><time dateTime={row.startsAt}>{when(row.startsAt, zone, 'full')}</time></p>
    <div className="section-head">
      <strong>{row.skipped ? 'Skipped session' : row.number == null ? 'Unnumbered session' : `Session ${row.number}`}{row.title && ` · ${row.title}`}</strong>
      <span className="attendance-count">{row.count}/{row.total} {row.skipped ? 'available' : 'expected'}</span>
    </div>
    {row.skipped && <p className="quiet">This date is skipped. Attendance does not restore it.</p>}
    {row.out.length ? <ul className="attendance-absences">
      {row.out.map(item => {
        const canReadReason = !item.private || row.gm || item.castId === row.castId;
        return <li key={item.castId}>
          <strong>{item.name}</strong> · Out{canReadReason && item.private && ' · Private reason (player, GM and scheduler admins)'}
          {canReadReason && item.reason && <p className="prose">{item.reason}</p>}
        </li>;
      })}
    </ul> : <p className="quiet">No absences recorded.</p>}
    {row.gm && <a className="button" href={`/campaigns/${encodeURIComponent(row.campaignId)}?${new URLSearchParams({ around: row.slotId })}`}>{row.skipped ? 'Open session to restore' : 'Open session to skip or edit'}</a>}
    <div ref={feedback} tabIndex={-1}>
      {notice && <p className="success" role="status">{notice}</p>}
      {readError && <><p className="error" role="alert">{readError}</p><button disabled={busy} onClick={async () => { setBusy(true); await reload(); setBusy(false); }}>Retry refresh</button></>}
    </div>
    <fieldset disabled={busy || !!readError}>
      {row.gm && row.players.length > 0 && <Field label="Manage player attendance"><select value={castId} onChange={event => select(event.target.value)}>
        {row.players.map(player => <option key={player.castId} value={player.castId}>{player.name}{row.out.some(item => item.castId === player.castId) ? ' · Out' : ' · In'}</option>)}
      </select></Field>}
      {castId && <AbsenceEditor key={`${castId}-${version}`} {...{ row, castId, change, busy }} />}
    </fieldset>
  </article>;
}

function AttendanceRows({ initial, api, me }) {
  const [rows, setRows] = useState(initial);
  const campaign = new URLSearchParams(location.search).get('campaign');
  const visible = campaign ? rows.filter(row => row.campaignId === campaign) : rows;
  const update = (id, fresh) => setRows(current => current.flatMap(row => row.slotId === id ? fresh ? [fresh] : [] : [row]));
  const admin = me.admin && !me.playerOnly;
  if (!visible.length) return <p className="panel">No upcoming sessions for {admin ? 'active' : 'your assigned'} campaigns.</p>;
  return <div className="stack">
    {[...visible].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)).map(row => <AttendanceRow key={row.slotId} row={me.playerOnly ? { ...row, gm: false } : row} zone={me.timezone} api={api} update={update} admin={admin} />)}
  </div>;
}

export function Attendance({ api, me }) {
  const [attempt, retry] = useState(0);
  const state = useLoad(() => api('/attendance'), [attempt, me.timezone]);
  return <>
    <header className="hero">
      <h1>{me.playerOnly ? 'Your schedule' : 'Attendance'}</h1>
      <p className="quiet">Upcoming sessions · {me.timezone}</p>
      <p>{me.playerOnly ? 'Let your group know when you cannot attend.' : me.admin ? 'Manage attendance for all active campaigns.' : 'Manage attendance for games you run or play in.'}</p>
      {new URLSearchParams(location.search).has('campaign') && <a className="button" href="/attendance">Show all {me.admin && !me.playerOnly ? 'active' : 'assigned'} campaigns</a>}
    </header>
    <RetryLoad state={state} retry={() => retry(v => v + 1)}>
      {initial => <AttendanceRows initial={initial} api={api} me={me} />}
    </RetryLoad>
  </>;
}
