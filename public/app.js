import { renderReports } from './reports.js';

// ---------- helpers ----------
export const $ = (s, el = document) => el.querySelector(s);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 }));
export const pct = (n) => (n == null ? '–' : `${(n * 100).toFixed(2)}%`);

export async function api(path, opts = {}) {
  const init = { ...opts };
  if (opts.body && !(opts.body instanceof FormData)) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data.error || data || res.statusText);
  return data;
}

export function toast(msg, err = false) {
  const d = document.createElement('div');
  d.textContent = msg;
  if (err) d.className = 'err';
  $('#toast').append(d);
  setTimeout(() => d.remove(), err ? 7000 : 3500);
}

const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
const timeFmt = (d) => new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dayFmt = (d) => new Date(d).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: new Date(d).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });
const toLocalInput = (d) => { const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 16); };
const mediaSrc = (m) => (m.remote ? m.url : `/uploads/${encodeURIComponent(m.file)}`);
const PLATFORM_NAME = { facebook: 'Facebook', instagram: 'Instagram', test: 'Test' };

export const state = { accounts: [], filter: null, calMonth: null };

export function avatar(a, size = 26) {
  const initials = esc((a?.name || a?.label || '?').replace(/^\w+:\s*@?/, '').slice(0, 1).toUpperCase());
  const img = a?.avatar_url ? `<img class="avatar" style="width:${size}px;height:${size}px" src="${esc(a.avatar_url)}" alt="">`
    : `<span class="avatar" style="width:${size}px;height:${size}px;background:var(--${a?.platform === 'instagram' ? 'ig' : a?.platform === 'facebook' ? 'fb' : 'test'})">${initials}</span>`;
  return `<span class="av-wrap">${img}<span class="pf ${esc(a?.platform || 'other')}"></span></span>`;
}

async function loadAccounts() {
  state.accounts = await api('/api/accounts');
  $('#sideAccounts').innerHTML = state.accounts.length
    ? `<div class="muted small" style="padding:0 6px">Channels (click to filter)</div>` + state.accounts.map((a) => `
      <div class="acct ${state.filter === a.id ? 'on' : ''}" data-id="${a.id}" title="${esc(a.label)}">${avatar(a, 22)}<span>${esc(a.username ? '@' + a.username : a.name)}${a.active ? '' : ' (paused)'}</span></div>`).join('')
    : '';
  $('#sideAccounts').querySelectorAll('.acct').forEach((el) => el.onclick = () => {
    const id = Number(el.dataset.id);
    state.filter = state.filter === id ? null : id;
    loadAccounts();
    route();
  });
}

async function loadCounts() {
  const s = await api('/api/status');
  for (const k of ['scheduled', 'draft', 'failed']) $(`#b-${k}`).textContent = s.counts[k] || '';
}

