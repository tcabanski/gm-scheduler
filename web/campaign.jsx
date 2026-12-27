import { useEffect, useId, useRef, useState } from 'react';
import { Badge, Check, Field, Form, PageNav, State, useLoad, utc, wall, when } from './common.jsx';
import { CampaignForm, CastList } from './forms.jsx';
import './campaign.css';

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

function SkipDialog({ row, zone, save, close }) {
  const dialog = useRef(null);
  const heading = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current.showModal(); }, []);
  return (
    <dialog ref={dialog} className="restore-dialog panel" aria-labelledby={heading} onClose={close}
      onCancel={(event) => { if (busy) event.preventDefault(); }}>
      <h2 id={heading}>Skip session?</h2>
      <p>Skip Session {row.number}{row.content?.title && `: ${row.content.title}`} on {when(row.startsAt, zone, 'full')} ({zone}).</p>
      <p>The date stays on the schedule without a number. {row.sessionZero ? 'Session 0 text is retained for restoration; later session numbers stay unchanged.' : 'Titles and teasers follow their session numbers to later dates; later session numbers shift.'} Times and durations stay with their dates.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions">
        <button autoFocus disabled={busy} onClick={() => dialog.current.close()}>Cancel</button>
        <button className="primary" disabled={busy} onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await save(`/slots/${row.id}/skip`, 'PUT', { skipped: true });
            dialog.current?.close();
          } catch (err) { setError(err.message); }
          finally { setBusy(false); }
        }}>Skip session</button>
      </div>
    </dialog>
  );
}

function SessionEditor({ row, zone, save, drafts, updateDraft, timing = false }) {
  const key = timing ? `slot:${row.id}` : `text:${row.number}`;
  const local = wall(row.startsAt, zone);
  const base = timing ? { time: local.slice(11), duration: String(row.duration) }
    : { title: row.content?.title ?? '', teaser: row.content?.teaser ?? '' };
  const draft = drafts[key];
  const values = { ...base, ...draft?.values };
  const [reset, setReset] = useState(0);
  const stale = draft && (timing && (draft.zone !== zone || draft.date !== local.slice(0, 10)) ||
    Object.keys(draft.values).some((field) => draft.base[field] !== base[field]));
  function discard() {
    updateDraft(key, null);
    setReset((n) => n + 1);
  }
  return (
    <details className="session-editor" onChange={(event) => {
      const { name, value } = event.target;
      if (!Object.hasOwn(base, name)) return;
      const original = draft?.base ?? base;
      const next = { ...draft?.values, [name]: value };
      if (value === original[name]) delete next[name];
      updateDraft(key, Object.keys(next).length ? {
        base: original, values: next, zone: draft?.zone ?? zone,
        date: draft?.date ?? local.slice(0, 10), slot: row.id,
        label: timing ? `Timing · ${local.slice(0, 10)}` : `Session ${row.number} text`,
      } : null);
    }}>
      <summary><span>{timing ? 'Edit time or duration' : 'Edit title or teaser'}</span>{draft && <small className="draft-label"> · Resume draft</small>}</summary>
      {draft && <div className="actions">
        <small>{stale ? 'The saved values changed since this draft began. Copy your edits before discarding and starting again.' : 'Draft kept in this browser tab, including on refresh.'}</small>
        <button type="button" onClick={discard}>Discard draft</button>
      </div>}
      <Form key={reset} onSave={(f) => {
        if (stale) throw new Error('Discard the stale draft before editing the current session.');
        const data = {};
        if (timing) {
          if (f.get('time') !== base.time) data.startsAt = utc(`${local.slice(0, 10)}T${f.get('time')}`, zone);
          if (f.get('duration') !== base.duration) data.duration = Number(f.get('duration'));
        } else {
          for (const field of ['title', 'teaser']) if (f.get(field) !== base[field]) data[field] = f.get(field);
        }
        if (!Object.keys(data).length) return false;
        return save(timing ? `/slots/${row.id}` : `/content/${row.number}`, 'PATCH', data, key);
      }}>
        {timing ? <>
          <small>Timezone: {zone}</small>
          <div className="fields">
            <Field label="Time" name="time" type="time" required defaultValue={values.time} />
            <Field label="Duration (minutes)" name="duration" type="number" min="1" max="1440" required defaultValue={values.duration} />
          </div>
        </> : <>
          <Field label={`Title${row.content?.titleManual ? ' (manual)' : ''}`} name="title" maxLength={160} defaultValue={values.title} />
          <Field label={`Teaser${row.content?.teaserManual ? ' (manual)' : ''}`}>
            <textarea name="teaser" maxLength={4000} defaultValue={values.teaser} />
          </Field>
          <small>Titles and teasers follow session numbers. Editing a field stops automatic updates to it.</small>
        </>}
      </Form>
    </details>
  );
}

