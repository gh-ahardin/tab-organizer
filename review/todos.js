import { CORE4, TIMES, FILTERS, ageDays, topicTimeRank } from '../lib/todo-client.js';
import {
  DECISIONS, DECISION_LABEL, initTopic, tabDecision, setTabDecision, setTopicDecision, effectiveTodos,
  exportTodos, isExported, tabsFreedByRemoving, removeTodo,
  tally, buildPlan, sheetTsv, remindersJson, workMarkdown
} from '../lib/todo-plan.js';

const DECISION_RANK = { todo: 0, save_close: 1, keep_open: 2, stale: 3 };
const REMOVE_CHOICES = ['save_close', 'stale', 'keep_open'];
const OLD_DAYS = 30;

let tabMap = new Map();
let topics = [];
const expanded = new Set(); // topic ids whose tab list is open
const filters = { decision: 'all', area: 'all', old: false };

// Apply progress, so a retry skips the steps that already succeeded.
let frozenPlan = null;
const done = { sheet: false, reminders: false, work: false, bookmarks: false, closed: false };
let bookmarkFolderIds = [];
let removing = null; // the to-do whose Remove prompt is open
let applyStarted = false;

// ── Load ───────────────────────────────────────────────────────────

async function init() {
  const stored = await chrome.storage.session.get(['todoResult', 'todoTabData']);
  const result = stored.todoResult;
  if (!result || !stored.todoTabData) {
    showError('No to-do data found. Run "Find to-dos in my tabs" from the toolbar icon.');
    return;
  }
  if (!Array.isArray(result.topics)) {
    showError('These results come from an older version of Tab Organizer. Run "Find to-dos in my tabs" again.');
    return;
  }

  tabMap = new Map(stored.todoTabData.map(t => [t.id, t]));
  topics = result.topics.map(t => initTopic(t, tabMap)).filter(t => t.tab_ids.length);

  if (Array.isArray(result.warnings) && result.warnings.length) {
    const box = document.getElementById('warnings');
    box.innerHTML = result.warnings.map(w => `&#9888;&#65039; ${escHtml(w)}`).join('<br>');
    box.classList.remove('hidden');
  }

  render();
  document.getElementById('loading-state').classList.add('hidden');
  ['content', 'tally', 'filters'].forEach(id => document.getElementById(id).classList.remove('hidden'));
  document.getElementById('btn-review').disabled = false;
}

// ── Rendering ──────────────────────────────────────────────────────

function newestAge(topic) {
  const ages = topic.tab_ids.map(id => ageDays(tabMap.get(id)?.lastAccessed)).filter(d => d !== null);
  return ages.length ? { newest: Math.min(...ages), oldest: Math.max(...ages) } : null;
}

function visible(topic) {
  if (filters.decision !== 'all' && topic.decision !== filters.decision) return false;
  if (filters.area !== 'all' && topic.core4 !== filters.area) return false;
  if (filters.old) {
    const a = newestAge(topic);
    if (!a || a.newest <= OLD_DAYS) return false;
  }
  return true;
}

function ordered(list) {
  return [...list].sort((a, b) =>
    (a.unsorted ? 1 : 0) - (b.unsorted ? 1 : 0) ||
    DECISION_RANK[a.decision] - DECISION_RANK[b.decision] ||
    topicTimeRank(a) - topicTimeRank(b) ||
    b.tab_ids.length - a.tab_ids.length);
}

function render() {
  const personal = ordered(topics.filter(t => t.core4 !== 'Work'));
  const work = ordered(topics.filter(t => t.core4 === 'Work'));
  fillList('personal-list', 'personal-hint', personal);
  fillList('work-list', 'work-hint', work);
  renderTally();
}

function fillList(listId, hintId, list) {
  const container = document.getElementById(listId);
  container.textContent = '';
  const shown = list.filter(visible);
  const frag = document.createDocumentFragment();
  shown.forEach(t => frag.appendChild(makeTopicCard(t)));
  if (!shown.length) frag.appendChild(emptyNote(list.length ? 'No topics match the filters.' : 'No topics.'));
  container.appendChild(frag);
  const tabs = list.reduce((n, t) => n + t.tab_ids.length, 0);
  const filtered = shown.length !== list.length ? `, ${shown.length} shown` : '';
  document.getElementById(hintId).textContent =
    `(${plural(list.length, 'topic')} · ${plural(tabs, 'tab')}${filtered})`;
}