// ---------- post list rendering ----------
function postCard(p, actions) {
  const a = state.accounts.find((x) => x.id === p.account_id) || { platform: p.platform, name: p.channel_label };
  const when = p.published_at || p.scheduled_at;
  const thumbs = p.media.length ? `<div class="thumbs">${p.media.map((m) => m.type === 'video'
    ? `<video src="${esc(mediaSrc(m))}" muted></video>` : `<img src="${esc(mediaSrc(m))}" alt="" loading="lazy">`).join('')}</div>` : '';
  const stats = p.status === 'published' && (p.engagements != null || p.reach != null) ? `<div class="stats-inline">
      <span>Reach <b>${fmt(p.reach)}</b></span><span>Views <b>${fmt(p.impressions)}</b></span>
      <span>Likes <b>${fmt(p.likes)}</b></span><span>Comments <b>${fmt(p.comments)}</b></span>
      <span>Shares <b>${fmt(p.shares)}</b></span>${p.platform === 'instagram' ? `<span>Saves <b>${fmt(p.saves)}</b></span>` : ''}
      ${p.platform === 'facebook' ? `<span>Clicks <b>${fmt(p.clicks)}</b></span>` : ''}
      <span>Engagements <b>${fmt(p.engagements)}</b></span>${p.reach ? `<span>Eng. rate <b>${pct(p.engagements / p.reach)}</b></span>` : ''}</div>` : '';
  return `<div class="card post" data-id="${p.id}">
    <div><div class="time">${when ? timeFmt(when) : '—'}</div>${p.in_queue ? '<span class="pill queue">queue</span>' : ''}</div>
    <div>
      <div class="meta">${avatar(a, 20)} <span>${esc(p.channel_label || 'No account')}</span>
        <span class="pill">${esc(p.post_type || '')}</span>${p.source !== 'app' ? `<span class="pill">${esc(p.source === 'buffer' ? 'from Buffer' : 'synced')}</span>` : ''}
        ${p.permalink ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">View post ↗</a>` : ''}</div>
      <div class="text">${esc(p.text) || (p.link ? esc(p.link) : '<span class="muted">(no text)</span>')}</div>
      ${p.link && p.text ? `<div class="small"><a href="${esc(p.link)}" target="_blank" rel="noopener">${esc(p.link)}</a></div>` : ''}
      ${thumbs}${stats}
      ${p.error ? `<div class="error-box">${esc(p.error)}</div>` : ''}
    </div>
    <div class="actions">${actions.map(([k, label, cls = '']) => `<button class="btn small ${cls}" data-act="${k}">${label}</button>`).join('')}</div>
  </div>`;
}

function groupedByDay(posts, render) {
  let html = '', last = '';
  for (const p of posts) {
    const when = p.published_at || p.scheduled_at || p.updated_at;
    const d = new Date(when).toDateString();
    if (d !== last) { html += `<div class="day-head">${dayFmt(when)}</div>`; last = d; }
    html += render(p);
  }
  return html;
}

function bindPostActions(root, posts, reload) {
  root.querySelectorAll('.post').forEach((el) => {
    const p = posts.find((x) => x.id === Number(el.dataset.id));
    el.querySelectorAll('[data-act]').forEach((b) => b.onclick = guard(async () => {
      const act = b.dataset.act;
      if (act === 'edit') return openComposer({ post: p });
      if (act === 'delete') { if (!confirm('Delete this post?')) return; await api(`/api/posts/${p.id}`, { method: 'DELETE' }); toast('Deleted'); }
      if (act === 'now' || act === 'retry') {
        if (act === 'now' && !confirm(`Publish this to ${p.channel_label} now?`)) return;
        b.disabled = true; b.textContent = 'Publishing…';
        const r = await api(`/api/posts/${p.id}/publish`, { method: 'POST' });
        r.status === 'published' ? toast('Published!') : toast(r.error || 'Publishing failed', true);
      }
      if (act === 'dup') { const d = await api(`/api/posts/${p.id}/duplicate`, { method: 'POST' }); return openComposer({ post: d }); }
      if (act === 'queue') { await api(`/api/posts/${p.id}`, { method: 'PUT', body: { mode: 'queue' } }); toast('Added to queue'); }
      reload();
      loadCounts();
    }));
  });
}

const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();

async function listView(main, { title, status, empty, actions, extra = '', subtitle = '' }) {
  const load = async () => {
    const posts = await api(`/api/posts?${qs({ status, account: state.filter, limit: 1000 })}`);
    main.innerHTML = `<div class="page-head"><div><h1>${title}</h1><div class="muted">${subtitle}</div></div><div class="row">${extra}</div></div>
      <div id="list">${posts.length ? groupedByDay(posts, (p) => postCard(p, actions(p))) : `<div class="card empty">${empty}</div>`}</div>`;
    bindPostActions(main, posts, load);
    main.querySelectorAll('[data-head]').forEach((b) => b.onclick = guard(() => headActions[b.dataset.head](b, load)));
  };
  await load();
}

const headActions = {
  async refresh(b, reload) {
    b.disabled = true; b.textContent = 'Refreshing…';
    const r = await api('/api/metrics/refresh', { method: 'POST' });
    toast(`Updated metrics for ${r.ok} posts${r.failed ? ` (${r.failed} failed — see Settings › Activity log)` : ''}`);
    reload();
  },
  async sync(b, reload) {
    b.disabled = true; b.textContent = 'Syncing…';
    const r = await api('/api/sync-history', { method: 'POST', body: {} });
    toast(`Imported ${r.added} posts from Facebook/Instagram, metrics for ${r.metrics.ok}`);
    reload();
  },
};

const views = {
  queue: (m) => listView(m, {
    title: 'Queue', status: 'scheduled', subtitle: 'Everything waiting to go out. Keep this app running so posts publish on time.',
    empty: 'Nothing scheduled. Click <b>+ Create post</b> to fill your queue — there is no limit.',
    actions: () => [['edit', 'Edit'], ['now', 'Post now'], ['dup', 'Duplicate'], ['delete', 'Delete', 'danger']],
  }),
  drafts: (m) => listView(m, {
    title: 'Drafts', status: 'draft', empty: 'No drafts.',
    actions: (p) => [['edit', 'Edit'], ...(p.account_id ? [['queue', 'Add to queue']] : []), ['delete', 'Delete', 'danger']],
  }),
  sent: (m) => listView(m, {
    title: 'Sent', status: 'published', subtitle: 'Published posts with their latest metrics.',
    empty: 'Nothing published yet. Use <b>Sync history</b> to pull in posts you made elsewhere.',
    extra: '<button class="btn" data-head="sync">Sync history from Meta</button><button class="btn" data-head="refresh">Refresh metrics</button>',
    actions: () => [['dup', 'Re-use']],
  }),
  failed: (m) => listView(m, {
    title: 'Failed', status: 'failed', empty: 'No failed posts. 🎉',
    actions: () => [['retry', 'Retry now', 'primary'], ['edit', 'Edit / reschedule'], ['delete', 'Delete', 'danger']],
  }),
  calendar: renderCalendar,
  reports: (m) => renderReports(m),
  accounts: renderAccounts,
  import: renderImport,
  settings: renderSettings,
};

// ---------- calendar ----------
async function renderCalendar(main) {
  const base = state.calMonth || new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  state.calMonth = base;
  const start = new Date(base); start.setDate(1 - start.getDay());
  const end = new Date(start); end.setDate(start.getDate() + 42);
  const posts = await api(`/api/posts?${qs({ status: 'scheduled,published,failed,draft', from: start.toISOString(), to: end.toISOString(), account: state.filter, limit: 5000 })}`);
  const byDay = {};
  for (const p of posts) {
    const w = p.published_at || p.scheduled_at;
    if (!w) continue;
    (byDay[new Date(w).toDateString()] ??= []).push(p);
  }
  let cells = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const list = (byDay[d.toDateString()] || []).sort((a, b) => (a.published_at || a.scheduled_at).localeCompare(b.published_at || b.scheduled_at));
    cells += `<div class="cell ${d.getMonth() !== base.getMonth() ? 'other' : ''} ${d.toDateString() === new Date().toDateString() ? 'today' : ''}" data-date="${d.toISOString()}">
      <span class="dnum">${d.getDate()}</span>
      ${list.slice(0, 5).map((p) => `<div class="ev ${p.status}" data-id="${p.id}" title="${esc(p.channel_label)} — ${esc(p.text.slice(0, 200))}"><span class="pf ${esc(p.platform)}"></span>${timeFmt(p.published_at || p.scheduled_at)} ${esc(p.text.slice(0, 40) || p.post_type)}</div>`).join('')}
      ${list.length > 5 ? `<div class="small muted">+${list.length - 5} more</div>` : ''}</div>`;
  }
  main.innerHTML = `<div class="page-head"><h1>${base.toLocaleDateString([], { month: 'long', year: 'numeric' })}</h1>
    <div class="row"><button class="btn" id="calPrev">‹</button><button class="btn" id="calToday">Today</button><button class="btn" id="calNext">›</button></div></div>
    <div class="row small muted" style="margin-bottom:10px"><span class="pill queue">scheduled</span><span class="pill" style="background:var(--ok-soft);color:var(--ok-text)">published</span><span class="pill" style="background:var(--warn-soft);color:var(--warn)">failed</span><span class="pill">draft</span> · Click a day to schedule a post on it.</div>
    <div class="cal">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="dow">${d}</div>`).join('')}${cells}</div>`;
  $('#calPrev').onclick = () => { state.calMonth = new Date(base.getFullYear(), base.getMonth() - 1, 1); renderCalendar(main); };
  $('#calNext').onclick = () => { state.calMonth = new Date(base.getFullYear(), base.getMonth() + 1, 1); renderCalendar(main); };
  $('#calToday').onclick = () => { state.calMonth = null; renderCalendar(main); };
  main.querySelectorAll('.ev').forEach((el) => el.onclick = (e) => {
    e.stopPropagation();
    const p = posts.find((x) => x.id === Number(el.dataset.id));
    if (p.status === 'published') { if (p.permalink) window.open(p.permalink, '_blank'); else location.hash = '#/sent'; }
    else openComposer({ post: p });
  });
  main.querySelectorAll('.cell').forEach((el) => el.onclick = () => {
    const d = new Date(el.dataset.date); d.setHours(10, 0, 0, 0);
    if (d < new Date()) { const n = new Date(); n.setMinutes(n.getMinutes() + 30, 0, 0); d.setTime(Math.max(d.getTime(), n.getTime())); }
    openComposer({ at: d });
  });
}

