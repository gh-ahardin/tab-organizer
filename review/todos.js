import { CORE4, TIMES, FILTERS, ageDays } from '../lib/todo-client.js';

const PERSONAL_AREAS = ['Body', 'Being', 'Balance', 'Business'];
const STALE_DAYS = 60;
const CONF_RANK = { high: 0, medium: 1, low: 2 };
const PRIORITY = { Critical: 'high', Important: 'medium', Later: 'low' };

let tabMap = new Map();
let items = [];                    // to-do items, each { ...fields, include, exported }
let reference = [];
let readLater = [];
let doneOrStale = [];
let alreadyListed = [];
let totalTabs = 0;

const refSelected = new Set();     // reference tabs to bookmark (other tabs are always bookmarked, except done/stale)
const dropSelected = new Set();    // read-later tabs to close (keep=false)
const doneSelected = new Set();    // done/stale tabs to close
const listedSelected = new Set();  // tabs of to-dos already on the user's list
const closedIds = new Set();       // tabs closed from this page

// ── Load ───────────────────────────────────────────────────────────

async function init() {
  const stored = await chrome.storage.session.get(['todoResult', 'todoTabData']);
  if (!stored.todoResult || !stored.todoTabData) {
    showError('No to-do data found. Run "Find to-dos in my tabs" from the toolbar icon.');
    return;
  }

  const result = stored.todoResult;
  const tabs = stored.todoTabData;
  tabMap = new Map(tabs.map(t => [t.id, t]));
  totalTabs = tabs.length;

  const valid = id => tabMap.has(id);
  items = (result.todos || []).map(t => ({
    ...t,
    tab_ids: (t.tab_ids || []).filter(valid),
    include: true,
    exported: false
  })).filter(t => t.tab_ids.length);

  reference = (result.reference || []).filter(r => valid(r.tab_id));
  readLater = (result.read_later || []).filter(r => valid(r.tab_id));
  doneOrStale = (result.done_or_stale || []).filter(r => valid(r.tab_id));
  alreadyListed = (result.already_listed || [])
    .map(a => ({ ...a, tab_ids: (a.tab_ids || []).filter(valid) }))
    .filter(a => a.tab_ids.length);

  // Read-later tabs worth keeping become one to-do instead of N.
  const keepIds = readLater.filter(r => r.keep).map(r => r.tab_id);
  if (keepIds.length) {
    items.push({
      id: 'read-later',
      title: `Read: ${keepIds.length} saved article${keepIds.length === 1 ? '' : 's'}`,
      next_action: 'Pick the one saved article that matters most and read it',
      core4: 'Being',
      time: 'Later',
      filter: 'Defer',
      how: '',
      due: '',
      est_min: Math.min(keepIds.length * 10, 600),
      tab_ids: keepIds,
      confidence: 'medium',
      why: 'Articles and videos you kept open to read',
      include: true,
      exported: false
    });
  }

  reference.forEach(r => refSelected.add(r.tab_id));
  readLater.filter(r => !r.keep).forEach(r => dropSelected.add(r.tab_id));
  doneOrStale.forEach(r => doneSelected.add(r.tab_id));
  alreadyListed.forEach(a => a.tab_ids.forEach(id => listedSelected.add(id)));

  if (Array.isArray(result.warnings) && result.warnings.length) {
    const box = document.getElementById('warnings');
    box.innerHTML = result.warnings.map(w => `&#9888;&#65039; ${escHtml(w)}`).join('<br>');
    box.classList.remove('hidden');
  }

  renderTodos();
  renderListed();
  renderReference();
  renderReadLater();
  renderDone();
  refresh();

  ['btn-sheet', 'btn-reminders', 'btn-work'].forEach(id => { document.getElementById(id).disabled = false; });
  document.getElementById('loading-state').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  document.getElementById('stats-row').classList.remove('hidden');
}

// ── To-do rendering ────────────────────────────────────────────────

function sortItems(list) {
  return [...list].sort((a, b) =>
    TIMES.indexOf(a.time) - TIMES.indexOf(b.time) ||
    (CONF_RANK[a.confidence] ?? 2) - (CONF_RANK[b.confidence] ?? 2));
}

