import { useState } from 'react';
import { Badge, Check, Field, Form, Task, today, zones } from './common.jsx';

const metadata = [
  ['name', 'Campaign name', 120],
  ['shortName', 'Short name', 32],
  ['system', 'Game system', 100],
  ['gmId', 'GM Discord ID', 20],
  ['gmName', 'GM Discord handle', 100],
];
const statuses = ['setup', 'active', 'paused', 'ended'];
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
  return (
    <div className="fields">
      {!creating && (
        <Field
          label="Effective from (campaign date)"
          name="effective"
          type="date"
          required
          defaultValue={rule?.effective}
        />
      )}
      <Field
        label="First local date (anchors weekday)"
        name="firstDate"
        type="date"
        required
        defaultValue={rule?.firstDate ?? today('America/Chicago')}
      />
      <Field
        label="Campaign wall time"
        name="localTime"
        type="time"
        required
        defaultValue={rule?.localTime ?? '19:00'}
      />
      <Field
        label="Campaign IANA timezone"
        name="timezone"
        list="iana-zones"
        required
        defaultValue={rule?.timezone ?? 'America/Chicago'}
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
        <select name="pattern" value={pattern} onChange={(e) => setPattern(e.target.value)}>
          {['weekly', 'biweekly', 'monthly', 'manual'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </Field>
      {pattern === 'monthly' && (
        <Field label="Weekday in month">
          <select name="ordinal" defaultValue={rule?.ordinal ?? 1}>
            {['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Last'].map((v, i) => (
              <option key={v} value={i === 5 ? -1 : i + 1}>
                {v}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Check
        label="Honors US DST (keep campaign wall time)"
        name="honorsDst"
        checked={rule?.honorsDst ?? true}
      />
    </div>
  );
}
export function CampaignForm({ campaign, save }) {
  const gm = campaign?.cast.find((row) => row.isGm && !row.retired);
  return (
    <Form
      label={campaign ? 'Save campaign' : 'Create campaign'}
      onSave={(form) => {
        const data = pick(form, [...metadata.map(([key]) => key), 'description']);
        if (!campaign)
          return save({ ...data, startNumber: Number(form.get('startNumber')), rule: ruleData(form, true) });
        if (
          form.get('status') === 'ended' &&
          campaign.status !== 'ended' &&
          !confirm('Archive this campaign permanently?')
        )
          return;
        return save({ ...data, status: form.get('status') });
      }}
    >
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
        {campaign ? (
          <Field label="Campaign status">
            <select name="status" defaultValue={campaign.status}>
              {statuses
                .filter((s) =>
                  campaign.status === 'ended' ? s === 'ended' : s !== 'setup' || campaign.status === 'setup',
                )
                .map((s) => (
                  <option key={s}>{s}</option>
                ))}
            </select>
          </Field>
        ) : (
          <Field
            label="Starting session number"
            name="startNumber"
            type="number"
            min="0"
            max="1000000"
            required
            defaultValue="0"
          />
        )}
      </div>
      <Field label="Description">
        <textarea name="description" maxLength={5000} rows={3} defaultValue={campaign?.description} />
      </Field>
      {!campaign && (
        <>
          <h3>Initial recurrence</h3>
          <RuleFields creating />
        </>
      )}
    </Form>
  );
}
export function RecurrenceForm({ campaign, save }) {
  const r = campaign.rules[0];
  return (
    <>
      <p className="quiet">
        Dates and times here use the campaign zone. Individual sessions are edited in your own zone.
      </p>
      <ul className="rule-list">
        {campaign.rules.map((rule) => (
          <li key={rule.id}>
            <strong>{rule.effective}</strong> · {rule.pattern}
            {rule.ordinal != null && ` (${rule.ordinal === -1 ? 'last' : rule.ordinal})`} · anchor{' '}
            {rule.firstDate} {rule.localTime} · {rule.timezone} ·{' '}
            {rule.honorsDst ? 'wall clock' : 'fixed UTC'} · {rule.duration} min
          </li>
        ))}
      </ul>
      <Form label="Save recurrence" onSave={(f) => save(ruleData(f, false))}>
        <RuleFields
          rule={campaign.status === 'setup' ? r : { ...r, effective: undefined, firstDate: undefined }}
        />
      </Form>
    </>
  );
}
const flags = [
  ['updateNextTitle', 'Update next title'],
  ['updateNextTeaser', 'Update next teaser'],
  ['foundryPosting', 'Foundry posting'],
  ['prepDelivery', 'Prep delivery'],
  ['notesDelivery', 'Notes delivery'],
];
const integration = [
  ['titlePrefix', 'Title prefix', 160],
  ['obsidianFolder', 'Exact Obsidian folder', 500],
  ['driveFolder', 'Drive folder override', 500],
  ['foundryServer', 'Foundry server reference', 300],
  ['foundryWorld', 'Foundry world', 300],
];
const channels = [
  ['schedulingChannelId', 'Scheduling channel ID'],
  ['notesChannelId', 'Notes channel ID'],
  ['recordingChannelId', 'Recording channel ID'],
];
export function IntegrationForm({ settings: s, save, api, bot }) {
  const [guild, setGuild] = useState(s.guildId);
  const [options, setOptions] = useState([]);
  return (
    <Form
      onSave={(form) =>
        save({
          ...pick(form, [
            'mode',
            'fixedTeaser',
            'guildId',
            ...integration.map(([k]) => k),
            ...channels.map(([k]) => k),
          ]),
          ...Object.fromEntries(flags.map(([k]) => [k, form.has(k)])),
        })
      }
    >
      <p className="quiet">
        These settings guide external clients. This app does not run transcription, post messages, or deliver
        files.
      </p>
      <div className="fields">
        <Field label="Processing mode">
          <select name="mode" defaultValue={s.mode}>
            {['off', 'full', 'recording-cleanup-only'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </Field>
        {integration.map(([k, label, maxLength]) => (
          <Field key={k} label={label} name={k} maxLength={maxLength} defaultValue={s[k]} />
        ))}
      </div>
      <Field label="Fixed teaser">
        <textarea name="fixedTeaser" maxLength={4000} defaultValue={s.fixedTeaser} />
      </Field>
      <div className="fields">
        {flags.map(([k, label]) => (
          <Check key={k} name={k} label={label} checked={s[k]} />
        ))}
      </div>
      <h3>Discord routing</h3>
      <div className="fields">
        <Field
          label="Discord guild ID"
          name="guildId"
          value={guild}
          pattern="[0-9]{17,20}"
          onChange={(e) => {
            setGuild(e.target.value);
            setOptions([]);
          }}
        />
        {channels.map(([k, label]) => (
          <Field
            key={k}
            label={label}
            name={k}
            pattern="[0-9]{17,20}"
            list="discord-channels"
            defaultValue={s[k]}
          />
        ))}
      </div>
      <datalist id="discord-channels">
        {options.map((row) => (
          <option key={row.id} value={row.id}>
            {row.name}
          </option>
        ))}
      </datalist>
      {bot && (
        <Task>
          {(run, busy) => (
            <button
              type="button"
              disabled={busy || !/^\d{17,20}$/.test(guild)}
              onClick={() => run(async () => setOptions(await api(`/admin/discord-channels/${guild}`)))}
            >
              Load channel suggestions
            </button>
          )}
        </Task>
      )}
    </Form>
  );
}
const types = ['Familiar', 'Animal Companion', 'Eidolon', 'Other'];
export function CastForm({ row, save }) {
  const [companions, set] = useState((row?.companions ?? []).map((c, i) => ({ ...c, key: i })));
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
          <Check label="Retired (keep in roster history)" name="retired" checked={row.retired} />
        )}
      </div>
      {!row?.isGm && (
        <>
          {companions.map((c) => (
            <div className="companion" key={c.key}>
              <Field label="Companion type">
                <select value={c.type} onChange={(e) => update(c.key, { type: e.target.value })}>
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