// ---------- composer ----------
const LIMITS = { instagram: 2200, facebook: 63206, test: 5000 };

export function openComposer({ post = null, at = null } = {}) {
  const dlg = $('#composer');
  const editing = !!post;
  const st = {
    accounts: new Set(post ? (post.account_id ? [post.account_id] : []) : (state.filter ? [state.filter] : state.accounts.filter((a) => a.active).slice(0, 1).map((a) => a.id))),
    text: post?.text || '', link: post?.link || '', media: post?.media ? [...post.media] : [],
    mode: at ? 'schedule' : post?.status === 'draft' ? 'schedule' : post?.in_queue ? 'queue' : post ? 'schedule' : 'queue',
    at: at || (post?.scheduled_at ? new Date(post.scheduled_at) : new Date(Date.now() + 3600_000)),
  };
  if (!state.accounts.length) {
    toast('Connect an account first (Accounts page).', true);
    location.hash = '#/accounts';
    return;
  }

  dlg.innerHTML = `<div class="comp">
    <div class="comp-main">
      <div class="row"><h2 style="margin:0" class="grow">${editing ? 'Edit post' : 'Create post'}</h2><button class="btn small" id="cClose">✕</button></div>
      <div><div class="muted small" style="margin-bottom:6px">${editing ? 'Account' : 'Post to (pick one or more)'}</div><div class="chips" id="cAccts"></div></div>
      <div><textarea id="cText" rows="9" placeholder="What would you like to share?"></textarea><div class="counter" id="cCount"></div></div>
      <input id="cLink" placeholder="Link (optional — Facebook shows a link preview; Instagram links aren't clickable)" />
      <div><div class="drop" id="cDrop">Drop images / videos here or <u>browse</u> (up to 10)<input type="file" id="cFile" accept="image/*,video/*" multiple hidden></div>
        <div class="media-list" id="cMedia" style="margin-top:8px"></div></div>
      <div class="warnings" id="cWarn"></div>
      <div class="when-box">
        <div class="tabs" id="cMode">
          <button data-m="queue">Add to queue</button><button data-m="schedule">Pick a time</button><button data-m="now">Post now</button>
        </div>
        <div id="cWhen"></div>
      </div>
      <div class="comp-foot">
        <button class="btn" id="cDraft">Save as draft</button>
        <button class="btn primary" id="cSubmit">Schedule</button>
      </div>
    </div>
    <div class="comp-side"><h3>Preview</h3><div id="cPreview"></div></div>
  </div>`;

  const text = $('#cText', dlg), link = $('#cLink', dlg);
  text.value = st.text; link.value = st.link;

  const selected = () => state.accounts.filter((a) => st.accounts.has(a.id));
  const drawAccounts = () => {
    $('#cAccts', dlg).innerHTML = state.accounts.map((a) => `<div class="chip ${st.accounts.has(a.id) ? 'on' : ''} ${a.active ? '' : 'off'}" data-id="${a.id}">${avatar(a, 22)}${esc(a.username ? '@' + a.username : a.name)}</div>`).join('');
    $('#cAccts', dlg).querySelectorAll('.chip').forEach((c) => c.onclick = () => {
      const id = Number(c.dataset.id);
      if (editing) st.accounts = new Set([id]);
      else st.accounts.has(id) ? st.accounts.delete(id) : st.accounts.add(id);
      drawAccounts(); draw();
    });
  };
  const drawMedia = () => {
    $('#cMedia', dlg).innerHTML = st.media.map((m, i) => `<div class="media-item">${m.type === 'video' ? `<video src="${esc(mediaSrc(m))}" muted></video>` : `<img src="${esc(mediaSrc(m))}" alt="">`}<button data-i="${i}" title="Remove">×</button></div>`).join('');
    $('#cMedia', dlg).querySelectorAll('button').forEach((b) => b.onclick = () => { st.media.splice(Number(b.dataset.i), 1); drawMedia(); draw(); });
  };
  const drawWhen = () => {
    $('#cMode', dlg).querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === st.mode));
    const w = $('#cWhen', dlg);
    if (st.mode === 'schedule') {
      w.innerHTML = `<input type="datetime-local" id="cAt" value="${toLocalInput(st.at)}">`;
      $('#cAt', dlg).onchange = (e) => { st.at = new Date(e.target.value); };
    } else if (st.mode === 'queue') w.innerHTML = '<div class="muted small">Goes into the next open time slot of each account\'s posting schedule (set slots on the Accounts page).</div>';
    else w.innerHTML = '<div class="muted small">Publishes immediately to every selected account.</div>';
    $('#cSubmit', dlg).textContent = st.mode === 'now' ? 'Publish now' : st.mode === 'queue' ? 'Add to queue' : 'Schedule';
  };
  const draw = () => {
    st.text = text.value; st.link = link.value.trim();
    const sel = selected();
    const plats = [...new Set(sel.map((a) => a.platform))];
    $('#cCount', dlg).innerHTML = plats.map((p) => `<span class="${st.text.length > LIMITS[p] ? 'over' : ''}">${PLATFORM_NAME[p]}: ${st.text.length.toLocaleString()} / ${LIMITS[p].toLocaleString()}</span>`).join('')
      + (plats.includes('instagram') ? `<span class="${(st.text.match(/#[\p{L}\p{N}_]+/gu) || []).length > 30 ? 'over' : ''}">#: ${(st.text.match(/#[\p{L}\p{N}_]+/gu) || []).length}/30</span>` : '');
    const warn = [];
    if (plats.includes('instagram') && !st.media.length) warn.push('Instagram needs at least one image or video.');
    if (plats.includes('facebook') && st.media.length > 1 && st.media.some((m) => m.type === 'video')) warn.push('Facebook multi-media posts can only contain photos.');
    if (st.media.length > 10) warn.push('At most 10 media items.');
    $('#cWarn', dlg).innerHTML = warn.map((w) => `<div>${esc(w)}</div>`).join('');
    $('#cPreview', dlg).innerHTML = sel.length ? sel.map((a) => {
      const m0 = st.media[0];
      const media = m0 ? `<div class="pm ${a.platform === 'instagram' ? 'square' : ''}">${m0.type === 'video' ? `<video src="${esc(mediaSrc(m0))}" muted></video>` : `<img src="${esc(mediaSrc(m0))}" alt="">`}</div>${st.media.length > 1 ? `<div class="small muted" style="padding:4px 10px">+${st.media.length - 1} more</div>` : ''}` : '';
      const body = `<div class="pt">${esc(st.text) || '<span class="muted">Your text…</span>'}</div>`;
      return `<div class="preview"><div class="ph">${avatar(a, 28)} ${esc(a.username ? a.username : a.name)} <span class="muted small" style="font-weight:400">· ${PLATFORM_NAME[a.platform]}</span></div>
        ${a.platform === 'instagram' ? media + body : body + media + (st.link && !st.media.length ? `<div class="plink">🔗 ${esc(st.link)}</div>` : '')}</div>`;
    }).join('') : '<div class="muted">Select an account to see a preview.</div>';
  };

  const uploadFiles = guard(async (files) => {
    if (!files.length) return;
    const fd = new FormData();
    [...files].slice(0, 10 - st.media.length).forEach((f) => fd.append('files', f));
    $('#cDrop', dlg).firstChild.textContent = 'Uploading… ';
    const added = await api('/api/media', { method: 'POST', body: fd });
    st.media.push(...added);
    $('#cDrop', dlg).firstChild.textContent = 'Drop images / videos here or ';
    drawMedia(); draw();
  });
  const drop = $('#cDrop', dlg);
  drop.onclick = () => $('#cFile', dlg).click();
  $('#cFile', dlg).onchange = (e) => uploadFiles(e.target.files);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); uploadFiles(e.dataTransfer.files); };
  text.oninput = draw; link.oninput = draw;
  $('#cMode', dlg).querySelectorAll('button').forEach((b) => b.onclick = () => { st.mode = b.dataset.m; drawWhen(); });
  $('#cClose', dlg).onclick = () => dlg.close();

  const submit = (mode) => guard(async (e) => {
    const btn = e.target;
    draw();
    if (!st.accounts.size) throw new Error('Select at least one account.');
    const body = { text: st.text, link: st.link || null, media: st.media, mode, scheduled_at: mode === 'schedule' || mode === 'draft' ? st.at?.toISOString() : null };
    btn.disabled = true;
    try {
      let res;
      if (editing) res = [await api(`/api/posts/${post.id}`, { method: 'PUT', body: { ...body, account_id: [...st.accounts][0] } })];
      else res = await api('/api/posts', { method: 'POST', body: { ...body, account_ids: [...st.accounts] } });
      const failed = res.filter((p) => p.status === 'failed');
      if (failed.length) toast(`${failed.length} post(s) failed: ${failed[0].error}`, true);
      else toast(mode === 'draft' ? 'Draft saved' : mode === 'now' ? 'Published!' : `Scheduled ${res.length} post${res.length > 1 ? 's' : ''}${res[0]?.scheduled_at ? ' — first at ' + new Date(res[0].scheduled_at).toLocaleString() : ''}`);
      dlg.close();
      loadCounts();
      route();
    } finally { btn.disabled = false; }
  });
  $('#cSubmit', dlg).onclick = (e) => submit(st.mode)(e);
  $('#cDraft', dlg).onclick = (e) => submit('draft')(e);

  drawAccounts(); drawMedia(); drawWhen(); draw();
  dlg.showModal();
  text.focus();
}

