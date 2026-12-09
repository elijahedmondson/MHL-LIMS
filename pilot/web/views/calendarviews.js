// Calendar: staff birthdays and lab events (meetings, training, instrument service, deadlines, time away, closures),
// with US federal holidays on the day they are observed. A month view, what is coming up, and the people and events
// behind them. Repeating events, birthdays and holidays are worked out by lib/calendar.mjs, the same code the core uses.
import { $, $$, api, esc, fmtDate, act, pageTop, options, toast, getMeta } from '../ui.js';
import { MONTH_NAMES, WEEKDAYS, monthWeeks, fmtTime, addDaysIso, repeatLabel } from '../lib/calendar.mjs';

// What stays put while the page is redrawn or the month changes.
const view = { show: { birthday: true, event: true, holiday: true }, panel: null };
const AHEAD = 30;   // days in "Coming up"

const monthOf = (params, today) => {
  const m = params.get('m') || '';
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : today.slice(0, 7);
};
const shiftMonth = (ym, k) => { let y = +ym.slice(0, 4); let m = +ym.slice(5, 7) + k; while (m < 1) { m += 12; y -= 1; } while (m > 12) { m -= 12; y += 1; } return `${y}-${String(m).padStart(2, '0')}`; };
const when = (it) => (it.kind !== 'event' || it.allDay ? '' : `${fmtTime(it.start)}${it.end ? `–${fmtTime(it.end)}` : ''}`);
const span = (it) => (it.endDate && it.endDate !== it.date ? `${fmtDate(it.date)} to ${fmtDate(it.endDate)}` : fmtDate(it.date));
const chipClass = (it) => (it.kind === 'event' ? `cal-chip c-${esc(it.category)}` : `cal-chip k-${it.kind}`);