function renderTally() {
  const t = tally(topics);
  document.getElementById('tally-total').textContent = `${plural(t.tabs, 'tab')} in ${plural(t.topics, 'topic')}`;
  for (const d of DECISIONS) {
    document.getElementById(`tally-${d}`).textContent = `${plural(t[d].topics, 'topic')} · ${plural(t[d].tabs, 'tab')}`;
  }
  const check = document.getElementById('tally-check');
  const sum = DECISIONS.reduce((n, d) => n + t[d].tabs, 0);
  check.textContent = t.sumOk ? `= ${plural(sum, 'tab')} ✓` : `Unaccounted: ${t.tabs - sum} tabs`;
  check.classList.toggle('bad', !t.sumOk);
  const items = t.personalTodos + t.workTodos;
  document.getElementById('tally-todos').innerHTML =
    `To-dos: ${plural(items, 'item')}<small>${t.personalTodos} personal · ${t.workTodos} work</small>`;
}

function makeTopicCard(topic) {
  const card = document.createElement('div');
  card.className = `topic-card d-${topic.decision}`;

  // Header: name + area / kind / state
  const head = document.createElement('div');
  head.className = 'topic-head';
  const name = document.createElement('div');
  name.className = 'topic-name';
  name.textContent = topic.name;
  const tags = document.createElement('div');
  tags.className = 'topic-tags';
  const area = makeSelect(CORE4, topic.core4, 'Core 4 area of this topic', v => {
    // Move the topic, and its to-dos that were filed under the old area.
    topic.todos.forEach(td => { if (td.core4 === topic.core4) td.core4 = v; });
    topic.core4 = v;
    render();
  });
  const kind = document.createElement('span');
  kind.textContent = `· ${topic.kind} ·`;
  const state = document.createElement('span');
  state.className = `state-badge state-${topic.state}`;
  state.textContent = topic.state;
  tags.append(area, kind, state);
  head.append(name, tags);
  card.appendChild(head);

  // Meta: tab count + ages
  const a = newestAge(topic);
  const meta = document.createElement('div');
  meta.className = 'topic-meta';
  meta.textContent = plural(topic.tab_ids.length, 'tab') + (a
    ? ` · last opened ${ago(a.newest)}${a.oldest !== a.newest ? ` (oldest ${ago(a.oldest).replace(' ago', '')})` : ''}`
    : '');
  card.appendChild(meta);

  if (topic.summary) {
    const s = document.createElement('div');
    s.className = 'topic-summary';
    s.textContent = topic.summary;
    card.appendChild(s);
  }
  const sug = document.createElement('div');
  sug.className = 'topic-suggest';
  sug.innerHTML = `Suggested: <strong>${DECISION_LABEL[topic.suggested]}</strong>${topic.reason ? `: ${escHtml(topic.reason)}` : ''}`;
  card.appendChild(sug);
  if (topic.already_listed.length) {
    const l = document.createElement('div');
    l.className = 'topic-listed';
    l.textContent = 'Already on your list: ' +
      topic.already_listed.map(x => `“${x.title}” (matches “${x.matches}”)`).join('; ');
    card.appendChild(l);
  }

  // The decision
  const row = document.createElement('div');
  row.className = 'decision-row';
  row.append('Decision:', makeSeg(topic.decision, false, d => {
    setTopicDecision(topic, d, tabMap);
    topic.note = '';
    removing = null;
    render();
  }));
  card.appendChild(row);
  if (topic.note) {
    const n = document.createElement('div');
    n.className = 'topic-note';
    n.textContent = topic.note;
    card.appendChild(n);
  }
  if (topic.decision === 'todo' && !exportTodos(topic).length) {
    const w = document.createElement('div');
    w.className = 'topic-warn';
    w.textContent = '⚠ To-do with nothing to export: its tabs will still be saved & closed. Add a to-do or choose another decision.';
    card.appendChild(w);
  }

  // To-dos
  const todos = effectiveTodos(topic);
  if (todos.length || topic.decision === 'todo') {
    const box = document.createElement('div');
    box.className = 'todos-box';
    const label = document.createElement('div');
    label.className = 'todos-box-label';
    label.textContent = topic.decision === 'todo'
      ? 'To-dos (added on Apply; the tabs are then saved & closed):'
      : 'To-dos for single tabs (added on Apply):';
    box.appendChild(label);
    todos.forEach(td => box.appendChild(makeTodoEditor(topic, td)));
    if (topic.decision === 'todo') {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'add-todo';
      add.textContent = '+ Add a to-do';
      add.addEventListener('click', () => {
        topic.todos.push({
          id: `n${Date.now()}`, title: '', next_action: '', core4: topic.core4,
          time: 'Important', filter: 'Do it myself', how: '', due: '', est_min: null,
          tab_ids: [...topic.tab_ids], confidence: 'high', why: 'Added by you'
        });
        render();
      });
      box.appendChild(add);
    }
    card.appendChild(box);
  } else if (topic.todos.some(td => td.forTab == null)) {
    const n = document.createElement('div');
    n.className = 'proposed-note';
    const k = topic.todos.filter(td => td.forTab == null).length;
    n.textContent = `Claude proposed ${plural(k, 'to-do')}. Choose To-do to add ${k === 1 ? 'it' : 'them'}.`;
    card.appendChild(n);
  }

  // Tabs
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'toggle-tabs';
  const overrides = Object.keys(topic.overrides).length;
  const open = expanded.has(topic.id);
  toggle.textContent = `${open ? '▾ Hide' : '▸ Show'} ${plural(topic.tab_ids.length, 'tab')}` +
    (overrides ? ` (${overrides} with their own decision)` : '');
  toggle.addEventListener('click', () => {
    if (expanded.has(topic.id)) expanded.delete(topic.id); else expanded.add(topic.id);
    render();
  });
  card.appendChild(toggle);
  if (open) {
    const rows = document.createElement('div');
    rows.className = 'tab-rows';
    topic.tab_ids.forEach(id => rows.appendChild(makeTabRow(topic, tabMap.get(id))));
    card.appendChild(rows);
  }
  return card;
}