// ---------- accounts ----------
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

async function renderAccounts(main) {
  await loadAccounts();
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('connected')) toast(`Connected ${params.get('connected')} account(s)`);
  if (params.get('error')) toast(params.get('error'), true);
  const settings = await api('/api/settings');
  main.innerHTML = `<div class="page-head"><h1>Accounts</h1></div>
    <div class="grid2">
      <div class="card stack">
        <h2>Connect Facebook Pages &amp; Instagram</h2>
        <p class="muted" style="margin:0">Every Facebook Page you manage and any Instagram professional account linked to it will be added. See <a href="#/settings">Settings</a> for the one-time Meta app setup.</p>
        <div class="row"><a class="btn primary" href="/auth/meta/start">Log in with Facebook</a>
          ${settings.meta_app_id ? '' : '<span class="small muted">Needs your Meta App ID &amp; Secret in Settings first.</span>'}</div>
        <details><summary class="small">Or paste an access token (from Graph API Explorer)</summary>
          <div class="row" style="margin-top:8px"><input id="tok" class="grow" placeholder="EAAB…"><button class="btn" id="tokBtn">Connect</button></div></details>
      </div>
      <div class="card stack">
        <h2>Try it without connecting</h2>
        <p class="muted" style="margin:0">A simulated account "publishes" instantly without posting anywhere and produces sample metrics, so you can explore the queue and reports.</p>
        <div><button class="btn" id="testBtn">Add a test account</button></div>
      </div>
    </div>
    <h2 style="margin-top:24px">Connected (${state.accounts.length})</h2>
    <div class="stack" id="acctList">${state.accounts.map((a) => `
      <div class="card" data-id="${a.id}">
        <div class="row">${avatar(a, 34)}<div class="grow"><b>${esc(a.name)}</b> ${a.username ? `<span class="muted">@${esc(a.username)}</span>` : ''}<div class="small muted">${PLATFORM_NAME[a.platform]}${a.active ? '' : ' · paused'}</div></div>
          <button class="btn small" data-act="sched">Posting schedule</button>
          <button class="btn small" data-act="toggle">${a.active ? 'Pause' : 'Resume'}</button>
          <button class="btn small danger" data-act="remove">Remove</button></div>
        <div class="sched" hidden style="margin-top:14px"></div>
      </div>`).join('') || '<div class="card empty">No accounts yet.</div>'}</div>`;

  $('#tokBtn').onclick = guard(async () => {
    const r = await api('/api/accounts/meta-token', { method: 'POST', body: { token: $('#tok').value } });
    toast(`Connected ${r.length} account(s)`); renderAccounts(main);
  });
  $('#testBtn').onclick = guard(async () => {
    const name = prompt('Name for the test account', 'Test Brand');
    if (!name) return;
    await api('/api/accounts/test', { method: 'POST', body: { name } });
    renderAccounts(main);
  });
  main.querySelectorAll('#acctList .card[data-id]').forEach((card) => {
    const id = Number(card.dataset.id);
    const a = state.accounts.find((x) => x.id === id);
    card.querySelectorAll('[data-act]').forEach((b) => b.onclick = guard(async () => {
      if (b.dataset.act === 'toggle') { await api(`/api/accounts/${id}`, { method: 'PATCH', body: { active: !a.active } }); renderAccounts(main); }
      if (b.dataset.act === 'remove') {
        if (!confirm(`Remove ${a.label}? Its scheduled posts and drafts are deleted; published history is kept.`)) return;
        await api(`/api/accounts/${id}`, { method: 'DELETE' }); renderAccounts(main); loadCounts();
      }
      if (b.dataset.act === 'sched') {
        const box = card.querySelector('.sched');
        box.hidden = !box.hidden;
        if (!box.hidden) drawSchedule(box, id);
      }
    }));
  });
}

