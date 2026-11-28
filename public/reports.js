import { api, esc, fmt, pct, filterParams, filterLabel } from './app.js';

const charts = [];
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const PALETTE = ['#2f6fed', '#d6249f', '#1f9d55', '#f59f00', '#7c3aed', '#0ea5e9', '#e8590c', '#64748b'];
let rangeState = { preset: '30' };

function rangeDates() {
  const to = new Date();
  if (rangeState.preset === 'custom') {
    return { from: new Date(rangeState.from + 'T00:00'), to: new Date(new Date(rangeState.to + 'T00:00').getTime() + 86400_000) };
  }
  const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - Number(rangeState.preset) + 1);
  return { from, to: new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1) };
}

function delta(cur, prev, isRate) {
  if (cur == null || prev == null || prev === 0) return '<span class="muted">no prior data</span>';
  const d = (cur - prev) / prev;
  const cls = d >= 0 ? 'up' : 'down';
  return `<span class="${cls}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d * 100).toFixed(1)}%</span> <span class="muted">vs prev. period${isRate ? '' : ` (${fmt(prev)})`}</span>`;
}

export async function renderReports(main) {
  charts.splice(0).forEach((c) => c.destroy());
  const { from, to } = rangeDates();
  const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
  for (const [k, v] of Object.entries(filterParams())) q.set(k, v);
  if (rangeState.channel) q.set('channel', rangeState.channel);
  const r = await api(`/api/reports?${q}`);
  const t = r.totals, p = r.previous;

  const kpi = (label, key, val = t[key], isRate = false) => `<div class="card kpi"><div class="label">${label}</div>
    <div class="value">${isRate ? pct(val) : fmt(val)}</div><div class="delta">${delta(val, isRate ? p.engagement_rate : p[key], isRate)}</div></div>`;

  const heatMax = Math.max(1, ...r.heatmap.flat().map((c) => c.avg_engagements || 0));
  const heat = `<div class="heat"><div></div>${Array.from({ length: 24 }, (_, h) => `<div class="hl" style="justify-content:center">${h % 3 === 0 ? (h % 12 || 12) + (h < 12 ? 'a' : 'p') : ''}</div>`).join('')}
    ${r.heatmap.map((row, d) => `<div class="hl">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]}</div>${row.map((c, h) => `<div title="${c.posts} posts, avg ${fmt(c.avg_engagements)} engagements at ${h}:00" style="background:${c.posts ? `rgba(47,111,237,${0.12 + 0.88 * (c.avg_engagements || 0) / heatMax})` : 'var(--heat-empty)'};color:${(c.avg_engagements || 0) / heatMax > .5 ? '#fff' : 'var(--heat-text)'}">${c.posts ? fmt(Math.round(c.avg_engagements)) : ''}</div>`).join('')}`).join('')}</div>`;

  const groupTable = (rows, title) => `<table><tr><th>${title}</th><th class="num">Posts</th><th class="num">Reach</th><th class="num">Engagements</th><th class="num">Avg eng./post</th><th class="num">Eng. rate</th></tr>
    ${rows.map((g) => `<tr><td>${esc(g.key)}</td><td class="num">${fmt(g.posts)}</td><td class="num">${fmt(g.reach)}</td><td class="num">${fmt(g.engagements)}</td><td class="num">${fmt(g.avg_engagements)}</td><td class="num">${pct(g.engagement_rate)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No data</td></tr>'}</table>`;

  const best = r.heatmap.flatMap((row, d) => row.map((c, h) => ({ d, h, ...c }))).filter((c) => c.posts >= 2).sort((a, b) => b.avg_engagements - a.avg_engagements).slice(0, 3);

  main.innerHTML = `<div class="page-head"><div><h1>Reports</h1><div class="muted">${from.toLocaleDateString()} – ${new Date(to.getTime() - 1).toLocaleDateString()}${filterLabel() ? ` · ${esc(filterLabel())} (change in the sidebar)` : ' · all businesses'}</div></div>
    <div class="row">
      <div class="tabs" id="rPreset">${[['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months'], ['custom', 'Custom']].map(([k, l]) => `<button data-k="${k}" class="${rangeState.preset === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <span id="rCustom" ${rangeState.preset === 'custom' ? '' : 'hidden'}><input type="date" id="rFrom" value="${rangeState.from || from.toLocaleDateString('en-CA')}"> – <input type="date" id="rTo" value="${rangeState.to || new Date(to - 1).toLocaleDateString('en-CA')}"> <button class="btn small" id="rApply">Apply</button></span>
      <select id="rChannel"><option value="">All channels</option>${r.channels.map((c) => `<option ${c === rangeState.channel ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
      <a class="btn" href="/api/reports/export.csv?${q}">Export CSV</a>
    </div></div>

    <div class="kpis">
      ${kpi('Posts', 'posts')}${kpi('Reach', 'reach')}${kpi('Impressions / views', 'impressions')}${kpi('Engagements', 'engagements')}
      ${kpi('Engagement rate', 'engagement_rate', t.engagement_rate, true)}${kpi('Likes', 'likes')}${kpi('Comments', 'comments')}${kpi('Shares', 'shares')}${kpi('Saves', 'saves')}${kpi('Link clicks', 'clicks')}
    </div>

    <div class="grid2">
      <div class="card"><h2>Reach &amp; engagement over time</h2><div class="chart-box"><canvas id="cDaily"></canvas></div></div>
      <div class="card"><h2>Audience growth</h2>${r.followers.length ? `<div class="chart-box"><canvas id="cFollowers"></canvas></div>
        <div class="row small" style="margin-top:8px">${r.followers.map((f) => `<span>${esc(f.label)}: <b>${fmt(f.end)}</b> <span class="${f.change >= 0 ? 'up' : 'down'}">${f.change >= 0 ? '+' : ''}${fmt(f.change)}</span></span>`).join(' · ')}</div>`
        : '<div class="empty">Follower counts are recorded each time metrics refresh. Growth appears after a few days.</div>'}</div>
    </div>

    ${filterLabel() ? '' : `<div class="card" style="margin-top:16px"><h2>By business</h2>${groupTable(r.by_business, 'Business')}</div>`}
    <div class="grid2" style="margin-top:16px">
      <div class="card"><h2>By channel</h2>${groupTable(r.by_channel, 'Channel')}</div>
      <div class="card"><h2>By post type</h2>${groupTable(r.by_type, 'Type')}</div>
    </div>

    <div class="card" style="margin-top:16px"><h2>Best time to post</h2>
      <div class="muted small" style="margin-bottom:10px">Average engagements per post by day and hour you published (local time).${best.length ? ` Top slots: ${best.map((b) => `<b>${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][b.d]} ${b.h % 12 || 12}${b.h < 12 ? 'am' : 'pm'}</b>`).join(', ')}.` : ''}</div>
      ${heat}</div>

    <div class="card" style="margin-top:16px"><h2>Top posts</h2>
      <div style="overflow:auto"><table><tr><th>Post</th><th>Channel</th><th>Published</th><th class="num">Reach</th><th class="num">Likes</th><th class="num">Comments</th><th class="num">Shares</th><th class="num">Saves</th><th class="num">Eng.</th><th class="num">Rate</th></tr>
      ${r.top_posts.map((x) => `<tr><td class="clip" title="${esc(x.text)}">${x.permalink ? `<a href="${esc(x.permalink)}" target="_blank" rel="noopener">${esc(x.text.slice(0, 90) || '(no text)')}</a>` : esc(x.text.slice(0, 90) || '(no text)')}</td>
        <td class="small">${esc(x.channel_label)}</td><td class="small" style="white-space:nowrap">${new Date(x.published_at).toLocaleDateString()}</td>
        <td class="num">${fmt(x.reach)}</td><td class="num">${fmt(x.likes)}</td><td class="num">${fmt(x.comments)}</td><td class="num">${fmt(x.shares)}</td><td class="num">${fmt(x.saves)}</td><td class="num"><b>${fmt(x.engagements)}</b></td><td class="num">${pct(x.engagement_rate)}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No published posts in this period.</td></tr>'}
      </table></div></div>`;

  // controls
  main.querySelectorAll('#rPreset button').forEach((b) => b.onclick = () => {
    rangeState.preset = b.dataset.k;
    if (b.dataset.k === 'custom') { main.querySelector('#rCustom').hidden = false; main.querySelectorAll('#rPreset button').forEach((x) => x.classList.toggle('on', x === b)); return; }
    renderReports(main);
  });
  const apply = main.querySelector('#rApply');
  if (apply) apply.onclick = () => { rangeState = { ...rangeState, preset: 'custom', from: main.querySelector('#rFrom').value, to: main.querySelector('#rTo').value }; renderReports(main); };
  main.querySelector('#rChannel').onchange = (e) => { rangeState.channel = e.target.value || null; renderReports(main); };

  if (!window.Chart) return;
  Chart.defaults.font.family = css('font-family') || 'system-ui';
  Chart.defaults.color = css('--muted');
  Chart.defaults.borderColor = css('--line');
  const labels = r.daily.map((d) => new Date(d.date + 'T00:00').toLocaleDateString([], { month: 'short', day: 'numeric' }));
  charts.push(new Chart(main.querySelector('#cDaily'), {
    data: {
      labels,
      datasets: [
        { type: 'line', label: 'Reach', data: r.daily.map((d) => d.reach), borderColor: PALETTE[0], backgroundColor: 'rgba(47,111,237,.1)', fill: true, tension: .3, yAxisID: 'y', pointRadius: 0 },
        { type: 'line', label: 'Engagements', data: r.daily.map((d) => d.engagements), borderColor: PALETTE[1], tension: .3, yAxisID: 'y1', pointRadius: 0 },
        { type: 'bar', label: 'Posts', data: r.daily.map((d) => d.posts), backgroundColor: document.documentElement.dataset.theme === 'dark' ? 'rgba(154,163,181,.3)' : 'rgba(100,116,139,.25)', yAxisID: 'y2' },
      ],
    },
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: { y: { beginAtZero: true, title: { display: true, text: 'Reach' } }, y1: { beginAtZero: true, position: 'right', grid: { display: false }, title: { display: true, text: 'Engagements' } }, y2: { display: false, beginAtZero: true, max: Math.max(4, ...r.daily.map((d) => d.posts)) * 3 }, x: { grid: { display: false }, ticks: { maxTicksLimit: 12 } } },
    },
  }));
  const fc = main.querySelector('#cFollowers');
  if (fc) {
    const dates = [...new Set(r.followers.flatMap((f) => f.series.map((s) => s.date)))].sort();
    charts.push(new Chart(fc, {
      type: 'line',
      data: { labels: dates.map((d) => new Date(d + 'T00:00').toLocaleDateString([], { month: 'short', day: 'numeric' })),
        datasets: r.followers.map((f, i) => ({ label: f.label, data: dates.map((d) => f.series.find((s) => s.date === d)?.followers ?? null), borderColor: PALETTE[i % PALETTE.length], spanGaps: true, tension: .3, pointRadius: 2 })) },
      options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { x: { grid: { display: false } } } },
    }));
  }
}