function renderTodos() {
  const personal = document.getElementById('personal-list');
  const work = document.getElementById('work-list');
  personal.textContent = '';
  work.textContent = '';

  const frag = document.createDocumentFragment();
  let personalCount = 0;
  for (const area of PERSONAL_AREAS) {
    const inArea = sortItems(items.filter(i => i.core4 === area));
    if (!inArea.length) continue;
    personalCount += inArea.length;

    const section = document.createElement('div');
    section.className = 'group-section';
    const header = document.createElement('div');
    header.className = 'group-header';
    header.innerHTML = `
      <span class="group-name">${escHtml(area)}</span>
      <span class="group-count">${inArea.length} item${inArea.length === 1 ? '' : 's'}</span>
      <span class="chevron open">&#9656;</span>`;
    const body = document.createElement('div');
    body.className = 'area-tabs';
    inArea.forEach(item => body.appendChild(makeTodoCard(item)));
    header.addEventListener('click', () => {
      const open = body.style.display !== 'none';
      body.style.display = open ? 'none' : 'block';
      header.querySelector('.chevron').classList.toggle('open', !open);
    });
    section.append(header, body);
    frag.appendChild(section);
  }
  if (!personalCount) frag.appendChild(emptyNote('No personal to-dos.'));
  personal.appendChild(frag);

  const workItems = sortItems(items.filter(i => i.core4 === 'Work'));
  const wfrag = document.createDocumentFragment();
  workItems.forEach(item => wfrag.appendChild(makeTodoCard(item)));
  if (!workItems.length) wfrag.appendChild(emptyNote('No work to-dos.'));
  work.appendChild(wfrag);

  document.getElementById('todos-hint').textContent = `(${personalCount})`;
  document.getElementById('work-hint').textContent = `(${workItems.length})`;
}

function makeTodoCard(item) {
  const card = document.createElement('div');
  card.className = 'todo-card';
  card.classList.toggle('excluded', !item.include);

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = item.include;
  cb.title = 'Include this to-do in exports';
  cb.addEventListener('change', () => {
    item.include = cb.checked;
    card.classList.toggle('excluded', !item.include);
    refresh();
  });

  const body = document.createElement('div');
  body.className = 'todo-body';

  // Title + badges
  const titleRow = document.createElement('div');
  titleRow.className = 'todo-title-row';
  const title = document.createElement('input');
  title.type = 'text';
  title.className = 'todo-title';
  title.value = item.title;
  title.addEventListener('input', () => { item.title = title.value; });
  titleRow.appendChild(title);
  if (item.exported) {
    const ex = document.createElement('span');
    ex.className = 'exported-badge';
    ex.textContent = 'exported';
    titleRow.appendChild(ex);
  }
  const conf = document.createElement('span');
  conf.className = `conf-badge conf-${item.confidence}`;
  conf.textContent = item.confidence;
  conf.title = 'How sure Claude is that this is a real task';
  titleRow.appendChild(conf);

  // Next action
  const nextRow = document.createElement('div');
  nextRow.className = 'next-row';
  nextRow.innerHTML = '<span class="next-label">Next:</span>';
  const next = document.createElement('input');
  next.type = 'text';
  next.className = 'todo-next';
  next.value = item.next_action;
  next.addEventListener('input', () => { item.next_action = next.value; });
  nextRow.appendChild(next);

  // Dropdowns + meta
  const controls = document.createElement('div');
  controls.className = 'todo-controls';
  const timeSel = makeSelect(TIMES, item.time, 'Time', v => { item.time = v; renderTodos(); });
  timeSel.classList.add(`time-${item.time}`);
  controls.append(
    timeSel,
    makeSelect(FILTERS, item.filter, 'Filter', v => { item.filter = v; }),
    makeSelect(CORE4, item.core4, 'Core 4 area', v => { item.core4 = v; renderTodos(); refresh(); })
  );
  const metaBits = [];
  if (item.topic && item.id !== 'read-later') metaBits.push(`\u{1F4C1} ${item.topic}`);
  if (item.est_min) metaBits.push(`~${item.est_min} min`);
  if (item.due) metaBits.push(`due ${item.due}`);
  if (metaBits.length) {
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = metaBits.join(' · ');
    controls.appendChild(meta);
  }

  body.append(titleRow, nextRow, controls);

  if (item.how && (item.filter === 'Delegate' || item.filter === 'Automate')) {
    const how = document.createElement('div');
    how.className = 'todo-how';
    how.innerHTML = `<strong>How:</strong> ${escHtml(item.how)}`;
    body.appendChild(how);
  }
  if (item.why) {
    const why = document.createElement('div');
    why.className = 'todo-why';
    why.textContent = `Why: ${item.why}`;
    body.appendChild(why);
  }

  const chips = document.createElement('div');
  chips.className = 'tab-chips';
  item.tab_ids.forEach(id => {
    const tab = tabMap.get(id);
    if (tab) chips.appendChild(makeChip(tab));
  });
  body.appendChild(chips);

  card.append(cb, body);
  return card;
}