function makeSeg(value, small, onPick) {
  const seg = document.createElement('div');
  seg.className = `seg${small ? ' small' : ''}`;
  seg.setAttribute('role', 'group');
  for (const d of DECISIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `v-${d}`;
    b.textContent = DECISION_LABEL[d];
    b.setAttribute('aria-pressed', String(d === value));
    b.addEventListener('click', () => { if (d !== value) onPick(d); });
    seg.appendChild(b);
  }
  return seg;
}

function makeTabRow(topic, tab) {
  const row = document.createElement('div');
  row.className = 'tab-row';
  const own = topic.overrides[tab.id];
  if (own) row.classList.add('overridden');
  if (tabDecision(topic, tab.id) === 'stale') row.classList.add('is-stale');

  const fav = makeFavicon(tab);
  if (fav) row.appendChild(fav);
  const link = document.createElement('a');
  link.href = tab.url;
  link.title = `${tab.title}\n${tab.url}`;
  link.innerHTML = `${escHtml(tab.title)} <span class="dom">· ${escHtml(getDomain(tab.url))}</span>`;
  link.addEventListener('click', e => { e.preventDefault(); focusTab(tab); });
  row.appendChild(link);
  if (tab.pinned) {
    const p = document.createElement('span');
    p.className = 'pill';
    p.textContent = 'pinned';
    row.appendChild(p);
  }
  const d = ageDays(tab.lastAccessed);
  if (d !== null) {
    const age = document.createElement('span');
    age.className = 'age';
    age.textContent = shortAge(d);
    age.title = `Last opened ${ago(d)}`;
    row.appendChild(age);
  }
  row.appendChild(makeSeg(tabDecision(topic, tab.id), true, dec => {
    setTabDecision(topic, tab, dec);
    removing = null;
    render();
  }));
  return row;
}