export async function renderCalendar(app, params) {
  const { today } = await getMeta();
  const ym = monthOf(params, today);
  const y = +ym.slice(0, 4); const m = +ym.slice(5, 7);
  const weeks = monthWeeks(y, m);
  const [d, soon] = await Promise.all([
    api('GET', `/api/calendar?from=${weeks[0][0]}&to=${weeks.at(-1)[6]}`),
    api('GET', `/api/calendar?from=${today}&to=${addDaysIso(today, AHEAD)}`),
  ]);
  const shown = (it) => view.show[it.kind];
  if (view.panel?.kind === 'day' && (view.panel.date < weeks[0][0] || view.panel.date > weeks.at(-1)[6])) view.panel = null;
  const onDay = (day) => d.items.filter((it) => shown(it) && it.date <= day && it.endDate >= day);
  const empty = !d.people.length && !d.events.length;

  const dayCell = (day) => {
    const items = onDay(day);
    const other = day.slice(0, 7) !== ym;
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    const max = 4;
    const label = `${WEEKDAYS[wd]} ${fmtDate(day)}${items.length ? `, ${items.length} item${items.length === 1 ? '' : 's'}` : ''}`;
    return `<div class="cal-day${other ? ' other' : ''}${day === today ? ' today' : ''}${wd === 0 || wd === 6 ? ' weekend' : ''}${view.panel?.kind === 'day' && view.panel.date === day ? ' picked' : ''}" role="gridcell">
      <button type="button" class="cal-dn" data-day="${day}" aria-label="${esc(label)}">${+day.slice(8, 10)}${day.slice(8, 10) === '01' ? ` ${MONTH_NAMES[+day.slice(5, 7) - 1].slice(0, 3)}` : ''}</button>
      ${items.slice(0, max).map((it) => `<button type="button" class="${chipClass(it)}${it.kind === 'event' && it.date !== day ? ' cont' : ''}" data-item="${it.kind}:${it.id ?? ''}:${it.date}" title="${esc([it.title, when(it), it.location].filter(Boolean).join(' · '))}">${it.kind === 'event' && !it.allDay && it.date === day ? `<b>${esc(fmtTime(it.start).replace(':00', '').replace(' ', '').toLowerCase())}</b> ` : ''}${esc(it.kind === 'birthday' ? `${it.name}` : it.title)}</button>`).join('')}
      ${items.length > max ? `<button type="button" class="cal-more" data-day="${day}">+${items.length - max} more</button>` : ''}
    </div>`;
  };

  app.innerHTML = `
    <div class="head"><h1>Calendar</h1><span class="muted">Staff birthdays and lab events</span></div>
    <div class="cal-bar row noprint">
      <div class="seg" role="group" aria-label="Month">
        <button type="button" id="prevm" aria-label="Previous month">‹</button><button type="button" id="todaym">Today</button><button type="button" id="nextm" aria-label="Next month">›</button>
      </div>
      <h2 class="cal-title" aria-live="polite">${MONTH_NAMES[m - 1]} ${y}</h2>
      <span class="spacer"></span>
      <div class="filters" role="group" aria-label="Show" style="margin:0">
        ${[['event', 'Lab events'], ['birthday', 'Birthdays'], ['holiday', 'Federal holidays']].map(([k, l]) => `<button type="button" data-show="${k}" aria-pressed="${view.show[k]}">${l}</button>`).join('')}
      </div>
      <button class="btn" type="button" id="newev">Add event</button>
      <button class="btn quiet" type="button" id="newperson">Add birthday</button>
      <button class="btn quiet" type="button" id="printm">Print</button>
    </div>
    <h2 class="print-only">${MONTH_NAMES[m - 1]} ${y}</h2>
    ${empty ? `<p class="note info noprint">The calendar is empty. Add birthdays and lab events with the buttons above. <button class="btn small quiet" type="button" id="sample">Add sample entries (pilot)</button></p>` : ''}
    <div class="cal-split section" style="margin-top:14px">
      <div>
        <div class="cal-grid" role="grid" aria-label="${MONTH_NAMES[m - 1]} ${y}">
          <div class="cal-head" role="row">${WEEKDAYS.map((w) => `<div role="columnheader"><span class="long">${w}</span><span class="short">${w.slice(0, 3)}</span></div>`).join('')}</div>
          ${weeks.map((wk) => `<div class="cal-week" role="row">${wk.map(dayCell).join('')}</div>`).join('')}
        </div>
        <div class="cal-legend small muted noprint">${d.categories.map((c) => `<span><i class="cal-sw c-${c.key}"></i>${esc(c.label)}</span>`).join('')}<span><i class="cal-sw k-birthday"></i>Birthday</span><span><i class="cal-sw k-holiday"></i>Federal holiday</span></div>
      </div>
      <aside class="noprint">
        <div id="calpanel"></div>
        <h2 class="${view.panel ? 'section' : ''}">Coming up</h2>
        <p class="small muted" style="margin-top:-4px">The next ${AHEAD} days.</p>
        ${agendaHtml(soon.items.filter(shown), today)}
      </aside>
    </div>
    <section class="section noprint">
      <div class="split even">
        <div>
          <h2>Birthdays</h2>
          <p class="small muted">Only the month and day are kept, never the year. Add someone only if they are happy to have their birthday on the lab calendar; untick <em>Shown</em> to keep them listed without it.</p>
          ${d.people.length ? `<table class="t"><thead><tr><th>Name</th><th>Initials</th><th>Birthday</th><th>Shown</th><th></th></tr></thead><tbody>
            ${d.people.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.initials || '')}</td><td>${p.month ? `${p.day} ${MONTH_NAMES[p.month - 1]}` : '<span class="muted">Not given</span>'}</td>
              <td>${p.show ? 'Yes' : '<span class="muted">No</span>'}</td><td class="mid"><button class="btn small quiet" type="button" data-editp="${p.id}">Edit</button></td></tr>`).join('')}</tbody></table>`
          : '<p class="empty">No one yet.</p>'}
        </div>
        <div>
          <h2>Lab events</h2>
          <p class="small muted">Every event entered, with how it repeats. Federal holidays are added by the calendar itself.</p>
          ${d.events.length ? `<table class="t"><thead><tr><th>Event</th><th>When</th><th></th></tr></thead><tbody>
            ${d.events.map((e) => `<tr><td><i class="cal-sw c-${esc(e.category)}"></i>${esc(e.title)}<br><span class="small muted">${esc(e.categoryLabel)}${e.location ? ` · ${esc(e.location)}` : ''}</span></td>
              <td class="small">${e.repeat === 'none' ? esc(span(e)) : `${esc(e.repeatLabel)}<br><span class="muted">from ${fmtDate(e.date)}</span>`}${e.allDay ? '' : `<br>${esc(when({ ...e, kind: 'event' }))}`}${e.skip?.length ? `<br><span class="muted">${e.skip.length} day${e.skip.length === 1 ? '' : 's'} skipped</span>` : ''}</td>
              <td class="mid"><button class="btn small quiet" type="button" data-edite="${e.id}">Edit</button></td></tr>`).join('')}</tbody></table>`
          : '<p class="empty">No events yet.</p>'}
        </div>
      </div>
    </section>`;

  const go = (k) => {
    if (view.panel?.kind === 'day' || (view.panel?.kind === 'event' && !view.panel.id)) view.panel = null;   // tied to a day of this month
    location.hash = `#/calendar?m=${k === 0 ? today.slice(0, 7) : shiftMonth(ym, k)}`;
  };
  $('#prevm').addEventListener('click', () => go(-1));
  $('#nextm').addEventListener('click', () => go(1));
  $('#todaym').addEventListener('click', () => { if (ym === today.slice(0, 7)) { view.panel = { kind: 'day', date: today }; renderCalendar(app, params); } else go(0); });
  $('#printm').addEventListener('click', () => window.print());
  $$('[data-show]', app).forEach((b) => b.addEventListener('click', () => { view.show[b.dataset.show] = !view.show[b.dataset.show]; renderCalendar(app, params); }));
  $('#newev').addEventListener('click', () => openPanel({ kind: 'event', id: null, date: view.panel?.kind === 'day' ? view.panel.date : (ym === today.slice(0, 7) ? today : `${ym}-01`) }));
  $('#newperson').addEventListener('click', () => openPanel({ kind: 'person', id: null }));
  $('#sample')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const r = await api('POST', '/api/calendar/sample', {}); await renderCalendar(app, params); return r; },
    (r) => `${r.people} people and ${r.events} events added (fictional)`));
  $$('[data-day]', app).forEach((b) => b.addEventListener('click', () => openPanel({ kind: 'day', date: b.dataset.day })));
  $$('[data-item]', app).forEach((b) => b.addEventListener('click', () => openItem(b.dataset.item)));
  $$('[data-editp]', app).forEach((b) => b.addEventListener('click', () => openPanel({ kind: 'person', id: Number(b.dataset.editp) })));
  $$('[data-edite]', app).forEach((b) => b.addEventListener('click', () => openPanel({ kind: 'event', id: Number(b.dataset.edite) })));

  function openItem(key) {
    const [kind, id, date] = key.split(':');
    if (kind === 'event') openPanel({ kind: 'event', id: Number(id), occurrence: date });
    else if (kind === 'birthday') openPanel({ kind: 'person', id: Number(id) });
    else openPanel({ kind: 'day', date });
  }
  function openPanel(p) {
    view.panel = p;
    if (p.kind === 'day') { renderCalendar(app, params).then(() => $('#calpanel')?.scrollIntoView({ block: 'nearest' })); return; }
    drawPanel();
    $('#calpanel').scrollIntoView({ block: 'nearest' });
    $('#calpanel input, #calpanel select')?.focus();
  }
  const reload = async (msg) => { await renderCalendar(app, params); if (msg) toast(msg); };

  function drawPanel() {
    const box = $('#calpanel');
    const p = view.panel;
    if (!p) { box.innerHTML = ''; return; }
    if (p.kind === 'day') {
      const items = d.items.filter((it) => shown(it) && it.date <= p.date && it.endDate >= p.date);
      box.innerHTML = `<div class="panel">
        <div class="row"><h2 style="margin:0">${WEEKDAYS[new Date(`${p.date}T12:00:00Z`).getUTCDay()]} ${fmtDate(p.date)}</h2><span class="spacer"></span><button class="btn small quiet" type="button" id="pclose" aria-label="Close">Close</button></div>
        ${items.length ? `<ul class="cal-list">${items.map((it) => itemLine(it, { button: true })).join('')}</ul>` : '<p class="muted small">Nothing on this day.</p>'}
        <div class="actions" style="margin-top:8px"><button class="btn small" type="button" id="addon">Add an event on this day</button></div></div>`;
      $('#pclose').addEventListener('click', () => { view.panel = null; renderCalendar(app, params); });
      $('#addon').addEventListener('click', () => openPanel({ kind: 'event', id: null, date: p.date }));
      $$('[data-item]', box).forEach((b) => b.addEventListener('click', () => openItem(b.dataset.item)));
      return;
    }
    if (p.kind === 'person') return personForm(box, p.id ? d.people.find((x) => x.id === p.id) : null);
    return eventForm(box, p.id ? d.events.find((x) => x.id === p.id) : null, p);
  }

  function personForm(box, person) {
    const pr = person || { name: '', initials: '', month: '', day: '', show: true };
    box.innerHTML = `<form class="panel" id="pform">
      <h2>${person ? `Edit ${esc(person.name)}` : 'Add a birthday'}</h2>
      <div class="form" style="grid-template-columns:1fr 90px;gap:10px 14px">
        <div class="field"><label for="pn">Name</label><input id="pn" maxlength="80" required value="${esc(pr.name)}" autocomplete="off"></div>
        <div class="field"><label for="pi">Initials</label><input id="pi" maxlength="4" value="${esc(pr.initials || '')}" style="text-transform:uppercase" autocomplete="off"></div>
        <div class="field"><label for="pm">Birthday: month</label><select id="pm">${options(MONTH_NAMES.map((n, i) => [i + 1, n]), pr.month || '', { blank: 'Not given' })}</select></div>
        <div class="field"><label for="pd">Day</label><input id="pd" type="number" min="1" max="31" value="${pr.day || ''}"></div>
        <div class="field full"><label><input type="checkbox" id="ps" ${pr.show ? 'checked' : ''}> Shown on the calendar</label></div>
      </div>
      <p class="small muted">The year of birth is not asked for and not kept.</p>
      <div class="actions"><button class="btn" type="submit">Save</button><button class="btn quiet" type="button" id="pcancel">Cancel</button>
        ${person ? '<span class="spacer"></span><button class="btn quiet" type="button" id="pdel">Remove</button>' : ''}</div>
    </form>`;
    $('#pcancel').addEventListener('click', () => { view.panel = null; drawPanel(); });
    $('#pform').addEventListener('submit', (e) => {
      e.preventDefault();
      act(e.submitter, async () => {
        const body = { name: $('#pn').value, initials: $('#pi').value, month: $('#pm').value, day: $('#pd').value, show: $('#ps').checked };
        const res = person ? await api('PUT', `/api/calendar/people/${person.id}`, body) : await api('POST', '/api/calendar/people', body);
        view.panel = null;
        await reload();
        return res;
      }, (res) => `${res.person.name} saved`);
    });
    $('#pdel')?.addEventListener('click', (e) => {
      if (!window.confirm(`Remove ${person.name} from the calendar?`)) return;
      act(e.currentTarget, async () => { await api('POST', `/api/calendar/people/${person.id}/delete`, {}); view.panel = null; await reload(); }, `${person.name} removed`);
    });
  }

  function eventForm(box, ev, p) {
    const e0 = ev || { title: '', category: 'meeting', date: p.date || today, endDate: '', allDay: true, start: '10:00', end: '11:00', location: '', repeat: 'none', until: '', notes: '', skip: [] };
    const occ = ev && ev.repeat !== 'none' && p.occurrence ? p.occurrence : null;
    box.innerHTML = `<form class="panel" id="eform">
      <h2>${ev ? 'Edit event' : 'Add an event'}</h2>
      ${occ ? `<p class="small" style="margin-top:0">${esc(repeatLabel(ev))}. Opened from ${fmtDate(occ)}. <button class="link" type="button" id="skipone">Skip ${fmtDate(occ)} only</button></p>` : ''}
      <div class="form" style="grid-template-columns:1fr 1fr;gap:10px 14px">
        <div class="field full"><label for="et">Title</label><input id="et" maxlength="120" required value="${esc(e0.title)}" autocomplete="off" placeholder="e.g. Lab meeting"></div>
        <div class="field"><label for="ec">Kind</label><select id="ec">${options(d.categories.map((c) => [c.key, c.label]), e0.category)}</select></div>
        <div class="field"><label for="el">Where</label><input id="el" maxlength="120" value="${esc(e0.location || '')}" placeholder="Room or place"></div>
        <div class="field"><label for="ed">${ev && ev.repeat !== 'none' ? 'First day' : 'Day'}</label><input id="ed" type="date" required value="${esc(e0.date)}"></div>
        <div class="field"><label for="ee">Last day (if more than one)</label><input id="ee" type="date" value="${esc(e0.endDate || '')}"></div>
        <div class="field full"><label><input type="checkbox" id="ea" ${e0.allDay ? 'checked' : ''}> All day</label></div>
        <div class="field" data-timed><label for="es">Starts</label><input id="es" type="time" value="${esc(e0.start || '10:00')}"></div>
        <div class="field" data-timed><label for="en">Ends</label><input id="en" type="time" value="${esc(e0.end || '')}"></div>
        <div class="field"><label for="er">Repeats</label><select id="er">${options(d.repeats, e0.repeat)}</select></div>
        <div class="field" data-rep><label for="eu">Until (optional)</label><input id="eu" type="date" value="${esc(e0.until || '')}"></div>
        <div class="field full"><label for="eo">Notes</label><textarea id="eo" maxlength="1000" style="min-height:60px">${esc(e0.notes || '')}</textarea></div>
      </div>
      ${ev?.skip?.length ? `<p class="small">Skipped: ${ev.skip.map((s) => `${fmtDate(s)} <button class="link" type="button" data-unskip="${s}">put back</button>`).join(', ')}<br><span class="muted">Changing the first day or how it repeats puts the skipped days back.</span></p>` : ''}
      <div class="actions"><button class="btn" type="submit">Save</button><button class="btn quiet" type="button" id="ecancel">Cancel</button>
        ${ev ? `<span class="spacer"></span><button class="btn quiet" type="button" id="edel">Delete${ev.repeat !== 'none' ? ' every date' : ''}</button>` : ''}</div>
    </form>`;
    const sync = () => {
      $$('[data-timed]', box).forEach((x) => { x.hidden = $('#ea').checked; });
      $$('[data-rep]', box).forEach((x) => { x.hidden = $('#er').value === 'none'; });
    };
    $('#ea').addEventListener('change', sync); $('#er').addEventListener('change', sync); sync();
    $('#ecancel').addEventListener('click', () => { view.panel = null; drawPanel(); });
    $('#eform').addEventListener('submit', (e) => {
      e.preventDefault();
      act(e.submitter, async () => {
        const body = { title: $('#et').value, category: $('#ec').value, location: $('#el').value, date: $('#ed').value, endDate: $('#ee').value, allDay: $('#ea').checked,
          start: $('#es').value, end: $('#en').value, repeat: $('#er').value, until: $('#eu').value, notes: $('#eo').value };
        const res = ev ? await api('PUT', `/api/calendar/events/${ev.id}`, body) : await api('POST', '/api/calendar/events', body);
        view.panel = null;
        const d0 = res.event.date;
        // Show the month the event is in, if it is not this one.
        if (d0.slice(0, 7) !== ym && !ev) { location.hash = `#/calendar?m=${d0.slice(0, 7)}`; return res; }
        await reload();
        return res;
      }, (res) => `${res.event.title} saved`);
    });
    $('#edel')?.addEventListener('click', (e) => {
      if (!window.confirm(`Delete ${ev.title}${ev.repeat !== 'none' ? ' on every date it repeats' : ''}?`)) return;
      act(e.currentTarget, async () => { await api('POST', `/api/calendar/events/${ev.id}/delete`, {}); view.panel = null; await reload(); }, `${ev.title} deleted`);
    });
    $('#skipone')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
      await api('POST', `/api/calendar/events/${ev.id}/skip`, { date: occ });
      view.panel = { kind: 'event', id: ev.id };
      await reload();
    }, `${ev.title} skipped on ${fmtDate(occ)}`));
    $$('[data-unskip]', box).forEach((b) => b.addEventListener('click', () => act(b, async () => {
      await api('POST', `/api/calendar/events/${ev.id}/skip`, { date: b.dataset.unskip, undo: true });
      view.panel = { kind: 'event', id: ev.id };
      await reload();
    }, `${ev.title} put back on ${fmtDate(b.dataset.unskip)}`)));
  }

  drawPanel();
  pageTop(app);
}