function makeSelect(options, value, label, onChange) {
  const sel = document.createElement('select');
  sel.title = label;
  sel.setAttribute('aria-label', label);
  options.forEach(o => {
    const opt = document.createElement('option');
    opt.value = o;
    opt.textContent = o;
    opt.selected = o === value;
    sel.appendChild(opt);
  });
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function makeChip(tab) {
  const a = document.createElement('a');
  a.className = 'tab-chip';
  a.href = tab.url;
  a.title = `${tab.title}\n${tab.url}`;
  const fav = makeFavicon(tab);
  if (fav) a.appendChild(fav);
  const text = document.createElement('span');
  text.className = 'chip-text';
  text.textContent = getDomain(tab.url);
  a.appendChild(text);
  a.addEventListener('click', e => { e.preventDefault(); focusTab(tab); });
  return a;
}

function makeFavicon(tab, cls) {
  const src = tab.favIconUrl || '';
  if (!/^(https:|data:image\/)/.test(src)) return null;
  const img = document.createElement('img');
  img.src = src;
  img.alt = '';
  if (cls) img.className = cls;
  img.addEventListener('error', () => img.remove());
  return img;
}

// Switch to the open tab rather than opening a duplicate; fall back to a new tab.
async function focusTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    chrome.tabs.create({ url: tab.url });
  }
}

// ── Bucket rendering ───────────────────────────────────────────────

function renderListed() {
  if (!alreadyListed.length) return;
  document.getElementById('listed-section').classList.remove('hidden');
  const container = document.getElementById('listed-list');
  const frag = document.createDocumentFragment();
  let n = 0;
  alreadyListed.forEach(a => a.tab_ids.forEach(id => {
    n++;
    frag.appendChild(makeTabRow(tabMap.get(id), {
      selected: listedSelected,
      note: `“${a.title}” matches: ${a.matches}`,
      title: 'Close this tab with the captured tabs'
    }));
  }));
  container.appendChild(frag);
  document.getElementById('listed-hint').textContent = `(${n} tabs)`;
}

function renderReference() {
  const container = document.getElementById('reference-list');
  const frag = document.createDocumentFragment();
  reference.forEach(r => frag.appendChild(makeTabRow(tabMap.get(r.tab_id), {
    selected: refSelected,
    note: withTopic(r.why, r.topic),
    title: 'Bookmark this tab',
    onChange: updateBookmarkButton
  })));
  if (!reference.length) frag.appendChild(emptyNote('Nothing here.'));
  container.appendChild(frag);
  document.getElementById('reference-hint').textContent = `(${reference.length})`;
}

function renderReadLater() {
  const container = document.getElementById('readlater-list');
  const frag = document.createDocumentFragment();
  // Kept articles first (they belong to the "Read" to-do), then drop suggestions.
  readLater.filter(r => r.keep).forEach(r => frag.appendChild(makeTabRow(tabMap.get(r.tab_id), {
    note: withTopic('Kept: part of the “Read” to-do', r.topic)
  })));
  readLater.filter(r => !r.keep).forEach(r => frag.appendChild(makeTabRow(tabMap.get(r.tab_id), {
    selected: dropSelected,
    note: withTopic('Suggest dropping it', r.topic),
    title: 'Close this tab with the captured tabs'
  })));
  if (!readLater.length) frag.appendChild(emptyNote('Nothing here.'));
  container.appendChild(frag);
  document.getElementById('readlater-hint').textContent = `(${readLater.length})`;
}