async function drawSchedule(box, id) {
  let slots = await api(`/api/accounts/${id}/slots`);
  const draw = () => {
    box.innerHTML = `<div class="slots">${DAYS.map((d, i) => `<div class="col"><b>${d}</b>${slots.filter((s) => s.weekday === i).sort((a, b) => a.time.localeCompare(b.time)).map((s) => `<div class="slot">${s.time}<button data-d="${i}" data-t="${s.time}" title="Remove">×</button></div>`).join('')}</div>`).join('')}</div>
      <div class="row" style="margin-top:10px"><input type="time" id="newT-${id}" value="09:00"><select id="newD-${id}"><option value="all">Every day</option><option value="wk">Weekdays</option><option value="we">Weekends</option>${DAYS.map((d, i) => `<option value="${i}">${d}</option>`).join('')}</select>
        <button class="btn small" data-a="add">Add time</button><span class="grow"></span>
        <button class="btn small" data-a="clear">Clear all</button><button class="btn small primary" data-a="save">Save schedule</button></div>
      <div class="small muted" style="margin-top:6px">After saving, already-queued posts can be re-packed into the new slots.</div>`;
    box.querySelectorAll('.slot button').forEach((b) => b.onclick = () => { slots = slots.filter((s) => !(s.weekday === Number(b.dataset.d) && s.time === b.dataset.t)); draw(); });
    box.querySelector('[data-a=add]').onclick = () => {
      const t = $(`#newT-${id}`).value, d = $(`#newD-${id}`).value;
      const days = d === 'all' ? [0, 1, 2, 3, 4, 5, 6] : d === 'wk' ? [1, 2, 3, 4, 5] : d === 'we' ? [0, 6] : [Number(d)];
      for (const w of days) if (!slots.some((s) => s.weekday === w && s.time === t)) slots.push({ weekday: w, time: t });
      draw();
    };
    box.querySelector('[data-a=clear]').onclick = () => { slots = []; draw(); };
    box.querySelector('[data-a=save]').onclick = guard(async () => {
      slots = await api(`/api/accounts/${id}/slots`, { method: 'PUT', body: { slots } });
      if (confirm('Schedule saved. Re-pack queued posts into the new time slots?')) {
        const r = await api(`/api/accounts/${id}/reshuffle`, { method: 'POST' });
        toast(`Moved ${r.moved} queued post(s)`);
      } else toast('Schedule saved');
      draw();
    });
  };
  draw();
}

