export const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
export const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
export function append(parent, ...children) {
  for (const child of children.flat()) if (child) parent.append(child);
  return parent;
}
export function button(text, action, className = 'button') {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
export function fmt(value, suffix = '') {
  return value === null || value === undefined || !Number.isFinite(value) ? 'Not available' : `${number.format(value)}${suffix}`;
}
export function textValue(value) {
  if (value === null || value === undefined) return 'Not available';
  if (typeof value === 'number') return fmt(value);
  if (Array.isArray(value)) return value.map(textValue).join(' · ');
  return String(value);
}
export function table(headers, rows, captionText) {
  const wrapper = el('div', 'table-wrap');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', captionText);
  const node = el('table');
  if (captionText) node.append(el('caption', '', captionText));
  const header = el('tr');
  headers.forEach((label) => { const th = el('th', '', label); th.scope = 'col'; header.append(th); });
  node.append(append(el('thead'), header));
  const body = el('tbody');
  rows.forEach((values) => {
    const tr = el('tr');
    values.forEach((value) => {
      const td = el('td');
      if (value instanceof Node) td.append(value); else td.textContent = textValue(value);
      tr.append(td);
    });
    body.append(tr);
  });
  if (!rows.length) {
    const td = el('td', '', 'No rows available for this view.');
    td.colSpan = headers.length;
    body.append(append(el('tr'), td));
  }
  node.append(body);
  wrapper.append(node);
  return wrapper;
}
export function panel(title, description) {
  const node = el('section', 'panel');
  const heading = el('div', 'panel-header');
  const copy = append(el('div'), el('h2', '', title));
  if (description) copy.append(el('p', 'muted', description));
  heading.append(copy);
  node.append(heading);
  return node;
}
export function notice(text, neutral = false) { return el('div', neutral ? 'notice neutral' : 'notice', text); }
export function pill(text, kind = '') { return el('span', `pill ${kind}`, text); }
export function metric(label, value, note) {
  return append(el('section', 'metric'), el('span', 'metric-label', label), el('div', 'metric-value', value), el('span', 'metric-note', note));
}
const paginationScopes = new WeakMap();
let nextPaginationScope = 0;
export function pagination(state, count, pageKey, rerender) {
  const pages = Math.max(1, Math.ceil(count / 25));
  state[pageKey] = Math.min(state[pageKey], pages);
  const bar = el('div', 'pagination');
  if (!paginationScopes.has(state)) paginationScopes.set(state, ++nextPaginationScope);
  bar.dataset.focusKey = `pagination-${paginationScopes.get(state)}-${pageKey}`;
  bar.tabIndex = -1;
  bar.append(el('span', 'count', `${integer.format(count)} records · 25 per page`));
  const prev = button('Previous', () => { state[pageKey]--; rerender(); });
  const next = button('Next', () => { state[pageKey]++; rerender(); });
  prev.dataset.focusKey = `${bar.dataset.focusKey}-previous`;
  next.dataset.focusKey = `${bar.dataset.focusKey}-next`;
  prev.disabled = state[pageKey] <= 1;
  next.disabled = state[pageKey] >= pages;
  bar.append(prev, el('span', '', `Page ${state[pageKey]} of ${pages}`), next);
  return bar;
}
export function download(filename, value) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = el('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
