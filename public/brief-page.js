// Daily brief (#963, ?brief=1): the brief's sections above the decide page's list. Read-only: this file renders text
// from GET /api/brief and sends nothing. The decisions themselves are the decide page's rows below, with the strip's
// own buttons (public/decide-page.js, taskRow), so nothing here can approve or answer anything.
(function (root) {
  /** One section: its title and its lines, escaped. The decisions section shows its count line only (rows are below). */
  function sectionHtml(s, esc) {
    const lines = s.id === 'decisions' ? s.lines.slice(0, 1) : s.lines;
    const link = s.link && s.id === 'stale' ? ` <a class="brief-link" href="${esc(s.link)}">open the list ▸</a>` : '';
    return `<div class="brief-section" data-brief="${esc(s.id)}"><div class="brief-title">${esc(s.title)}${link}</div>`
      + lines.map((l, i) => `<div class="brief-line${s.id === 'numbers' && i === lines.length - 1 ? ' brief-note' : ''}">${esc(l)}</div>`).join('') + '</div>';
  }
  /** The whole brief (pure). `b` = GET /api/brief; null = nothing read yet. */
  function renderBrief(b, { esc }) {
    if (!b || !Array.isArray(b.sections)) return { header: 'reading…', html: '' };
    return { header: `since ${String(b.since).slice(0, 16).replace('T', ' ')}Z`, html: b.sections.map((s) => sectionHtml(s, esc)).join('') };
  }
  const api = { renderBrief, sectionHtml };
  root.BoardBrief = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