// ---------- import ----------
const IMPORT_FIELDS = [['date', 'Date / time *'], ['time', 'Time (if separate)'], ['text', 'Post text *'], ['channel', 'Channel / profile'], ['platform', 'Network'], ['status', 'Status'], ['link', 'Link / permalink'], ['media', 'Media URL'], ['post_type', 'Post type'],
  ['reach', 'Reach'], ['impressions', 'Impressions / views'], ['likes', 'Likes / reactions'], ['comments', 'Comments'], ['shares', 'Shares'], ['saves', 'Saves'], ['clicks', 'Clicks'], ['engagements', 'Engagements (total)']];

async function renderImport(main) {
  main.innerHTML = `<div class="page-head"><h1>Import from Buffer</h1></div>
    <div class="card stack">
      <p style="margin:0">Bring your Buffer history and queue into this app so reports start with your past data.</p>
      <ol class="steps muted">
        <li>In Buffer, open <b>Analyze</b> → pick a channel → <b>Export</b> → CSV (repeat for each channel), and/or export your <b>Publish</b> posts.</li>
        <li>Upload each CSV here, check the column mapping, then import.</li>
        <li>Past posts become <b>Sent</b> history with their metrics. Future posts become <b>scheduled</b> (if the channel matches a connected account) or <b>drafts</b>.</li>
      </ol>
      <div class="row"><input type="file" id="csv" accept=".csv,text/csv"><button class="btn primary" id="prev">Preview</button></div>
    </div><div id="imp"></div>`;
  $('#prev').onclick = guard(async () => {
    const f = $('#csv').files[0];
    if (!f) throw new Error('Choose a CSV file first.');
    const fd = new FormData(); fd.append('file', f);
    const pv = await api('/api/import/preview', { method: 'POST', body: fd });
    drawImport(pv);
  });
}

