// Pure functions behind the To-dos review page: what each tab's decision is,
// the tally, the Apply plan and the export formats. No Chrome APIs here, so
// this can be tested on its own.

export const DECISION_LABEL = { todo: 'To-do', save_close: 'Save & close', keep_open: 'Keep open' };
const PRIORITY = { Critical: 'high', Important: 'medium', Later: 'low' };
const TIME_ORDER = ['Critical', 'Important', 'Later'];
export const OTHER_FOLDER = 'Other';

export function tabDecision(topic, tabId) {
  return topic.overrides?.[tabId] ?? topic.decision;
}

// Sets a tab's decision. Choosing the topic's own decision clears the
// override. A tab set to To-do in a topic that isn't To-do gets its own
// editable "Follow up" to-do.
export function setTabDecision(topic, tab, decision) {
  topic.overrides = topic.overrides || {};
  if (decision === topic.decision) delete topic.overrides[tab.id];
  else topic.overrides[tab.id] = decision;
  syncFollowUps(topic, new Map([[tab.id, tab]]));
}

export function setTopicDecision(topic, decision, tabMap) {
  topic.decision = decision;
  for (const [id, d] of Object.entries(topic.overrides || {})) {
    if (d === decision) delete topic.overrides[id];
  }
  syncFollowUps(topic, tabMap);
}

function syncFollowUps(topic, tabMap) {
  const wanted = new Set(topic.decision === 'todo' ? [] :
    Object.entries(topic.overrides || {}).filter(([, d]) => d === 'todo').map(([id]) => Number(id)));
  topic.todos = topic.todos.filter(td => td.forTab == null || wanted.has(td.forTab));
  const have = new Set(topic.todos.map(td => td.forTab).filter(id => id != null));
  for (const id of wanted) {
    if (have.has(id)) continue;
    const tab = tabMap.get(id);
    topic.todos.push({
      id: `f${id}`, forTab: id,
      title: `Follow up: ${tab ? tab.title.slice(0, 80) : topic.name}`,
      next_action: 'Open the saved link and decide the next step',
      core4: topic.core4, time: 'Later', filter: 'Do it myself',
      how: '', due: '', est_min: null, tab_ids: [id],
      confidence: 'low', why: `You marked this tab as a to-do in "${topic.name}"`
    });
  }
}

// The to-dos Apply will create for a topic.
export function effectiveTodos(topic) {
  return topic.decision === 'todo' ? topic.todos : topic.todos.filter(td => td.forTab != null);
}

export function tally(topics) {
  const out = {
    topics: topics.length, tabs: 0,
    todo: { topics: 0, tabs: 0 }, save_close: { topics: 0, tabs: 0 }, keep_open: { topics: 0, tabs: 0 },
    personalTodos: 0, workTodos: 0
  };
  for (const t of topics) {
    out[t.decision].topics++;
    for (const id of t.tab_ids) {
      out.tabs++;
      out[tabDecision(t, id)].tabs++;
    }
    for (const td of effectiveTodos(t)) {
      if (td.core4 === 'Work') out.workTodos++; else out.personalTodos++;
    }
  }
  out.sumOk = out.todo.tabs + out.save_close.tabs + out.keep_open.tabs === out.tabs;
  return out;
}

export function sortTodos(list) {
  return [...list].sort((a, b) => TIME_ORDER.indexOf(a.time) - TIME_ORDER.indexOf(b.time));
}

// Everything Apply will do, computed from the current decisions.
export function buildPlan(topics, tabMap) {
  const todos = topics.flatMap(t => effectiveTodos(t).map(td => ({
    ...td, title: (td.title || '').trim() || t.name
  })));
  const personal = sortTodos(todos.filter(td => td.core4 !== 'Work'));
  const work = sortTodos(todos.filter(td => td.core4 === 'Work'));

  // Folders: one per topic name; a topic closing a single tab goes to Other.
  const byName = new Map();
  let total = 0;
  for (const t of topics) {
    const ids = t.tab_ids.filter(id => tabMap.has(id) && tabDecision(t, id) !== 'keep_open');
    total += t.tab_ids.length;
    if (!ids.length) continue;
    const name = ids.length === 1 ? OTHER_FOLDER : t.name;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(...ids);
  }
  const other = byName.get(OTHER_FOLDER);
  byName.delete(OTHER_FOLDER);
  const folders = [...byName].map(([title, tabIds]) => ({ title, tabIds }))
    .sort((a, b) => b.tabIds.length - a.tabIds.length || a.title.localeCompare(b.title));
  if (other) folders.push({ title: OTHER_FOLDER, tabIds: other });

  const closeIds = folders.flatMap(f => f.tabIds);
  return { personal, work, folders, closeIds, keepCount: total - closeIds.length };
}

// ── Export formats ─────────────────────────────────────────────────

function urlsOf(todo, tabMap) {
  return (todo.tab_ids || []).map(id => tabMap.get(id)?.url).filter(Boolean);
}

function cell(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

// Columns: Item, Area, Core 4, Source, Source date, Suggested time,
// Suggested filter, How to delegate / automate, Next physical action,
// Due / target, Est. min, Status, Your time, Your filter, Notes
export function sheetTsv(todos, tabMap, today) {
  return todos.map(td => [
    td.title, td.core4, td.core4, 'Chrome tab', today,
    td.time, td.filter, td.how, td.next_action, td.due,
    td.est_min ?? '', 'Open', '', '', urlsOf(td, tabMap).join(' ')
  ].map(cell).join('\t')).join('\n');
}

export function remindersJson(todos, tabMap, now = new Date()) {
  return JSON.stringify({
    source: 'Tab Organizer',
    generated_at: now.toISOString(),
    items: todos.map(td => {
      const notes = [
        td.next_action && `Next: ${td.next_action}`,
        td.how && `How: ${td.how}`,
        td.why && `Why: ${td.why}`,
        ...urlsOf(td, tabMap)
      ].filter(Boolean).join('\n');
      const out = { title: td.title, notes, list: td.core4, priority: PRIORITY[td.time] || 'low' };
      if (td.filter !== 'Do it myself') out.tags = [`#${td.filter.toLowerCase()}`];
      out.due = td.due || null;
      return out;
    })
  }, null, 2);
}

export function workMarkdown(todos, tabMap, today) {
  const md = s => String(s ?? '').replace(/([\\[\]*_`])/g, '\\$1');
  const lines = [`# Work to-dos from browser tabs — ${today}`, ''];
  for (const td of todos) {
    const meta = [td.time, td.filter, td.est_min ? `~${td.est_min} min` : '', td.due ? `due ${td.due}` : '']
      .filter(Boolean).join(' · ');
    lines.push(`- [ ] **${md(td.title)}** (${meta})`);
    if (td.next_action) lines.push(`  - Next: ${md(td.next_action)}`);
    if (td.how) lines.push(`  - How: ${md(td.how)}`);
    if (td.why) lines.push(`  - Why: ${md(td.why)}`);
    for (const id of td.tab_ids || []) {
      const t = tabMap.get(id);
      if (t) lines.push(`  - [${md(t.title)}](${t.url.replace(/\)/g, '%29')})`);
    }
  }
  return lines.join('\n') + '\n';
}