function itemLine(it, { button = false } = {}) {
  const what = it.kind === 'holiday' ? 'Federal holiday' : it.kind === 'birthday' ? 'Birthday' : '';
  const body = `<i class="cal-sw ${it.kind === 'event' ? `c-${esc(it.category)}` : `k-${it.kind}`}"></i><strong>${esc(it.title)}</strong>
    <span class="small muted">${[what, when(it), it.endDate !== it.date ? `until ${fmtDate(it.endDate)}` : '', it.location].filter(Boolean).map(esc).join(' · ')}</span>
    ${it.kind === 'holiday' && it.actual !== it.date ? `<br><span class="small muted">The holiday falls on ${fmtDate(it.actual)}.</span>` : ''}
    ${it.notes ? `<br><span class="small">${esc(it.notes)}</span>` : ''}`;
  return `<li>${button && it.kind !== 'holiday' ? `<button type="button" class="cal-line" data-item="${it.kind}:${it.id ?? ''}:${it.date}">${body}</button>` : `<div class="cal-line">${body}</div>`}</li>`;
}

function agendaHtml(items, today) {
  if (!items.length) return '<p class="empty" style="padding-top:4px">Nothing in the next few weeks.</p>';
  const byDay = new Map();
  // Something that started before today and is still going on is listed under today.
  for (const it of items) { const day = it.date < today ? today : it.date; if (!byDay.has(day)) byDay.set(day, []); byDay.get(day).push(it); }
  return `<div class="cal-agenda">${[...byDay].map(([day, list]) => `
    <div class="cal-aday${day === today ? ' today' : ''}"><div class="cal-adate"><span>${WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()].slice(0, 3)}</span><b>${+day.slice(8, 10)}</b><span>${MONTH_NAMES[+day.slice(5, 7) - 1].slice(0, 3)}</span></div>
      <ul class="cal-list">${list.map((it) => itemLine(it, { button: true })).join('')}</ul></div>`).join('')}</div>`;
}
