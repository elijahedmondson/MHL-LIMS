// Building a multiplex from assays already in the catalog: antibodies (Opal fluorescent or chromogenic), RNAscope
// probes (fluorescent or a brightfield duplex), or probes and antibodies on the same slide (co-detection). The core
// adds it to the catalog like a double stain (it names its components) and prices it by its kind and plex. Used on its
// own page (Molecular > Assay catalog > Build a multiplex, in assays.js), in New request step 3 and in "Change stains".
// It imports no other view, so the views that use it do not depend on each other in a circle.
import { $, $$, api, esc, act, options, kindBadge } from '../ui.js';
import { suggestFormat, multiplexProblems, multiplexWarnings, repeatedDyes, fluorescentFormat } from '../lib/ihc.mjs';

const isProbe = (a) => a.kind === 'RNAscope';
const single = (a) => !(a.plex > 1) && !a.isDouble && !(a.components && a.components.length);

// box: where to draw. picked: catalog assays (as /api/ihc/assays returns them) to start from. fit: species, fixative and
// sample types for searching. onCreated(assay, { replace }) is called with the new (or existing) multiplex.
export function multiplexBuilder(box, { meta, picked = [], fit = null, onCreated, onCancel = null, askReplace = false }) {
  const comps = picked.filter(single).map((a) => ({ ...a }));
  const st = { format: '', fluors: [], name: '', found: [], q: '', replace: true };
  const formats = meta.ihc.multiplexFormats;
  const dyes = meta.ihc.opalDyes;
  const draw = () => {
    const suggested = comps.length >= 2 ? suggestFormat(comps) : '';
    const format = st.format || suggested || 'opal';
    const fl = fluorescentFormat(format);
    const dyeOf = (i) => st.fluors[i] || dyes[i % dyes.length];
    const twice = fl ? repeatedDyes(comps.map((_, i) => dyeOf(i))) : [];
    const problems = comps.length >= 2 ? [...multiplexProblems(comps, format), ...(twice.length ? [`Give each marker its own dye: ${twice.join(' and ')} ${twice.length === 1 ? 'is' : 'are'} chosen twice.`] : [])] : ['Choose at least two assays to combine.'];
    const warnings = comps.length >= 2 ? multiplexWarnings(comps) : [];
    box.innerHTML = `
      <div class="panel" id="mx">
        <h2 style="margin-top:0">Build a multiplex</h2>
        <p class="small muted" style="margin-top:0">Combine assays already in the catalog into one stain on one slide: antibodies, RNAscope probes, or both. It is added to the catalog (marked “Being optimized” until the IHC team marks it Works) and priced by its kind: an Opal panel by its number of markers, a chromogenic multiplex as one IHC slide per antibody, RNAscope as HP006017 for every 3 probes.</p>
        ${comps.length ? `<table class="t"><thead><tr><th>#</th><th>Assay</th>${fl ? '<th>Dye</th>' : ''}<th></th></tr></thead><tbody>${comps.map((c, i) => `<tr>
          <td class="n">${i + 1}</td>
          <td><strong>${esc(c.name)}</strong> ${kindBadge(c)} <span class="small muted">#${c.id}</span><br><span class="small muted">${esc([c.species, c.fixative, c.dilution].filter(Boolean).join(' · '))}</span></td>
          ${fl ? `<td><select data-dye="${i}" aria-label="Dye for ${esc(c.name)}">${options(dyes.map((d) => [d, d]), dyeOf(i))}</select></td>` : ''}
          <td class="mid"><div class="rowbtns"><button class="btn small quiet" type="button" data-mxup="${i}" ${i ? '' : 'disabled'} aria-label="Move up">↑</button><button class="btn small quiet" type="button" data-mxrm="${i}">Remove</button></div></td></tr>`).join('')}</tbody></table>`
          : '<p class="empty" style="padding:6px 0">No assays yet: find them below.</p>'}
        <div class="picker" style="max-width:none;margin-top:10px"><input id="mx-find" value="${esc(st.q)}" placeholder="Add an assay: target, probe or catalog number (e.g. CD8, Mm-Cd8a, RNAscope)" autocomplete="off" aria-label="Find an assay to add"></div>
        <div id="mx-found" aria-live="polite"></div>
        <div class="form section" style="grid-template-columns:1.4fr 1fr;max-width:none">
          <div class="field"><label for="mx-format">How it is detected</label><select id="mx-format">${options(formats.map(([k, label, max]) => [k, `${label} (up to ${max})${k === suggested ? ', suggested' : ''}`]), format)}</select></div>
          <div class="field"><label for="mx-name">Name in the catalog</label><input id="mx-name" maxlength="200" value="${esc(st.name)}" placeholder="${esc(comps.length ? `Multiplex: ${comps.map((c) => c.name).join(' + ')}` : 'Multiplex: …')}"></div>
        </div>
        ${problems.length && comps.length ? `<p class="note">${problems.map(esc).join(' ')}</p>` : ''}
        ${warnings.length ? `<p class="note info">${warnings.map(esc).join(' ')}</p>` : ''}
        ${askReplace ? `<p class="small"><label><input type="checkbox" id="mx-replace" ${st.replace ? 'checked' : ''}> Replace these stains on the request with the multiplex</label></p>` : ''}
        ${['IHC_STAFF', 'LAB_MANAGER'].includes(meta?.settings?.role) ? `<p class="small"><label><input type="checkbox" id="mx-approve" ${st.approve ? 'checked' : ''}> Approve it for ordering (IHC lead); its first order is charged as optimization (HP009002 x 8)</label></p>`
          : '<p class="small muted">A new multiplex can be ordered once the IHC lead approves it on its catalog page; its first order is charged as optimization (HP009002 x 8).</p>'}
        <div class="actions"><button class="btn" type="button" id="mx-make" ${problems.length ? 'disabled' : ''}>Create the multiplex${askReplace ? ' and use it' : ''}</button>${onCancel ? '<button class="btn quiet" type="button" id="mx-cancel">Cancel</button>' : ''}</div>
      </div>`;
    $$('[data-dye]', box).forEach((sel) => sel.addEventListener('change', () => { st.fluors[Number(sel.dataset.dye)] = sel.value; draw(); }));
    $$('[data-mxrm]', box).forEach((b) => b.addEventListener('click', () => { const i = Number(b.dataset.mxrm); comps.splice(i, 1); st.fluors.splice(i, 1); draw(); }));
    $$('[data-mxup]', box).forEach((b) => b.addEventListener('click', () => { const i = Number(b.dataset.mxup); [comps[i - 1], comps[i]] = [comps[i], comps[i - 1]]; [st.fluors[i - 1], st.fluors[i]] = [st.fluors[i], st.fluors[i - 1]]; draw(); }));
    $('#mx-format').addEventListener('change', (e) => { st.format = e.target.value; draw(); });
    $('#mx-name').addEventListener('input', (e) => { st.name = e.target.value; });
    $('#mx-replace')?.addEventListener('change', (e) => { st.replace = e.target.checked; });
    $('#mx-approve')?.addEventListener('change', (e) => { st.approve = e.target.checked; });
    let t = null;
    $('#mx-find').addEventListener('input', (e) => { st.q = e.target.value.trim(); clearTimeout(t); t = setTimeout(search, 150); });
    $('#mx-cancel')?.addEventListener('click', onCancel);
    $('#mx-make').addEventListener('click', (e) => act(e.currentTarget, async () => {
      const body = { components: comps.map((c) => c.id), format, name: st.name.trim(), fluors: fl ? comps.map((_, i) => dyeOf(i)) : [], approve: !!st.approve };
      const res = await api('POST', '/api/ihc/assays/multiplex', body);
      await onCreated(res.assay, { replace: !askReplace || st.replace, existing: res.existing, componentIds: body.components });
      return res;
    }, (res) => (res.existing ? `${res.assay.name} is already in the catalog (#${res.assay.id}); it is used again` : `${res.assay.name} added to the catalog (#${res.assay.id})`)));
    if (st.q) search();
  };
  const search = async () => {
    const q = st.q;
    if (!q) { $('#mx-found', box).innerHTML = ''; return; }
    const params = new URLSearchParams({ q, limit: '12', ...(fit ? { fitSpecies: fit.species || '', fitFixative: fit.fixative || '', fitTypes: fit.types || '' } : {}) });
    const res = await api('GET', `/api/ihc/assays?${params}`);
    if (st.q !== q || !$('#mx-found', box)) return;
    st.found = res.assays.filter(single);
    const have = new Set(comps.map((c) => c.id));
    $('#mx-found', box).innerHTML = st.found.length ? `<ul class="found-list">${st.found.map((a, i) => `<li class="${a.fit?.length ? 'misfit' : ''}"><div><strong>${esc(a.name)}</strong> ${kindBadge(a)} <span class="small muted">#${a.id}</span>
        <br><span class="small muted">${esc([a.species, a.fixative, a.dilution, `${a.manufacturer} ${a.catalog}`.trim()].filter(Boolean).join(' · ').slice(0, 140))}</span>${a.fit?.length ? `<br><span class="small fitnote">${esc(a.fit.join('; '))}</span>` : ''}</div>
        <div>${have.has(a.id) ? '<span class="badge complete">In the multiplex</span>' : `<button class="btn small quiet" type="button" data-mxadd="${i}">Add</button>`}</div></li>`).join('')}</ul>`
      : `<p class="small muted">No single assay matches “${esc(q)}”. Panels and double stains cannot go inside another multiplex.</p>`;
    $$('[data-mxadd]', box).forEach((b) => b.addEventListener('click', () => { comps.push(st.found[Number(b.dataset.mxadd)]); st.q = ''; draw(); }));
  };
  draw();
}
