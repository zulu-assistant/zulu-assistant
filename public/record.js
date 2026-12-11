// #994: the track record page (read-only). It renders counts from GET /api/track-record as TEXT nodes only (never
// markup built from data), no links built from data, nothing to type into. It sends nothing but the read.
(() => {
  const $ = (id) => document.getElementById(id);
  const cell = (tr, text, cls) => { const td = document.createElement('td'); td.textContent = String(text ?? ''); if (cls) td.className = cls; tr.appendChild(td); };
  const head = (table, names) => {
    table.textContent = '';
    const tr = document.createElement('tr');
    for (const [n, cls] of names) { const th = document.createElement('th'); th.textContent = n; if (cls) th.className = cls; tr.appendChild(th); }
    table.appendChild(tr);
  };
  const mins = (s) => (s && s.median != null ? `${Math.round(s.median * 10) / 10} / ${Math.round(s.p90 * 10) / 10}` : '—');
  const COUNTS = [['filed'], ['approved'], ['ran'], ['declined'], ['withdrawn'], ['expired unused'], ['disputed'], ['owner changed', 'pair'], ['sent back by MC before it', 'pair'], ['may be a fix'], ['agents'], ['decide min median / p90']];
  const countCells = (tr, r) => {
    for (const k of ['filed', 'approved', 'ran', 'declined', 'withdrawn', 'expiredUnused', 'disputed']) cell(tr, r[k]);
    cell(tr, r.ownerChanged, 'pair'); cell(tr, r.sentBack, 'pair'); cell(tr, r.mayBeFix);
  };
  async function load(days) {
    for (const b of document.querySelectorAll('button[data-days]')) b.setAttribute('aria-pressed', String(Number(b.dataset.days) === days));
    let j;
    try { const r = await fetch(`/api/track-record?days=${days}`); j = await r.json(); if (!r.ok) throw new Error(j.msg || `HTTP ${r.status}`); }
    catch (e) { $('tr-meta').textContent = `not read: ${e.message}`; return; }
    $('tr-meta').textContent = `last ${j.days} days · read ${String(j.at).slice(0, 16).replace('T', ' ')}Z · ${j.receiptLines} receipt lines`;
    const c = $('tr-classes'); head(c, [['class / shape', 'l'], ...COUNTS]);
    for (const r of j.classes || []) { const tr = document.createElement('tr'); cell(tr, `${r.cls}/${r.subShape}`, 'l'); countCells(tr, r); cell(tr, r.agents); cell(tr, mins(r.decideMinutes)); c.appendChild(tr); }
    const rp = $('tr-repos'); head(rp, [['repository', 'l'], ['hosted checks', 'l'], ['filed'], ['owner changed', 'pair'], ['sent back by MC before it', 'pair']]);
    for (const [label, list] of [['yes', j.repos?.withChecks], ['none', j.repos?.withoutChecks], ['not read', j.repos?.unknown]]) {
      for (const r of list || []) { const tr = document.createElement('tr'); cell(tr, r.repo, 'l'); cell(tr, label, 'l'); cell(tr, r.filed); cell(tr, r.ownerChanged, 'pair'); cell(tr, r.sentBack, 'pair'); rp.appendChild(tr); }
    }
    const a = $('tr-agents'); head(a, [['agent', 'l'], ['class', 'l'], ...COUNTS.slice(0, 10), ['decide min median / p90']]);
    for (const r of j.agents || []) { const tr = document.createElement('tr'); cell(tr, r.agent || '(none)', 'l'); cell(tr, r.cls, 'l'); countCells(tr, r); cell(tr, mins(r.decideMinutes)); a.appendChild(tr); }
  }
  for (const b of document.querySelectorAll('button[data-days]')) b.addEventListener('click', () => load(Number(b.dataset.days)));
  load(30);
})();