function renderDone() {
  const container = document.getElementById('done-list');
  const frag = document.createDocumentFragment();
  doneOrStale.forEach(r => frag.appendChild(makeTabRow(tabMap.get(r.tab_id), {
    selected: doneSelected,
    note: r.reason,
    title: 'Close this tab with the captured tabs'
  })));
  if (!doneOrStale.length) frag.appendChild(emptyNote('Nothing here.'));
  container.appendChild(frag);
  document.getElementById('done-hint').textContent = `(${doneOrStale.length})`;
}

// A tab row with an optional checkbox bound to `selected`.
function makeTabRow(tab, { selected, note, title, onChange } = {}) {
  const card = document.createElement('div');
  card.className = 'tab-card';
  card.dataset.cardId = tab.id;

  if (selected) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(tab.id);
    cb.title = title || '';
    card.classList.toggle('dimmed', !cb.checked);
    cb.addEventListener('change', () => {
      if (cb.checked) selected.add(tab.id); else selected.delete(tab.id);
      card.classList.toggle('dimmed', !cb.checked);
      if (onChange) onChange();
      refresh();
    });
    card.appendChild(cb);
  }

  const fav = makeFavicon(tab, 'tab-fav');
  if (fav) card.appendChild(fav);

  const info = document.createElement('div');
  info.className = 'tab-info';
  const link = document.createElement('a');
  link.className = 'tab-link';
  link.href = tab.url;
  link.innerHTML = `
    <div class="tab-title" title="${escHtml(tab.title)}">${escHtml(tab.title)}</div>
    <div class="tab-url" title="${escHtml(tab.url)}">${escHtml(getDomain(tab.url))}</div>`;
  link.addEventListener('click', e => { e.preventDefault(); focusTab(tab); });
  info.appendChild(link);
  if (note) {
    const n = document.createElement('div');
    n.className = 'tab-note';
    n.textContent = note;
    info.appendChild(n);
  }
  card.appendChild(info);

  const days = ageDays(tab.lastAccessed);
  if (days !== null && days >= STALE_DAYS) {
    const pill = document.createElement('span');
    pill.className = 'pill pill-old';
    pill.textContent = `${days} d old`;
    pill.title = `Opened ~${days} days ago`;
    card.appendChild(pill);
  }
  if (tab.pinned) {
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = 'pinned';
    card.appendChild(pill);
  }
  return card;
}

function withTopic(note, topic) {
  return topic ? `${note} · \u{1F4C1} ${topic}` : note;
}

function emptyNote(text) {
  const p = document.createElement('p');
  p.className = 'empty-note';
  p.textContent = text;
  return p;
}

// ── State → sidebar ────────────────────────────────────────────────

function closeCandidates() {
  const ids = new Set();
  items.filter(i => i.include && i.exported).forEach(i => i.tab_ids.forEach(id => ids.add(id)));
  [dropSelected, doneSelected, listedSelected].forEach(set => set.forEach(id => ids.add(id)));
  closedIds.forEach(id => ids.delete(id));
  return [...ids];
}

function refresh() {
  const toClose = closeCandidates().length;
  document.getElementById('stat-tabs').textContent = totalTabs;
  document.getElementById('stat-todos').textContent = items.filter(i => i.include).length;
  document.getElementById('stat-close').textContent = toClose;

  const btn = document.getElementById('btn-close');
  btn.textContent = toClose
    ? `✕ Close ${toClose} captured tab${toClose === 1 ? '' : 's'}`
    : '✕ Close captured tabs';
  btn.disabled = toClose === 0;
  hideCloseConfirm();
  updateBookmarkButton();
}

// Every tab is in exactly one section, so this is all tabs minus done/stale
// minus unticked reference tabs.
function bookmarkCount() {
  return totalTabs - doneOrStale.length - (reference.length - refSelected.size);
}