function drawImport(pv) {
  const opt = (sel) => `<option value="">— none —</option>` + pv.headers.map((h) => `<option ${h === sel ? 'selected' : ''}>${esc(h)}</option>`).join('');
  $('#imp').innerHTML = `<div class="card stack" style="margin-top:16px">
    <h2>${pv.total.toLocaleString()} rows found — map the columns</h2>
    <div class="grid2">${IMPORT_FIELDS.map(([k, l]) => `<label class="field small">${l}<select data-f="${k}">${opt(pv.mapping[k])}</select></label>`).join('')}</div>
    <div class="grid2">
      <label class="field small">Channel name if the file has no channel column<input id="defCh" placeholder="e.g. Instagram: @mybrand"></label>
      <label class="field small">Network if not in the file<select id="defPl"><option value="">auto-detect</option><option value="instagram">Instagram</option><option value="facebook">Facebook</option><option value="linkedin">LinkedIn</option><option value="twitter">X / Twitter</option></select></label>
    </div>
    <div><h3>Match channels to connected accounts</h3><div id="chMap" class="stack"></div></div>
    <label class="row small"><input type="checkbox" id="futDraft"> Import future posts as drafts instead of scheduling them</label>
    <details><summary class="small">Sample rows</summary><div style="overflow:auto"><table><tr>${pv.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${pv.sample.map((r) => `<tr>${pv.headers.map((h) => `<td class="clip">${esc(r[h])}</td>`).join('')}</tr>`).join('')}</table></div></details>
    <div><button class="btn primary" id="doImp">Import ${pv.total.toLocaleString()} rows</button></div>
    <div id="impRes"></div></div>`;
  const drawCh = () => {
    const chCol = $('#imp select[data-f=channel]').value;
    const chans = chCol ? [...new Set(pv.sample.map((r) => r[chCol]).concat(pv.channels))].filter(Boolean) : [$('#defCh').value || 'Buffer import'];
    $('#chMap').innerHTML = chans.map((c) => `<div class="row"><span class="grow">${esc(c)}</span><select data-ch="${esc(c)}"><option value="">Auto-match / keep as history only</option>${state.accounts.map((a) => `<option value="${a.id}">${esc(a.label)}</option>`).join('')}</select></div>`).join('');
  };
  drawCh();
  $('#imp select[data-f=channel]').onchange = drawCh;
  $('#defCh').oninput = drawCh;
  $('#doImp').onclick = guard(async (e) => {
    const mapping = {};
    $('#imp').querySelectorAll('select[data-f]').forEach((s) => { if (s.value) mapping[s.dataset.f] = s.value; });
    if (!mapping.date && !mapping.text) throw new Error('Map at least the date or the text column.');
    const accountMap = {};
    $('#chMap').querySelectorAll('select').forEach((s) => { if (s.value) accountMap[s.dataset.ch] = Number(s.value); });
    e.target.disabled = true;
    const r = await api('/api/import/commit', { method: 'POST', body: { token: pv.token, mapping, accountMap, defaultChannel: $('#defCh').value || null, defaultPlatform: $('#defPl').value || null, futureAs: $('#futDraft').checked ? 'draft' : 'scheduled' } });
    $('#impRes').innerHTML = `<div class="card" style="background:var(--ok-soft)">Imported <b>${r.published}</b> published posts, <b>${r.scheduled}</b> scheduled, <b>${r.drafts}</b> drafts. Skipped ${r.skipped} (empty or already imported). <a href="#/reports">See reports →</a></div>`;
    loadCounts();
  });
}

