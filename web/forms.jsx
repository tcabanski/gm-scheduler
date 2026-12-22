import { useState } from 'react';
import { Badge, Check, Field, Form, hasClockTransition, RequiredMarker, Task, today, zones } from './common.jsx';

const metadata = [
  ['name', 'Campaign name', 120],
  ['shortName', 'Short name', 32],
  ['system', 'Game system', 100],
  ['gmId', 'GM Discord ID', 20],
  ['gmName', 'GM Discord handle', 100],
];
const statusLabels = { setup: 'Setup (not published)', active: 'Active', paused: 'Paused', ended: 'Archived' };
const ruleKeys = [
  'effective',
  'firstDate',
  'localTime',
  'timezone',
  'duration',
  'pattern',
  'ordinal',
  'honorsDst',
];
const pick = (form, keys) => Object.fromEntries(keys.map((key) => [key, form.get(key)]));
function ruleData(form, creating) {
  const r = pick(form, ruleKeys);
  return {
    ...r,
    effective: creating ? r.firstDate : r.effective,
    duration: Number(r.duration),
    honorsDst: form.has('honorsDst'),
    ordinal: r.pattern === 'monthly' ? Number(r.ordinal) : null,
  };
}
function RuleFields({ rule, creating }) {
  const [pattern, setPattern] = useState(rule?.pattern ?? 'weekly');
  const [timezone, setTimezone] = useState(rule?.timezone ?? 'America/Chicago');
  const [firstDate, setFirstDate] = useState(() => rule?.firstDate ?? today(timezone));
  const [honorsDst, setHonorsDst] = useState(rule?.honorsDst ?? true);
  const canAdjustDst = hasClockTransition(firstDate, timezone.trim());
  return (
    <div className="fields">
      {!creating && (
        <Field
          label="Change starts"
          name="effective"
          type="date"
          aria-describedby="rule-dates-help"
          required
          defaultValue={rule?.effective}
        />
      )}
      <Field
        label="First session date"
        name="firstDate"
        type="date"
        aria-describedby="rule-dates-help"
        required
        value={firstDate}
        onChange={(e) => setFirstDate(e.target.value)}
      />
      <Field
        label="Starting time"
        name="localTime"
        type="time"
        required
        defaultValue={rule?.localTime ?? '18:00'}
      />
      <Field
        label="Campaign timezone"
        name="timezone"
        list="iana-zones"
        required
        value={timezone}
        onChange={(e) => setTimezone(e.target.value)}
      />
      <Field
        label="Duration (minutes)"
        name="duration"
        type="number"
        min="1"
        max="1440"
        required
        defaultValue={rule?.duration ?? 180}
      />
      <Field label="Repeats">
        <select name="pattern" required value={pattern} onChange={(e) => setPattern(e.target.value)}>
          {['weekly', 'biweekly', 'monthly', 'manual'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </Field>
      <div hidden={pattern !== 'monthly'}>
        <Field label="Weekday in month">
          <select name="ordinal" required={pattern === 'monthly'} disabled={pattern !== 'monthly'} defaultValue={rule?.ordinal ?? 1}>
            {['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Last'].map((v, i) => (
              <option key={v} value={i === 5 ? -1 : i + 1}>
                {v}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div>
        <Check
          label="DST"
          name="honorsDst"
          aria-describedby="dst-help"
          disabled={!canAdjustDst}
          checked={Boolean(canAdjustDst && honorsDst)}
          onChange={(e) => setHonorsDst(e.target.checked)}
        />
        <p id="dst-help" className="quiet">
          Checked: keep the same local start time when clocks change. Unchecked: keep the same UTC start time, so local time may shift.
          {canAdjustDst === false && ' This timezone has no clock changes in the 12 months from the first session date.'}
          {canAdjustDst === null && ' Enter a valid campaign timezone and first session date to check for clock changes.'}
        </p>
      </div>
    </div>
  );
}
const modes = { off: 'Off', full: 'Full processing', 'recording-cleanup-only': 'Recording cleanup only' };
const flags = ['updateNextTitle', 'updateNextTeaser', 'prepDelivery', 'notesDelivery', 'foundryPosting'];
const channels = [
  ['schedulingChannelId', 'Scheduling channel ID'],
  ['notesChannelId', 'Notes channel ID'],
  ['recordingChannelId', 'Recording channel ID'],
];
const settingFields = [
  'mode', 'obsidianFolder', 'guildId', ...channels.map(([key]) => key),
  'foundryWorld', 'titlePrefix', 'fixedTeaser',
];

function Section({ title, children, open }) {
  return (
    <details className="panel" open={open}>
      <summary>{title}</summary>
      {children}
    </details>
  );
}

export function CampaignForm({ campaign, save, api, bot }) {
  const gm = campaign?.cast.find((row) => row.isGm && !row.retired);
  const s = campaign?.settings ?? {};
  const creating = !campaign;
  const archived = campaign?.status === 'ended';
  const [saving, setSaving] = useState(false);
  async function persist(data) {
    setSaving(true);
    try {
      return await save(data);
    } finally {
      setSaving(false);
    }
  }
  const changeStatus = (next) => {
    if (!gm) throw new Error('Assign and save a current GM in Campaign information before changing status.');
    return persist({
      ...Object.fromEntries(metadata.map(([key]) => [key, key === 'gmName' ? gm.discordName : campaign[key]])),
      description: campaign.description,
      status: next,
    });
  };
  const initial = campaign?.status === 'setup' && !campaign.latest;
  const canChangeNumber = creating || campaign.canChangeStartNumber;
  const rule = campaign?.rules?.[0];
  const [revise, setRevise] = useState(false);
  const [status, setStatus] = useState(campaign?.status ?? 'setup');
  const [mode, setMode] = useState(s.mode ?? 'off');
  const [guild, setGuild] = useState(s.guildId ?? '');
  const [suggestions, setSuggestions] = useState(null);
  const [nextTeaser, setNextTeaser] = useState(s.updateNextTeaser ?? false);
  const [foundry, setFoundry] = useState(s.foundryPosting ?? false);
  const full = mode === 'full';

  return (
    <fieldset className="configure-fields" disabled={saving}>
      {!creating && <section className="panel campaign-status-panel">
        <div className="section-head"><h3>Campaign status</h3><Badge status={archived ? 'Archived' : campaign.status} /></div>
        <p>{{ setup: 'Not published. Check the schedule and integrations before activating.', active: 'Published. Readers can see the schedule.', paused: 'Unpublished. Still on the internal schedule, with no new processing.', ended: 'Closed permanently. Past sessions are retained.' }[campaign.status]}</p>
        {!archived && <Task key={campaign.status} success="Campaign status updated.">
          {(run, busy) => <div className="actions">
            {campaign.status !== 'active' && <button type="button" className="primary" disabled={busy} onClick={() => {
              const verb = campaign.status === 'paused' ? 'Resume' : 'Activate';
              if (confirm(`${verb} ${campaign.name}? This publishes the schedule. Unsaved settings will not be included.`)) run(() => changeStatus('active'));
            }}>{campaign.status === 'paused' ? 'Resume campaign' : 'Activate campaign'}</button>}
            {campaign.status !== 'paused' && <button type="button" disabled={busy} onClick={() => {
              if (confirm(`Pause ${campaign.name}? This unpublishes the schedule and stops new processing. Unsaved settings will not be included.`)) run(() => changeStatus('paused'));
            }}>Pause campaign</button>}
          </div>}
        </Task>}
        {saving && <p role="status">Saving changes…</p>}
      </section>}
      <Form
      className="campaign-form"
      label={creating ? 'Create campaign' : 'Save campaign'}
      onSave={async (form, fields) => {
        // Disabled settings still belong to the campaign and retain their draft values.
        const settings = Object.fromEntries([
          ...settingFields.map((key) => [key, fields.namedItem(key).value]),
          ...flags.map((key) => [key, fields.namedItem(key).checked]),
        ]);
        const startNumber = Number(form.get('startNumber'));
        const result = await persist({
          ...pick(form, [...metadata.map(([key]) => key), 'description']),
          status: creating ? status : campaign.status,
          ...(canChangeNumber && startNumber !== campaign?.startNumber ? { startNumber } : {}),
          ...(creating || (revise && !archived) ? { rule: ruleData(form, creating) } : {}),
          ...(creating || Object.entries(settings).some(([key, value]) => value !== s[key]) ? { settings } : {}),
        });
        if (result !== false) setRevise(false);
        return result;
      }}
    >
      <small className="quiet"><RequiredMarker /> Required</small>
      <Section title="Campaign information" open>
        <div className="fields">
          {metadata.map(([key, label, maxLength]) => (
            <Field
              key={key}
              label={label}
              name={key}
              required
              maxLength={maxLength}
              pattern={key === 'gmId' ? '[0-9]{17,20}' : undefined}
              defaultValue={key === 'gmName' ? gm?.discordName : campaign?.[key]}
            />
          ))}
          {creating && <Field label="Campaign status">
            <select name="status" value={status} onChange={(e) => setStatus(e.target.value)}>
              {['setup', 'active'].map((v) => <option key={v} value={v}>{statusLabels[v]}</option>)}
            </select>
          </Field>}
        </div>
        <Field
          label="Title prefix"
          name="titlePrefix"
          maxLength={160}
          defaultValue={s.titlePrefix}
          aria-describedby="title-prefix-help"
        />
        <p id="title-prefix-help" className="quiet">Optional. Goes before the campaign name in external headings.</p>
        <Field label="Description">
          <textarea name="description" maxLength={5000} rows={3} defaultValue={campaign?.description} />
        </Field>
        <Field
          label="Obsidian campaign folder"
          name="obsidianFolder"
          maxLength={500}
          required={full}
          pattern={String.raw`(?!\s*\.{1,2}\s*$)${full ? String.raw`(?=.*\S)` : ''}[^\/\\:\x00]*`}
          defaultValue={s.obsidianFolder}
          aria-describedby="obsidian-help"
        />
        <p id="obsidian-help" className="quiet">
          Enter the exact folder name under RPG/Campaigns, for example <strong>5 Friday - The Silver Lantern</strong>.
          Required for full processing.
        </p>
      </Section>
      <Section title="Scheduling" open={creating}>
        <p className="quiet">You can set up the schedule without connecting any integrations.</p>
        <Field
          label="Starting session number"
          name="startNumber"
          type="number"
          min="0"
          max="1000000"
          required
          disabled={!canChangeNumber}
          defaultValue={campaign?.startNumber ?? 0}
        />
        {!canChangeNumber && <p className="quiet">The starting number is locked to protect session history.</p>}
        {campaign && (
          <>
            <ul className="rule-list">
              {campaign.rules?.map((r) => (
                <li key={r.id}>
                  <strong>{r.effective}</strong> · {r.pattern}
                  {r.ordinal != null && ` (${r.ordinal === -1 ? 'last' : r.ordinal})`} · first session{' '}
                  {r.firstDate} {r.localTime} · {r.timezone} ·{' '}
                  {r.honorsDst ? 'same local time' : 'fixed UTC'} · {r.duration} min
                </li>
              ))}
            </ul>
            {!archived && (
              <Check label="Change recurrence" name="revise" checked={revise} onChange={(e) => setRevise(e.target.checked)} />
            )}
          </>
        )}
        {!archived && (
          <fieldset disabled={!creating && !revise} hidden={!creating && !revise}>
            <p id="rule-dates-help" className="quiet">
              {creating ? 'The first session sets the weekday for repeats. Use the campaign timezone.' : (
                <>
                  <strong>Change starts</strong> is the day {initial ? 'the schedule begins' : 'the old schedule stops applying'}.
                  {' '}<strong>First session date</strong> sets the first game on the new schedule.
                  {' '}Use the same date unless you want a break. Both dates use the campaign timezone.
                </>
              )}
            </p>
            <RuleFields
              creating={creating}
              rule={initial ? rule : { ...rule, effective: undefined, firstDate: undefined }}
            />
          </fieldset>
        )}
      </Section>
      <Section title="Discord">
        <p className="quiet">Optional. Enter your Discord server and channel IDs to route messages.</p>
        <div className="fields">
          <Field
            label="Discord server ID"
            name="guildId"
            value={guild}
            pattern="[0-9]{17,20}"
            onChange={(e) => setGuild(e.target.value)}
          />
          {channels.map(([key, label]) => (
            <Field
              key={key}
              label={label}
              name={key}
              pattern="[0-9]{17,20}"
              list="discord-channels"
              defaultValue={s[key]}
              onChange={key === 'recordingChannelId' ? (e) => { e.target.value = e.target.value.trim(); } : undefined}
            />
          ))}
        </div>
        <datalist id="discord-channels">
          {suggestions?.guild === guild && suggestions.rows.map((row) => (
            <option key={row.id} value={row.id}>{row.name}</option>
          ))}
        </datalist>
        {bot && (
          <Task key={guild}>
            {(run, busy) => (
              <button
                type="button"
                disabled={busy || !/^\d{17,20}$/.test(guild)}
                onClick={() => run(async () => {
                  setSuggestions({ guild, rows: await api(`/admin/discord-channels/${guild}`) });
                })}
              >
                Load channel suggestions
              </button>
            )}
          </Task>
        )}
      </Section>
      <Section title="RPG processing">
        <p className="quiet">These settings guide external tools; the scheduler does not process recordings or send posts.</p>
        <Field label="Processing mode">
          <select name="mode" value={mode} onChange={(e) => setMode(e.target.value)}>
            {Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </Field>
        <fieldset className="fields">
          <Check label="Update next title" name="updateNextTitle" checked={s.updateNextTitle} />
          <Check label="Update next teaser" name="updateNextTeaser" checked={nextTeaser} onChange={(e) => setNextTeaser(e.target.checked)} />
        </fieldset>
        {!full && <p className="quiet">Prep and notes delivery are available with full processing.</p>}
        <fieldset className="fields" disabled={!full}>
          <Check label="Prep delivery" name="prepDelivery" checked={s.prepDelivery} />
          <Check label="Notes delivery" name="notesDelivery" checked={s.notesDelivery} />
        </fieldset>
      </Section>
      <Section title="Foundry">
        <Check label="Foundry posting" name="foundryPosting" checked={foundry} onChange={(e) => setFoundry(e.target.checked)} />
        <Field
          label="Foundry world ID"
          name="foundryWorld"
          maxLength={300}
          required={foundry}
          pattern={foundry ? String.raw`.*\S.*` : undefined}
          defaultValue={s.foundryWorld}
          aria-describedby="foundry-world-help"
        />
        <p id="foundry-world-help" className="quiet">Use the internal ID (e.g. bloodlords), not the display name. Required when posting is enabled.</p>
      </Section>
      <Section title="Advanced options">
        <Field label="Fixed teaser">
          <textarea name="fixedTeaser" maxLength={4000} disabled={!nextTeaser} defaultValue={s.fixedTeaser} />
        </Field>
      </Section>
      </Form>
      {!creating && !archived && <section className="archive-zone panel">
        <h3>Archive campaign</h3>
        <p className="quiet">Keep past sessions. Stop extending the schedule. This cannot be undone.</p>
        <Task success="Campaign archived.">
          {(run, busy) => <button type="button" className="danger" disabled={busy} onClick={() => {
            if (confirm(`Archive ${campaign.name} permanently? This cannot be undone. Unsaved settings will not be included.`)) run(() => changeStatus('ended'));
          }}>Archive campaign…</button>}
        </Task>
      </section>}
    </fieldset>
  );
}
const types = ['Familiar', 'Animal Companion', 'Eidolon', 'Other'];
export function CastForm({ row, save }) {
  const [companions, set] = useState((row?.companions ?? []).map((c, i) => ({ ...c, key: i })));
  const discordIdHelp = `cast-discord-id-help-${row?.id ?? 'new'}`;
  function update(key, patch) {
    set((rows) => rows.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }
  return (
    <Form
      label={row ? 'Save cast member' : 'Add player'}
      onSave={(f) =>
        save({
          ...pick(f, ['realName', 'characterName']),
          ...(row?.isGm
            ? {}
            : {
                discordName: f.get('discordName'),
                discordId: f.get('discordId') || null,
                companions: companions.map(({ type, name }) => ({ type, name })),
                ...(row ? { retired: f.has('retired') } : {}),
              }),
        })
      }
    >
      <div className="fields">
        {!row?.isGm && (
          <Field
            label="Exact Discord username"
            name="discordName"
            maxLength={100}
            required
            defaultValue={row?.discordName}
          />
        )}
        {!row?.isGm && (
          <div>
            <Field
              label="Discord user ID (optional)"
              name="discordId"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              pattern="[0-9]{17,20}"
              title="Enter 17–20 digits"
              defaultValue={row?.discordId ?? ''}
              aria-describedby={discordIdHelp}
            />
            <p id={discordIdHelp} className="quiet">
              Required for attendance and login. In Discord, enable Developer Mode, then use Copy User ID on the player’s profile (17–20 digits). Clear to unlink.
            </p>
          </div>
        )}
        <Field
          label="Real name"
          name="realName"
          maxLength={120}
          required={row?.isGm}
          defaultValue={row?.realName}
          placeholder="Defaults to Discord handle"
        />
        <Field
          label="Character name"
          name="characterName"
          required
          readOnly={row?.isGm}
          maxLength={120}
          defaultValue={row?.characterName}
        />
        {row && !row.isGm && (
          <Check label="Retired (keep history)" name="retired" checked={row.retired} />
        )}
      </div>
      {!row?.isGm && (
        <>
          {companions.map((c) => (
            <div className="companion" key={c.key}>
              <Field label="Companion type">
                <select required value={c.type} onChange={(e) => update(c.key, { type: e.target.value })}>
                  {types.map((type) => (
                    <option key={type}>{type}</option>
                  ))}
                </select>
              </Field>
              <Field
                label="Companion name"
                required
                maxLength={120}
                value={c.name}
                onChange={(e) => update(c.key, { name: e.target.value })}
              />
              <button
                type="button"
                onClick={() => set((rows) => rows.filter((r) => r.key !== c.key))}
                aria-label={`Remove ${c.name || 'companion'}`}
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={companions.length >= 30}
            onClick={() =>
              set((rows) => [
                ...rows,
                { key: Math.max(-1, ...rows.map((r) => r.key)) + 1, type: 'Familiar', name: '' },
              ])
            }
          >
            Add companion
          </button>
        </>
      )}
    </Form>
  );
}
export function CastList({ rows, editable, save }) {
  return (
    <div className="stack">
      {rows.map((row) => (
        <article className="card cast" key={row.id}>
          <h3>
            {row.realName} {row.isGm && <Badge status="GM" />} {row.retired && <Badge status="retired" />}
          </h3>
          <p className="quiet">
            @{row.discordName}
            {row.characterName && ` · ${row.characterName}`}
          </p>
          {row.companions.length > 0 && (
            <ul>
              {row.companions.map((c, i) => (
                <li key={i}>
                  {c.name} <small>· {c.type}</small>
                </li>
              ))}
            </ul>
          )}
          {editable && !(row.isGm && row.retired) && (
            <details>
              <summary>Edit {row.isGm ? 'GM details' : 'player'}</summary>
              <CastForm row={row} save={(data) => save(`/cast/${row.id}`, 'PATCH', data)} />
            </details>
          )}
        </article>
      ))}
      {editable && (
        <details className="panel">
          <summary>Add a player</summary>
          <CastForm save={(data) => save('/cast', 'POST', data)} />
        </details>
      )}
    </div>
  );
}
export function ZoneList() {
  return (
    <datalist id="iana-zones">
      {zones.map((zone) => (
        <option key={zone} value={zone} />
      ))}
    </datalist>
  );
}