function updateBookmarkButton() {
  const n = bookmarkCount();
  const btn = document.getElementById('btn-bookmark');
  btn.textContent = n
    ? `\u{1F516} Bookmark ${n} tab${n === 1 ? '' : 's'} by topic`
    : '\u{1F516} Bookmark tabs by topic';
  btn.disabled = n === 0;
}

function showActionStatus(msg, type = 'info') {
  const el = document.getElementById('action-status');
  el.textContent = msg;
  el.className = `action-status ${type}`;
  el.classList.remove('hidden');
  clearTimeout(showActionStatus.timer);
  showActionStatus.timer = setTimeout(() => el.classList.add('hidden'), 5000);
}

function markExported(list) {
  list.forEach(i => { i.exported = true; });
  renderTodos();
  refresh();
}

// ── Exports ────────────────────────────────────────────────────────

function urlsOf(item) {
  return item.tab_ids.map(id => tabMap.get(id)?.url).filter(Boolean);
}

function personalIncluded() {
  return sortItems(items.filter(i => i.include && i.core4 !== 'Work'));
}

function workIncluded() {
  return sortItems(items.filter(i => i.include && i.core4 === 'Work'));
}

// Columns: Item, Area, Core 4, Source, Source date, Suggested time,
// Suggested filter, How to delegate / automate, Next physical action,
// Due / target, Est. min, Status, Your time, Your filter, Notes
function sheetRow(item, today) {
  return [
    item.title, item.core4, item.core4, 'Chrome tab', today,
    item.time, item.filter, item.how, item.next_action, item.due,
    item.est_min ?? '', 'Open', '', '', urlsOf(item).join(' ')
  ].map(cell).join('\t');
}