function makeTodoEditor(topic, td) {
  const card = document.createElement('div');
  card.className = 'todo-card';

  const titleRow = document.createElement('div');
  titleRow.className = 'todo-title-row';
  const title = document.createElement('input');
  title.type = 'text';
  title.className = 'todo-title';
  title.value = td.title;
  title.placeholder = 'Verb-first title';
  title.addEventListener('input', () => { td.title = title.value; });
  const conf = document.createElement('span');
  conf.className = `conf-badge conf-${td.confidence}`;
  conf.textContent = td.confidence;
  conf.title = 'How sure Claude is that this is a real task';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'remove-todo';
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => {
    if (!tabsFreedByRemoving(topic, td).length) {
      // Every tab is still used by another to-do: nothing to ask.
      topic.note = removeTodo(topic, td, null, tabMap);
      removing = null;
    } else {
      removing = td;
    }
    render();
  });
  titleRow.append(title, conf, remove);

  const nextRow = document.createElement('div');
  nextRow.className = 'next-row';
  nextRow.innerHTML = '<span class="next-label">Next:</span>';
  const next = document.createElement('input');
  next.type = 'text';
  next.className = 'todo-next';
  next.value = td.next_action;
  next.placeholder = 'The next physical action';
  next.addEventListener('input', () => { td.next_action = next.value; });
  nextRow.appendChild(next);

  const controls = document.createElement('div');
  controls.className = 'todo-controls';
  const timeSel = makeSelect(TIMES, td.time, 'Time', v => { td.time = v; render(); });
  timeSel.classList.add(`time-${td.time}`);
  controls.append(
    timeSel,
    makeSelect(FILTERS, td.filter, 'Filter', v => { td.filter = v; render(); }),
    makeSelect(CORE4, td.core4, 'Core 4 area of this to-do', v => { td.core4 = v; render(); })
  );
  const bits = [];
  if (td.est_min) bits.push(`~${td.est_min} min`);
  if (td.due) bits.push(`due ${td.due}`);
  if (td.core4 === 'Work' && topic.core4 !== 'Work') bits.push('goes to the Work file');
  if (td.core4 !== 'Work' && topic.core4 === 'Work') bits.push('goes to your personal list');
  if (bits.length) {
    const m = document.createElement('span');
    m.className = 'meta';
    m.textContent = bits.join(' · ');
    controls.appendChild(m);
  }
  card.append(titleRow, nextRow, controls);

  if (removing === td) {
    const freed = tabsFreedByRemoving(topic, td);
    const ask = document.createElement('div');
    ask.className = 'remove-ask';
    const q = document.createElement('span');
    q.textContent = `Remove this to-do. What should happen to its ${plural(freed.length, 'tab')}?`;
    ask.appendChild(q);
    for (const choice of REMOVE_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ask-btn v-${choice}`;
      b.textContent = DECISION_LABEL[choice];
      b.addEventListener('click', () => {
        topic.note = removeTodo(topic, td, choice, tabMap);
        removing = null;
        render();
      });
      ask.appendChild(b);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ask-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => { removing = null; render(); });
    ask.appendChild(cancel);
    card.appendChild(ask);
  }
  if (!isExported(topic, td)) {
    card.classList.add('not-exported');
    const n = document.createElement('div');
    n.className = 'todo-why';
    n.textContent = 'Won’t be exported: all of its tabs are Stale.';
    card.appendChild(n);
  }

  if (td.how && (td.filter === 'Delegate' || td.filter === 'Automate')) {
    const how = document.createElement('div');
    how.className = 'todo-how';
    how.innerHTML = `<strong>How:</strong> ${escHtml(td.how)}`;
    card.appendChild(how);
  }
  if (td.why) {
    const why = document.createElement('div');
    why.className = 'todo-why';
    why.textContent = `Why: ${td.why}`;
    card.appendChild(why);
  }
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

function makeFavicon(tab) {
  const src = tab.favIconUrl || '';
  if (!/^(https:|data:image\/)/.test(src)) return null;
  const img = document.createElement('img');
  img.src = src;
  img.alt = '';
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

// ── Filters ────────────────────────────────────────────────────────

document.getElementById('filter-decision').addEventListener('change', e => { filters.decision = e.target.value; render(); });
document.getElementById('filter-area').addEventListener('change', e => { filters.area = e.target.value; render(); });
document.getElementById('filter-old').addEventListener('change', e => { filters.old = e.target.checked; render(); });

// ── Review & apply ─────────────────────────────────────────────────

document.getElementById('btn-review').addEventListener('click', () => {
  if (!applyStarted) frozenPlan = buildPlan(topics, tabMap);
  showApply(true);
  renderPlan();
});

document.getElementById('btn-back').addEventListener('click', () => {
  if (applyStarted) return;
  showApply(false);
});

function showApply(on) {
  document.getElementById('content').classList.toggle('hidden', on);
  document.getElementById('apply-view').classList.toggle('hidden', !on);
  ['btn-review', 'filter-decision', 'filter-area', 'filter-old'].forEach(id => {
    document.getElementById(id).disabled = on;
  });
  window.scrollTo(0, 0);
}

function renderPlan() {
  const p = frozenPlan;
  const s = stamp();
  p.files = p.files || { reminders: `tab-todos-${s}.json`, work: `tab-todos-work-${s}.md` };
  const closeN = p.closeIds.length;
  const savedN = p.savedIds.length;
  const staleN = p.staleIds.length;
  const mark = k => done[k] ? ' ✓' : '';

  const exportsList = [];
  if (p.personal.length) {
    exportsList.push(`<li>${plural(p.personal.length, 'personal to-do')} → Google Sheet rows, copied to the clipboard${mark('sheet')}
      <button type="button" class="copy-btn" id="btn-copy">Copy for Google Sheet</button></li>`);
    exportsList.push(`<li>${plural(p.personal.length, 'personal to-do')} → Reminders file <code>${p.files.reminders}</code>${mark('reminders')}</li>`);
  }
  if (p.work.length) {
    exportsList.push(`<li>${plural(p.work.length, 'Work to-do')} → Work file <code>${p.files.work}</code>${mark('work')}</li>`);
  }
  if (!exportsList.length) exportsList.push('<li>No to-dos to export.</li>');
  if (p.emptyTodoTopics.length) {
    exportsList.push(`<li class="warn">⚠ To-do topics with nothing to export (their tabs are still saved &amp; closed): ${p.emptyTodoTopics.map(escHtml).join(', ')}</li>`);
  }

  document.getElementById('apply-plan').innerHTML = `
    <div class="plan-step"><h3>1. Exports</h3><ul>${exportsList.join('')}</ul></div>
    <div class="plan-step"><h3>2. Bookmarks</h3><ul>
      ${savedN ? `<li>${plural(savedN, 'tab')} into ${plural(p.folders.length, 'topic folder')} under “Tab Organizer — To-dos — &lt;date and time&gt;”${mark('bookmarks')}</li>` : ''}
      ${staleN ? `<li>${plural(staleN, 'stale tab')} into one folder, “Tab Organizer — Stale — &lt;date and time&gt;”${mark('bookmarks')}</li>` : ''}
      ${closeN ? '' : '<li>Nothing to bookmark.</li>'}
    </ul></div>
    <div class="plan-step"><h3>3. Tabs</h3><ul>
      ${savedN ? `<li>Close ${plural(savedN, 'saved tab')} once every bookmark is confirmed</li>` : ''}
      ${staleN ? `<li>Close ${plural(staleN, 'stale tab')}, bookmarked to the Stale folder</li>` : ''}
      <li>${closeN ? `${plural(closeN, 'tab')} closed in all` : 'Close nothing'} · keep ${plural(p.keepCount, 'tab')} open${mark('closed')}</li>
    </ul></div>`;

  const copy = document.getElementById('btn-copy');
  if (copy) {
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(sheetTsv(p.personal, tabMap, isoDate(new Date())));
        done.sheet = true;
        renderPlan();
        report([['ok', `Copied ${plural(p.personal.length, 'row')}. Paste them under your existing rows in the Sheet.`]], true);
      } catch (err) {
        report([['bad', `Copy failed: ${err.message}`]], true);
      }
    });
  }
  const apply = document.getElementById('btn-apply');
  const allDone = done.closed || (!closeN && !p.personal.length && !p.work.length);
  apply.textContent = applyStarted && !done.closed ? 'Retry' : 'Apply';
  apply.disabled = allDone;
  document.getElementById('btn-back').disabled = applyStarted;
}

document.getElementById('btn-apply').addEventListener('click', async () => {
  const p = frozenPlan;
  const lines = [];
  const apply = document.getElementById('btn-apply');
  apply.disabled = true;
  applyStarted = true;
  document.getElementById('btn-back').disabled = true;

  // 1a. Clipboard first: it needs the click that started Apply.
  let clip = null;
  if (p.personal.length && !done.sheet) {
    clip = navigator.clipboard.writeText(sheetTsv(p.personal, tabMap, isoDate(new Date())));
  }
  try {
    if (clip) {
      await clip;
      done.sheet = true;
      lines.push(['ok', `Copied ${plural(p.personal.length, 'Sheet row')} to the clipboard.`]);
    }
    // 1b. Files.
    if (p.personal.length && !done.reminders) {
      await saveFile(remindersJson(p.personal, tabMap), 'application/json', p.files.reminders);
      done.reminders = true;
      lines.push(['ok', `Saved ${p.files.reminders} (${plural(p.personal.length, 'item')}).`]);
    }
    if (p.work.length && !done.work) {
      await saveFile(workMarkdown(p.work, tabMap, isoDate(new Date())), 'text/markdown', p.files.work);
      done.work = true;
      lines.push(['ok', `Saved ${p.files.work} (${plural(p.work.length, 'Work item')}).`]);
    }
  } catch (err) {
    lines.push(['bad', `Export failed: ${err.message}. Nothing was bookmarked or closed.`]);
    return finish(lines);
  }

  // 2. Bookmarks, each read back.
  if (p.closeIds.length && !done.bookmarks) {
    const resp = await chrome.runtime.sendMessage({
      action: 'bookmarkTodos', folders: p.folders, staleTabIds: p.staleIds, replaceFolderIds: bookmarkFolderIds
    }).catch(err => ({ error: err.message }));
    if (!resp || resp.error) {
      lines.push(['bad', `Bookmarking failed: ${resp?.error ?? 'extension error'}. Nothing was closed.`]);
      return finish(lines);
    }
    bookmarkFolderIds = resp.folderIds || [];
    if (resp.failed.length || resp.confirmed.length !== p.closeIds.length) {
      lines.push(['bad', `${plural(resp.failed.length || (p.closeIds.length - resp.confirmed.length), 'bookmark')} could not be confirmed. Nothing was closed. Retry replaces the partial folders.`]);
      return finish(lines);
    }
    done.bookmarks = true;
    lines.push(['ok', `${resp.confirmed.length} of ${plural(p.closeIds.length, 'bookmark')} confirmed (${plural(p.folders.length, 'topic folder')}${staleSuffix(p)}).`]);
  }

  // 3. Close only now.
  if (p.closeIds.length && !done.closed) {
    const resp = await chrome.runtime.sendMessage({ action: 'closeTabs', idsToClose: p.closeIds })
      .catch(err => ({ error: err.message }));
    if (!resp || resp.error) {
      lines.push(['bad', `Closing tabs failed: ${resp?.error ?? 'extension error'}. Your bookmarks are saved.`]);
      return finish(lines);
    }
    done.closed = true;
    const gone = p.closeIds.length - resp.closed;
    lines.push(['ok', `Closed ${plural(resp.closed, 'tab')}${gone ? ` (${gone} were already closed)` : ''} · ${plural(p.keepCount, 'tab')} still open.`]);
  } else if (!p.closeIds.length) {
    done.closed = true;
  }
  finish(lines);
});

function staleSuffix(p) {
  return p.staleIds.length ? ` + the Stale folder with ${plural(p.staleIds.length, 'tab')}` : '';
}

function finish(lines) {
  report(lines, false);
  renderPlan();
}

function report(lines, append) {
  const box = document.getElementById('apply-report');
  const html = lines.map(([cls, text]) => `<div class="${cls}">${cls === 'ok' ? '✓' : cls === 'bad' ? '✗' : '·'} ${escHtml(text)}</div>`).join('');
  box.innerHTML = append ? box.innerHTML + html : html;
  box.classList.remove('hidden');
}

// Starts a download and waits until Chrome reports it complete.
function saveFile(text, type, filename) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    chrome.downloads.download({ url, filename }, async downloadId => {
      if (chrome.runtime.lastError || !downloadId) {
        URL.revokeObjectURL(url);
        return reject(new Error(chrome.runtime.lastError?.message ?? `could not save ${filename}`));
      }
      try {
        for (let i = 0; i < 100; i++) { // up to ~30 s
          const [item] = await chrome.downloads.search({ id: downloadId });
          if (item?.state === 'complete') return resolve();
          if (item?.state === 'interrupted') return reject(new Error(`${filename} was interrupted (${item.error || 'unknown'})`));
          await new Promise(r => setTimeout(r, 300));
        }
        reject(new Error(`${filename} did not finish saving`));
      } finally {
        URL.revokeObjectURL(url);
      }
    });
  });
}

// ── Helpers ────────────────────────────────────────────────────────

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function ago(days) {
  if (days === 0) return 'today';
  if (days < 14) return `${plural(days, 'day')} ago`;
  if (days < 60) return `${plural(Math.round(days / 7), 'week')} ago`;
  return `${plural(Math.round(days / 30), 'month')} ago`;
}

function shortAge(days) {
  if (days < 14) return `${days} d`;
  if (days < 60) return `${Math.round(days / 7)} wk`;
  return `${Math.round(days / 30)} mo`;
}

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

function emptyNote(text) {
  const p = document.createElement('p');
  p.className = 'empty-note';
  p.textContent = text;
  return p;
}

function showError(msg) {
  document.getElementById('loading-state').classList.add('hidden');
  document.getElementById('error-msg').textContent = msg;
  document.getElementById('error-state').classList.remove('hidden');
}

init();