// ---------- settings ----------
async function renderSettings(main) {
  const s = await api('/api/settings');
  const logRows = await api('/api/log');
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('error')) toast(params.get('error'), true);
  main.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
    <div class="grid2">
      <div class="card stack">
        <h2>Meta (Facebook + Instagram) app</h2>
        <label class="field">App ID<input id="s_id" value="${esc(s.meta_app_id)}"></label>
        <label class="field">App Secret<input id="s_secret" type="password" value="${esc(s.meta_app_secret)}" autocomplete="off"></label>
        <label class="field">Graph API version<input id="s_ver" value="${esc(s.graph_version)}"></label>
        <h2 style="margin-top:8px">Scheduling &amp; metrics</h2>
        <label class="field">Publish late posts if the app was off, up to (hours)<input id="s_late" type="number" min="0" value="${esc(s.late_window_hours)}"></label>
        <label class="field">Refresh metrics for posts from the last (days)<input id="s_days" type="number" min="1" value="${esc(s.metrics_days)}"></label>
        <label class="field">Refresh metrics every (hours)<input id="s_int" type="number" min="1" value="${esc(s.metrics_interval_hours)}"></label>
        <div><button class="btn primary" id="sSave">Save settings</button></div>
      </div>
      <div class="card">
        <h2>One-time Meta setup (about 10 minutes)</h2>
        <ol class="steps">
          <li>Your Instagram account must be a <b>Business or Creator</b> account linked to a <b>Facebook Page</b>.</li>
          <li>Go to <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">developers.facebook.com/apps</a> → <b>Create app</b> → type <b>Business</b> (or use case “Other”).</li>
          <li>Add the products <b>Facebook Login for Business</b> (or Facebook Login) and <b>Instagram Graph API</b>.</li>
          <li>Under Facebook Login › Settings, add the valid OAuth redirect URI:<br><code>${esc(s.redirect_uri)}</code></li>
          <li>Copy the <b>App ID</b> and <b>App Secret</b> (App settings › Basic) into the form here and save.</li>
          <li>Open <a href="#/accounts">Accounts</a> → <b>Log in with Facebook</b>, and grant access to your Pages and Instagram accounts.</li>
        </ol>
        <p class="muted small">The app can stay in <b>Development</b> mode as long as only you (an app admin) use it, so no App Review is required. Page tokens obtained this way don't expire unless you change your password or remove the app.</p>
        <p class="muted small">Login not working? Use Graph API Explorer: select your app, add the permissions <code>pages_show_list, pages_read_engagement, pages_manage_posts, read_insights, instagram_basic, instagram_content_publish, instagram_manage_insights, business_management</code>, generate a token and paste it on the Accounts page.</p>
      </div>
    </div>
    <div class="card" style="margin-top:16px"><h2>Activity log</h2>
      <table>${logRows.map((r) => `<tr><td class="small muted" style="white-space:nowrap">${new Date(r.at).toLocaleString()}</td><td class="small ${r.level === 'error' ? 'down' : ''}">${esc(r.message)}</td></tr>`).join('') || '<tr><td class="muted">Nothing yet.</td></tr>'}</table></div>`;
  $('#sSave').onclick = guard(async () => {
    await api('/api/settings', { method: 'PUT', body: {
      meta_app_id: $('#s_id').value, meta_app_secret: $('#s_secret').value, graph_version: $('#s_ver').value,
      late_window_hours: $('#s_late').value, metrics_days: $('#s_days').value, metrics_interval_hours: $('#s_int').value,
    } });
    toast('Settings saved');
  });
}

// ---------- theme ----------
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
export const themePref = () => localStorage.getItem('theme') || 'system';

function applyTheme() {
  const pref = themePref();
  const resolved = pref === 'dark' || (pref === 'system' && darkQuery.matches) ? 'dark' : 'light';
  const changed = document.documentElement.dataset.theme !== resolved;
  document.documentElement.dataset.theme = resolved;
  document.querySelectorAll('#themeSwitch button').forEach((b) => {
    b.classList.toggle('on', b.dataset.theme === pref);
    b.setAttribute('aria-pressed', String(b.dataset.theme === pref));
  });
  // Charts read colors when drawn, so redraw the reports page on a real change.
  if (changed && location.hash.startsWith('#/reports')) route();
}

document.querySelectorAll('#themeSwitch button').forEach((b) => b.onclick = () => {
  localStorage.setItem('theme', b.dataset.theme);
  applyTheme();
});
darkQuery.addEventListener('change', () => { if (themePref() === 'system') applyTheme(); });
applyTheme();

// ---------- router ----------
async function route() {
  const name = (location.hash.replace(/^#\//, '').split('?')[0]) || 'queue';
  const view = views[name] || views.queue;
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === name));
  const main = $('#main');
  try { await view(main); } catch (e) { main.innerHTML = `<div class="card error-box">${esc(e.message)}</div>`; }
}

window.addEventListener('hashchange', route);
$('#newPostBtn').onclick = () => openComposer();
document.addEventListener('keydown', (e) => { if (e.key === 'n' && e.altKey) openComposer(); });
await loadAccounts();
loadCounts();
setInterval(loadCounts, 30_000);
route();