function cell(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

document.getElementById('btn-sheet').addEventListener('click', async () => {
  const list = personalIncluded();
  if (!list.length) return showActionStatus('No personal to-dos selected.', 'info');
  const today = isoDate(new Date());
  const tsv = list.map(i => sheetRow(i, today)).join('\n');
  try {
    await navigator.clipboard.writeText(tsv);
    markExported(list);
    showActionStatus(`Copied ${list.length} row${list.length === 1 ? '' : 's'}. Paste under your existing rows in the Sheet.`, 'success');
  } catch (err) {
    showActionStatus('Copy failed: ' + err.message, 'error');
  }
});

document.getElementById('btn-reminders').addEventListener('click', async () => {
  const list = personalIncluded();
  if (!list.length) return showActionStatus('No personal to-dos selected.', 'info');
  const payload = {
    source: 'Tab Organizer',
    generated_at: new Date().toISOString(),
    items: list.map(i => {
      const notes = [
        i.next_action && `Next: ${i.next_action}`,
        i.how && `How: ${i.how}`,
        i.why && `Why: ${i.why}`,
        ...urlsOf(i)
      ].filter(Boolean).join('\n');
      const out = {
        title: i.title,
        notes,
        list: i.core4,
        priority: PRIORITY[i.time] || 'low'
      };
      if (i.filter !== 'Do it myself') out.tags = [`#${i.filter.toLowerCase()}`];
      out.due = i.due || null;
      return out;
    })
  };
  const ok = await download(JSON.stringify(payload, null, 2), 'application/json', `tab-todos-${stamp()}.json`);
  if (ok) {
    markExported(list);
    showActionStatus(`Saved ${list.length} item${list.length === 1 ? '' : 's'} for Reminders to Downloads.`, 'success');
  }
});

document.getElementById('btn-work').addEventListener('click', async () => {
  const list = workIncluded();
  if (!list.length) return showActionStatus('No Work to-dos selected.', 'info');
  const lines = [`# Work to-dos from browser tabs — ${isoDate(new Date())}`, ''];
  for (const i of list) {
    const meta = [i.time, i.filter, i.est_min ? `~${i.est_min} min` : '', i.due ? `due ${i.due}` : '']
      .filter(Boolean).join(' · ');
    lines.push(`- [ ] **${md(i.title)}** (${meta})`);
    if (i.next_action) lines.push(`  - Next: ${md(i.next_action)}`);
    if (i.how) lines.push(`  - How: ${md(i.how)}`);
    if (i.why) lines.push(`  - Why: ${md(i.why)}`);
    i.tab_ids.forEach(id => {
      const t = tabMap.get(id);
      if (t) lines.push(`  - [${md(t.title)}](${t.url.replace(/\)/g, '%29')})`);
    });
  }
  const ok = await download(lines.join('\n') + '\n', 'text/markdown', `tab-todos-work-${stamp()}.md`);
  if (ok) {
    markExported(list);
    showActionStatus(`Saved ${list.length} Work item${list.length === 1 ? '' : 's'} to Downloads.`, 'success');
  }
});

function md(s) {
  return String(s ?? '').replace(/([\\[\]*_`])/g, '\\$1');
}

function download(text, type, filename) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    chrome.downloads.download({ url, filename }, downloadId => {
      // Defer revoke so Chrome has finished reading the blob off the object URL
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (chrome.runtime.lastError || !downloadId) {
        showActionStatus('Download failed: ' + (chrome.runtime.lastError?.message ?? 'unknown error'), 'error');
        resolve(false);
      } else {
        resolve(true);
      }
    });
  });
}

// ── Bookmarks ──────────────────────────────────────────────────────

document.getElementById('btn-bookmark').addEventListener('click', async () => {
  if (!bookmarkCount()) return;
  const excludedIds = reference.map(r => r.tab_id).filter(id => !refSelected.has(id));
  const btn = document.getElementById('btn-bookmark');
  btn.disabled = true;
  showActionStatus('Bookmarking...', 'info');
  const response = await chrome.runtime.sendMessage({ action: 'bookmarkTodos', excludedIds });
  if (!response || response.error) {
    showActionStatus('Bookmark error: ' + (response?.error ?? 'Extension error — try again.'), 'error');
  } else {
    const n = response.count ?? 0;
    const f = response.folders ?? 0;
    showActionStatus(`Bookmarked ${n} tab${n === 1 ? '' : 's'} in ${f} topic folder${f === 1 ? '' : 's'} under “Tab Organizer — To-dos”.`, 'success');
  }
  updateBookmarkButton();
});

// ── Close (with in-page confirmation) ──────────────────────────────

document.getElementById('btn-close').addEventListener('click', () => {
  const ids = closeCandidates();
  if (!ids.length) return;
  const open = totalTabs - closedIds.size - ids.length;
  document.getElementById('close-confirm-text').textContent =
    `Close ${ids.length} tab${ids.length === 1 ? '' : 's'}? ${open} other tab${open === 1 ? '' : 's'} from this run stay open.`;
  document.getElementById('close-confirm').classList.remove('hidden');
  document.getElementById('btn-close').disabled = true;
});

document.getElementById('btn-close-no').addEventListener('click', () => {
  hideCloseConfirm();
  document.getElementById('btn-close').disabled = closeCandidates().length === 0;
});

document.getElementById('btn-close-yes').addEventListener('click', async () => {
  const idsToClose = closeCandidates();
  hideCloseConfirm();
  if (!idsToClose.length) return;
  const response = await chrome.runtime.sendMessage({ action: 'closeTabs', idsToClose });
  if (!response || response.error) {
    showActionStatus('Error closing tabs: ' + (response?.error ?? 'Extension error — try again.'), 'error');
  } else {
    idsToClose.forEach(id => closedIds.add(id));
    showActionStatus(`Closed ${response.closed} tab${response.closed === 1 ? '' : 's'}.`, 'success');
  }
  refresh();
});

function hideCloseConfirm() {
  document.getElementById('close-confirm').classList.add('hidden');
}

// ── Helpers ────────────────────────────────────────────────────────

function isoDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function stamp() {
  const d = new Date();
  return `${isoDate(d)}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function pad(n) { return String(n).padStart(2, '0'); }

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function showError(msg) {
  document.getElementById('loading-state').classList.add('hidden');
  document.getElementById('error-msg').textContent = msg;
  document.getElementById('error-state').classList.remove('hidden');
}

init();
