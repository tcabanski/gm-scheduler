import { useEffect, useId, useRef, useState } from 'react';
import { Badge, Check, Field, Form, PageNav, State, Task, useLoad, utc, wall, when } from './common.jsx';
import { CampaignForm, CastList } from './forms.jsx';

function RestoreDialog({ zone, load, restore, close }) {
  const dialog = useRef(null);
  const heading = useId();
  const [attempt, setAttempt] = useState(0);
  const state = useLoad(async () => ({ attempt, preview: await load() }), [attempt]);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(null);
  const preview = state.value?.attempt === attempt ? state.value.preview : null;
  const stale = failure?.status === 409;
  useEffect(() => { dialog.current.showModal(); }, []);

  async function submit() {
    setSaving(true);
    setFailure(null);
    try {
      await restore(preview.revision);
      dialog.current?.close();
    } catch (error) {
      setFailure(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} className="restore-dialog panel" aria-labelledby={heading} onClose={close}
      onCancel={(event) => { if (saving) event.preventDefault(); }}>
      <h2 id={heading}>Restore session</h2>
      {state.loading && <p role="status">Loading restore preview…</p>}
      {preview && !stale && (
        <>
          <p><strong>Session {preview.number}{preview.title && `: ${preview.title}`}</strong></p>
          <p>Restore to <time dateTime={preview.startsAt}>{when(preview.startsAt, zone, 'full')}</time> ({zone}).</p>
          {preview.from && <p>Currently scheduled for <time dateTime={preview.from}>{when(preview.from, zone, 'full')}</time>.</p>}
          {preview.hasTeaser && <p>The teaser moves with it.</p>}
          {preview.shifted > 0 && <p>{preview.shifted} other numbered {preview.shifted === 1 ? 'session moves' : 'sessions move'} earlier.</p>}
        </>
      )}
      {(state.error || failure) && <p role="alert" className="error">
        {(state.error || failure).message}{stale && ' Refresh the preview before restoring.'}
      </p>}
      <div className="actions">
        <button autoFocus disabled={saving} onClick={() => dialog.current.close()}>Cancel</button>
        {state.error || stale ? (
          <button onClick={() => { setFailure(null); setAttempt(attempt + 1); }}>Refresh preview</button>
        ) : (
          <button className="primary" disabled={!preview || saving} onClick={submit}>
            {saving ? 'Restoring…' : 'Restore session'}
          </button>
        )}
      </div>
    </dialog>
  );
}

function Session({ row, zone, save, loadRestore, editable, selected }) {
  const [restoring, setRestoring] = useState(false);
  const local = wall(row.startsAt, zone);
  return (
    <article
      className={`card session ${row.skipped ? 'skipped' : ''}${selected ? ' session-selected' : ''}`}
      ref={selected}
      tabIndex={selected ? -1 : undefined}
      aria-describedby={selected ? 'calendar-selection' : undefined}
    >
      {selected && <p className="eyebrow" id="calendar-selection">Selected from calendar</p>}
      <div className="session-top">
        <p className="eyebrow">
          {row.skipped ? 'Skipped' : `Session ${row.number}`}
          {!row.skipped && row.extra && ' · Extra'}
        </p>
        <time dateTime={row.startsAt}>
          {when(row.startsAt, zone, 'full')}{!row.skipped && ` · ${row.duration} min`}
        </time>
        {row.skipped && row.canSkip && (
          <button className="subtle" onClick={() => setRestoring(true)}>Restore session</button>
        )}
      </div>
      {!row.skipped && <h3>{row.content?.title || 'Untitled session'}</h3>}
      {!row.skipped && row.content?.teaser && <p className="prose">{row.content.teaser}</p>}
      {editable && !row.skipped && (
        <details>
          <summary>Edit title or teaser</summary>
          <Form
            onSave={(f) => {
              const data = Object.fromEntries(
                ['title', 'teaser']
                  .filter((key) => f.get(key) !== (row.content?.[key] ?? ''))
                  .map((key) => [key, f.get(key)]),
              );
              if (Object.keys(data).length) return save(`/content/${row.number}`, 'PATCH', data);
            }}
          >
            <Field
              label={`Title${row.content?.titleManual ? ' (manual)' : ''}`}
              name="title"
              maxLength={160}
              defaultValue={row.content?.title}
            />
            <Field label={`Teaser${row.content?.teaserManual ? ' (manual)' : ''}`}>
              <textarea name="teaser" maxLength={4000} defaultValue={row.content?.teaser} />
            </Field>
          </Form>
        </details>
      )}
      {row.canEditSlot && !row.skipped && (
        <details>
          <summary>Edit time or duration</summary>
          <Form
            onSave={(f) => {
              const data = {};
              if (f.get('time') !== local.slice(11))
                data.startsAt = utc(`${local.slice(0, 10)}T${f.get('time')}`, zone);
              if (Number(f.get('duration')) !== row.duration) data.duration = Number(f.get('duration'));
              if (Object.keys(data).length) return save(`/slots/${row.id}`, 'PATCH', data);
            }}
          >
            <small>Timezone: {zone}</small>
            <div className="fields">
              <Field
                label="Time"
                name="time"
                type="time"
                required
                defaultValue={local.slice(11)}
              />
              <Field
                label="Duration (minutes)"
                name="duration"
                type="number"
                min="1"
                max="1440"
                required
                defaultValue={row.duration}
              />
            </div>
          </Form>
        </details>
      )}
      {row.canSkip && !row.skipped && (
        <Task>
          {(run, busy) => (
            <button
              className="subtle"
              disabled={busy}
              onClick={() => {
                if (confirm('Skip this session and shift future session numbers?'))
                  run(() => save(`/slots/${row.id}/skip`, 'PUT', { skipped: true }));
              }}
            >
              Skip session
            </button>
          )}
        </Task>
      )}
      {restoring && (
        <RestoreDialog zone={zone} close={() => setRestoring(false)}
          load={() => loadRestore(row.id)}
          restore={(revision) => save(`/slots/${row.id}/skip`, 'PUT', { skipped: false, revision })} />
      )}
    </article>
  );
}
function Browse({ type, path, api, version, session, shown }) {
  const [offset, setOffset] = useState(type === 'upcoming' ? 4 : 0);
  const size = 12;
  const state = useLoad(
    () => api(`${path}/slots?type=${type}&offset=${offset}&limit=${size}${type === 'upcoming' ? '&inline=true' : ''}`),
    [path, type, version, offset],
  );
  return (
    <State state={state}>
      {({ rows, more }) => {
        const visible = rows.filter(({ id }) => !shown.has(id));
        return (
          <>
            <div className="stack">
              {visible.length ? visible.map((row) => session(row)) : (
                <p className="quiet">{rows.length ? 'These dates are already shown above.' : 'No sessions on this page.'}</p>
              )}
            </div>
            <div className="actions">
              <button
                disabled={offset <= (type === 'upcoming' ? 4 : 0)}
                onClick={() => setOffset(offset - size)}
              >
                Previous
              </button>
              <button disabled={!more} onClick={() => setOffset(offset + size)}>
                Next page
              </button>
            </div>
          </>
        );
      }}
    </State>
  );
}
const events = {
  'campaign.created': 'Campaign created',
  'campaign.updated': 'Campaign updated',
  'rule.saved': 'Recurrence saved',
  'slot.added': 'Extra slot added',
  'slot.updated': 'Slot updated',
  'slot.skipped': 'Slot skipped',
  'slot.restored': 'Slot restored',
  'cast.added': 'Player added',
  'cast.updated': 'Cast updated',
  'content.edited': 'Content edited',
  'content.automated': 'Content updated by workflow',
  'settings.saved': 'Integration settings saved',
  'processing.retry': 'Processing retry requested',
  'processing.started': 'Processing started',
  'processing.result': 'Processing result received',
  'processing.claimed': 'Processing retry claimed',
};
function AuditList({ api, path, version, zone }) {
  const [offset, set] = useState(0);
  const size = 15;
  const state = useLoad(() => api(`${path}/audit?offset=${offset}&limit=${size}`), [path, version, offset]);
  return (
    <State state={state}>
      {({ rows, more }) => (
        <>
          <ol className="timeline">
            {rows.map((row) => (
              <li key={row.id}>
                <strong>{events[row.action] ?? row.action}</strong>{' '}
                <time dateTime={row.at}>{when(row.at, zone)}</time>
                <small>Actor: {row.actor}</small>
                {Object.keys(row.detail).length > 0 && (
                  <details>
                    <summary>Event details</summary>
                    <dl>
                      {Object.entries(row.detail).map(([k, v]) => (
                        <div key={k}>
                          <dt>{k}</dt>
                          <dd>
                            {/startsAt$/i.test(k)
                              ? when(v, zone)
                              : typeof v === 'object'
                                ? JSON.stringify(v)
                                : String(v)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </li>
            ))}
          </ol>
          <PageNav offset={offset} more={more} size={size} set={set} />
        </>
      )}
    </State>
  );
}
function FocusedSchedule({ focus, target, zone, scheduleUrl, session, version }) {
  const selected = useRef(null);
  useEffect(() => {
    selected.current.focus({ preventScroll: true });
  }, [version]);
  useEffect(() => {
    selected.current.scrollIntoView({ block: 'center' });
  }, []);
  const heading = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: zone });
  return (
    <section className="stack">
      <div className="section-head">
        <h2>Sessions around {heading.format(new Date(target.startsAt))}</h2>
        <small>{zone}</small>
      </div>
      <div className="actions">
        <button disabled={focus.earlier == null} onClick={() => location.replace(scheduleUrl(focus.earlier))}>Earlier sessions</button>
        <button disabled={focus.later == null} onClick={() => location.replace(scheduleUrl(focus.later))}>Later sessions</button>
        <button onClick={() => location.replace(scheduleUrl())}>Return to current schedule</button>
      </div>
      {focus.rows.map((row) => session(row, row.id === target.id ? selected : undefined))}
    </section>
  );
}

export function Campaign({ id, me, api, origin }) {
  const path = `/campaigns/${id}`;
  const [c, setCampaign] = useState(null);
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState('Schedule');
  const [browse, setBrowse] = useState('');
  const around = new URLSearchParams(location.search).get('around');
  // Keep Back one step from the original calendar week while browsing adjacent dates.
  const scheduleUrl = (slot) => {
    const query = new URLSearchParams(slot ? { around: slot, ...origin } : origin);
    return query.size ? `${path}?${query}` : path;
  };
  const detailPath = around === null ? path : `${path}?${new URLSearchParams({ around })}`;
  const state = useLoad(() => api(detailPath), [detailPath]);
  const zone = me.timezone;
  const save = async (suffix, method, data) => {
    await api(`${path}${suffix}`, method, data);
    setCampaign(await api(detailPath));
    setVersion((v) => v + 1);
  };
  return (
    <State state={state}>
      {(initial) => {
        const campaign = c ?? initial;
        const editable = campaign.status !== 'ended';
        const gm = campaign.cast.find((row) => row.isGm && !row.retired);
        const focus = around === null ? null : campaign.focus;
        const target = focus?.rows?.find((row) => row.id === around);
        const upcoming = campaign.upcoming ?? campaign.next;
        const session = (row, selected) => (
          <Session key={`${row.id}-${version}`} row={row} zone={zone} save={save} editable={editable} selected={selected}
            loadRestore={(slot) => api(`${path}/slots/${slot}/restore-preview`)} />
        );
        return (
          <>
            <a className="back" href="/">
              ← All campaigns
            </a>
            <header className="hero">
              <p className="eyebrow">
                {campaign.shortName} / {campaign.system}
              </p>
              <h1>{campaign.name}</h1>
              <div className="actions">
                <Badge status={campaign.status} />
                <span className="quiet">GM · {gm?.discordName}</span>
              </div>
              {campaign.description && <p className="prose">{campaign.description}</p>}
            </header>
            <nav className="tabbar" aria-label="Campaign sections">
              {['Schedule', 'Cast', ...(me.admin ? ['Audit', 'Configure'] : [])].map((v) => (
                <button key={v} aria-pressed={tab === v} onClick={() => setTab(v)}>
                  {v}
                </button>
              ))}
            </nav>
            {tab === 'Schedule' && (
              <div className="stack">
                {target ? (
                  <FocusedSchedule focus={focus} target={target} zone={zone} scheduleUrl={scheduleUrl} session={session} version={version} />
                ) : (
                  <>
                    {around !== null && (
                      <p role="status" className="panel">The selected session is no longer available. Showing the current schedule.</p>
                    )}
                    <section>
                      <h2>Latest started</h2>
                      {campaign.latest ? (
                        session(campaign.latest)
                      ) : (
                        <p className="quiet">No session has started.</p>
                      )}
                    </section>
                    <section>
                      <div className="section-head">
                        <h2>Upcoming sessions</h2>
                        <small>{zone}</small>
                      </div>
                      <div className="stack">
                        {upcoming.length ? (
                          upcoming.map((row) => session(row))
                        ) : (
                          <p className="quiet">No upcoming sessions.</p>
                        )}
                      </div>
                    </section>
                    <div className="actions">
                      {[
                        ['upcoming', 'Browse further'],
                        ['started', 'Past sessions'],
                        ['skipped', 'Skipped slots'],
                      ].map(([key, label]) => (
                        <button
                          key={key}
                          aria-pressed={browse === key}
                          onClick={() => setBrowse(browse === key ? '' : key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {browse && (
                      <Browse
                        key={browse}
                        type={browse}
                        path={path}
                        api={api}
                        version={version}
                        session={session}
                        shown={new Set([campaign.latest?.id, ...upcoming.map((row) => row.id)])}
                      />
                    )}
                  </>
                )}
                {editable && (
                  <details className="panel">
                    <summary>Add an extra session date</summary>
                    <Form
                      label="Add slot"
                      onSave={(f) =>
                        save('/slots', 'POST', {
                          startsAt: utc(f.get('startsAt'), zone),
                          duration: Number(f.get('duration')),
                          sessionZero: f.has('sessionZero'),
                        })
                      }
                    >
                      <small>Timezone: {zone}</small>
                      <div className="fields">
                        <Field
                          label="Date and time"
                          name="startsAt"
                          type="datetime-local"
                          required
                        />
                        <Field
                          label="Duration (minutes)"
                          name="duration"
                          type="number"
                          min="1"
                          max="1440"
                          required
                          defaultValue="180"
                        />
                        {campaign.startNumber === 1 && (
                          <Check label="Session 0 (before the first session)" name="sessionZero" />
                        )}
                      </div>
                    </Form>
                  </details>
                )}
              </div>
            )}
            {tab === 'Cast' && (
              <section>
                <h2>Cast & companions</h2>
                <CastList key={version} rows={campaign.cast} editable={editable} save={save} />
              </section>
            )}
            {me.admin && tab === 'Audit' && (
              <section>
                <h2>Audit trail</h2>
                <AuditList api={api} path={path} version={version} zone={zone} />
              </section>
            )}
            {tab === 'Configure' && me.admin && (
              <section>
                <h2>Campaign settings</h2>
                <p className="quiet id">Permanent ID: {id}</p>
                <CampaignForm
                  campaign={campaign}
                  save={(data) => save('', 'PATCH', data)}
                  api={api}
                  bot={me.botLookup}
                />
              </section>
            )}
          </>
        );
      }}
    </State>
  );
}