function Session({ row, zone, save, loadRestore, editable, selected, featured, drafts, updateDraft }) {
  const [dialog, setDialog] = useState('');
  const format = (options) => new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone }).format(new Date(row.startsAt));
  return (
    <article id={`session-${row.id}`} className={`card session ${row.skipped ? 'skipped' : ''}${selected ? ' session-selected' : ''}${featured ? ' session-featured' : ''}`}
      ref={selected} tabIndex={-1} aria-describedby={selected ? 'calendar-selection' : undefined}>
      {selected && <p className="eyebrow" id="calendar-selection">Selected from calendar</p>}
      <div className="session-ledger">
        {featured && <div className="session-stamp" aria-hidden="true">
          <span>{format({ weekday: 'short' })}</span><strong>{format({ day: 'numeric' })}</strong><small>{format({ month: 'short', year: 'numeric' })}</small>
        </div>}
        <div className="session-description">
          <p className="eyebrow">{row.skipped ? 'Skipped' : `Session ${row.number}`}{!row.skipped && row.extra && ' · Extra'}</p>
          {!row.skipped && <h3>{row.content?.title || 'Untitled session'}</h3>}
          {row.skipped && <small>No session number assigned</small>}
          <time dateTime={row.startsAt}>{when(row.startsAt, zone, 'full')}{!row.skipped && ` · ${row.duration} min`}</time>
        </div>
        {row.canSkip && <button className="subtle" onClick={() => setDialog(row.skipped ? 'restore' : 'skip')}>{row.skipped ? 'Restore session' : 'Skip session'}</button>}
      </div>
      {!row.skipped && row.content?.teaser && <p className="prose">{row.content.teaser}</p>}
      {editable && !row.skipped && <SessionEditor {...{ row, zone, save, drafts, updateDraft }} />}
      {row.canEditSlot && !row.skipped && <SessionEditor {...{ row, zone, save, drafts, updateDraft }} timing />}
      {dialog === 'skip' && <SkipDialog {...{ row, zone, save }} close={() => setDialog('')} />}
      {dialog === 'restore' && <RestoreDialog zone={zone} close={() => setDialog('')}
        load={() => loadRestore(row.id)} restore={(revision) => save(`/slots/${row.id}/skip`, 'PUT', { skipped: false, revision })} />}
    </article>
  );
}
function Browse({ type, path, api, version, session, shown }) {
  const [offset, setOffset] = useState(type === 'upcoming' ? 4 : 0);
  const [attempt, setAttempt] = useState(0);
  const size = 12;
  const state = useLoad(
    async () => ({ ...await api(`${path}/slots?type=${type}&offset=${offset}&limit=${size}${type === 'upcoming' ? '&inline=true' : ''}`), version, offset }),
    [path, type, version, offset, attempt],
  );
  if (state.error) return <div><State state={state} /><button onClick={() => setAttempt((n) => n + 1)}>Retry list</button></div>;
  if (state.value && (state.value.version !== version || state.value.offset !== offset)) return <p role="status">Consulting the ledger…</p>;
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
          {!rows.length && <p className="quiet">No audit events on this page.</p>}
          <ol className="timeline">
            {rows.map((row) => (
              <li key={row.id}>
                <strong>{events[row.action] ?? row.action}</strong>{' '}
                <time dateTime={row.at}>{when(row.at, zone)}</time>
                <small>Actor: {row.actor}{row.actingAs && ` acting as ${row.actingAs}`}</small>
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
      {session(target, selected)}
      {focus.rows.length > 1 && <>
        <h2>Nearby sessions</h2>
        {focus.rows.filter((row) => row.id !== target.id).map((row) => session(row))}
      </>}
    </section>
  );
}

export function Campaign({ id, me, api, origin }) {
  const path = `/campaigns/${id}`;
  const [c, setCampaign] = useState(null);
  const [version, setVersion] = useState(0);
  const query = new URLSearchParams(location.search);
  const [tab, setTab] = useState(me.admin && query.get('tab') === 'configure' ? 'Configure' : 'Schedule');
  const [browse, setBrowse] = useState('');
  const around = query.get('around');
  const draftKey = me.actingAs
    ? `scheduler:drafts:${me.id}:${me.actingScope}:${id}`
    : `scheduler:drafts:${me.id}:${id}`;
  const [drafts, setDrafts] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(draftKey) || '{}'); }
    catch { return {}; }
  });
  const [storageError, setStorageError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [readError, setReadError] = useState('');
  const locked = useRef(false);
  const feedback = useRef(null);
  const restoreFocus = useRef(null);
  const trigger = useRef(null);
  function updateDraft(key, value) {
    const next = { ...drafts };
    if (value) next[key] = value;
    else delete next[key];
    setDrafts(next);
    try {
      sessionStorage.setItem(draftKey, JSON.stringify(next));
      setStorageError(false);
    } catch { setStorageError(true); }
  }
  useEffect(() => {
    function guard(event) { event.preventDefault(); event.returnValue = ''; }
    if (storageError || saving) window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [storageError, saving]);
  useEffect(() => {
    if (!saving && trigger.current) {
      const row = restoreFocus.current && document.getElementById(restoreFocus.current);
      if (notice) (readError ? feedback.current : row || feedback.current)?.focus({ preventScroll: Boolean(row && !readError) });
      else if (trigger.current.isConnected) trigger.current.focus({ preventScroll: true });
      if (!readError) trigger.current = null;
    }
  }, [saving, notice, readError, version]);
  // Keep Back one step from the original calendar week while browsing adjacent dates.
  const scheduleUrl = (slot) => {
    const query = new URLSearchParams(slot ? { around: slot, ...origin } : origin);
    return query.size ? `${path}?${query}` : path;
  };
  const detailPath = around === null ? path : `${path}?${new URLSearchParams({ around })}`;
  const state = useLoad(() => api(detailPath), [detailPath]);
  const zone = me.timezone;
  async function refresh() {
    try {
      setCampaign(await api(detailPath));
      setVersion((v) => v + 1);
      setReadError('');
    } catch (error) {
      setReadError(error.message);
    }
  }
  const save = async (suffix, method, data, savedDraft) => {
    if (locked.current || readError) throw new Error('Refresh the schedule before making another change.');
    // Slot timing belongs to its date; numbered text belongs to its number. Block
    // renumbering operations until all drafts (including off-page ones) are resolved.
    if (Object.keys(drafts).some((key) => key !== savedDraft) && (suffix.endsWith('/skip') || suffix === '/slots' || data.startsAt ||
      (suffix === '' && (data.rule || data.startNumber !== undefined || data.status === 'ended')))) {
      throw new Error('Save or discard all session drafts before changing session numbers or archiving.');
    }
    locked.current = true;
    trigger.current = document.activeElement;
    restoreFocus.current = trigger.current?.closest('article.session')?.id;
    setSaving(true);
    setNotice('');
    try {
      await api(`${path}${suffix}`, method, data);
      if (savedDraft) updateDraft(savedDraft, null);
      setNotice('Changes saved.');
      await refresh();
      return true;
    } finally {
      locked.current = false;
      setSaving(false);
    }
  };
  return (
    <State state={state}>
      {(initial) => {
        const campaign = c ?? initial;
        const editable = campaign.status !== 'ended';
        const gm = campaign.cast.find((row) => row.isGm && !row.retired);
        const focus = around === null ? null : campaign.focus;
        const target = focus?.rows?.find((row) => row.id === around);
        const upcoming = editable ? (campaign.upcoming ?? campaign.next) : [];
        const next = upcoming.find((row) => !row.skipped);
        const session = (row, selected, featured = false) => (
          <Session key={`${row.id}-${version}`} row={row} zone={zone} save={save} editable={editable} selected={selected}
            featured={featured || Boolean(selected)} drafts={drafts} updateDraft={updateDraft}
            loadRestore={(slot) => api(`${path}/slots/${slot}/restore-preview`)} />
        );
        return (
          <div className="campaign-ledger">
            <header className="campaign-heading">
              <a className="back" href={me.admin && (around !== null || Object.keys(origin).length) ? `/admin/calendar?${new URLSearchParams(origin)}` : '/'}>
                ← {me.admin && (around !== null || Object.keys(origin).length) ? 'Return to calendar' : 'All campaigns'}
              </a>
              <p className="eyebrow">{campaign.shortName}</p>
              <div className="section-head"><h1>{campaign.name}</h1><Badge status={campaign.status === 'ended' ? 'Archived' : campaign.status} /></div>
              <p className="quiet">{campaign.system} · GM {gm?.discordName ?? 'Not assigned'} · {zone}</p>
              {campaign.status === 'active' && !me.playerOnly && (me.admin || gm?.discordId === me.id) && <a className="button" href={`/attendance?${new URLSearchParams({ campaign: id })}`}>Manage attendance</a>}
              {campaign.description && <p className="prose">{campaign.description}</p>}
            </header>
            <nav className="tabbar" aria-label="Campaign sections">
              {['Schedule', 'Cast', ...(me.admin ? ['Audit', 'Configure'] : [])].map((v) => (
                <button key={v} disabled={saving} aria-pressed={tab === v} onClick={() => setTab(v)}>
                  {v}
                </button>
              ))}
            </nav>
            {notice && <div className="campaign-feedback" tabIndex={-1} ref={feedback}>
              <p className="success" role="status">{notice}</p>
              {readError && <>
                <p className="error" role="alert">The change was saved, but the latest campaign could not be loaded: {readError}. Editing is unavailable until refreshed.</p>
                <button disabled={saving} onClick={async () => { setSaving(true); await refresh(); setSaving(false); }}>Retry refresh</button>
              </>}
            </div>}
            {storageError && <p role="alert" className="error">Draft storage unavailable. Keep this page open until you save your edits.</p>}
            {Object.keys(drafts).length > 0 && <details className="panel campaign-drafts">
              <summary>Session drafts ({Object.keys(drafts).length})</summary>
              <p>Resume on the session's date or number. Save or discard drafts before renumbering or archiving.</p>
              {Object.entries(drafts).map(([key, draft]) => <div key={key} className="draft-item">
                <strong>{draft.label}</strong>
                {Object.entries(draft.values).map(([field, value]) => <p className="prose" key={field}>{field}: {value}</p>)}
                {draft.slot && <a className="button" href={scheduleUrl(draft.slot)}>Find session</a>}
                <button disabled={saving || !!readError} onClick={() => { updateDraft(key, null); setVersion((v) => v + 1); }}>Discard {draft.label} draft</button>
              </div>)}
            </details>}
            <div inert={saving || !!readError}>
            {tab === 'Schedule' && (
              <div className="stack">
                {campaign.status !== 'active' && <p className="quiet">{{
                  setup: 'Not published. Check the schedule and integrations before activating.',
                  paused: 'Unpublished. The internal schedule remains available; new processing is paused.',
                  ended: 'Archived permanently. Past sessions are retained; the schedule stops extending.',
                }[campaign.status]}</p>}
                {target ? (
                  <FocusedSchedule focus={focus} target={target} zone={zone} scheduleUrl={scheduleUrl} session={session} version={version} />
                ) : (
                  <>
                    {around !== null && (
                      <p role="status" className="panel">The selected session is no longer available. Showing the current schedule.</p>
                    )}
                    {editable && <>
                      <section>
                        <div className="section-head"><h2>Next session</h2><small>{zone}</small></div>
                        {next ? session(next, undefined, true) : <p className="quiet">No upcoming playable session.</p>}
                      </section>
                      <section>
                        <div className="section-head">
                          <h2>Upcoming sessions</h2>
                          <small>{zone}</small>
                        </div>
                        <div className="stack">
                          {upcoming.some((row) => row.id !== next?.id) ? (
                            upcoming.filter((row) => row.id !== next?.id).map((row) => session(row))
                          ) : (
                            <p className="quiet">{next ? 'No other upcoming sessions.' : 'No upcoming sessions.'}</p>
                          )}
                        </div>
                      </section>
                    </>}
                    <section>
                      <h2>Latest started</h2>
                      {campaign.latest ? session(campaign.latest) : <p className="quiet">No session has started.</p>}
                    </section>
                    <div className="actions">
                      {[
                        ['upcoming', 'Browse further'],
                        ['started', 'Past sessions'],
                        ['skipped', 'Skipped slots'],
                      ].filter(([key]) => editable || key !== 'upcoming').map(([key, label]) => (
                        <button
                          key={key}
                          aria-pressed={browse === key}
                          onClick={() => setBrowse(browse === key ? '' : key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {browse && (editable || browse !== 'upcoming') && (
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
                {!campaign.cast.length && <p className="quiet">No cast members yet.</p>}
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
            </div>
          </div>
        );
      }}
    </State>
  );
}
