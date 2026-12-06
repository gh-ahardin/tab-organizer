// Pure functions behind the To-dos review page: what each tab's decision is,
// the tally, the Apply plan and the export formats. No Chrome APIs here, so
// this can be tested on its own.

export const DECISIONS = ['todo', 'save_close', 'keep_open', 'stale'];
export const DECISION_LABEL = { todo: 'To-do', save_close: 'Save & close', keep_open: 'Keep open', stale: 'Stale' };
const PRIORITY = { Critical: 'high', Important: 'medium', Later: 'low' };
const TIME_ORDER = ['Critical', 'Important', 'Later'];
export const OTHER_FOLDER = 'Other';

// Page state for a topic from the analysis: the model's per-tab Stale
// suggestions start as overrides.
export function initTopic(topic, tabMap) {
  const t = {
    ...topic,
    tab_ids: (topic.tab_ids || []).filter(id => tabMap.has(id)),
    todos: (topic.todos || []).map(td => ({ ...td })),
    already_listed: topic.already_listed || [],
    decision: topic.decision || topic.suggested || 'keep_open',
    overrides: {},
    note: ''
  };
  if (t.decision !== 'stale') {
    for (const id of topic.stale_tab_ids || []) if (t.tab_ids.includes(id)) t.overrides[id] = 'stale';
  }
  return t;
}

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

// Stale on a topic sets all its tabs to Stale (single tabs can be overridden
// afterwards); other decisions keep the tabs' own overrides.
export function setTopicDecision(topic, decision, tabMap) {
  topic.decision = decision;
  topic.overrides = topic.overrides || {};
  for (const [id, d] of Object.entries(topic.overrides)) {
    if (decision === 'stale' || d === decision) delete topic.overrides[id];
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

// The to-dos shown for editing on a topic's card.
export function effectiveTodos(topic) {
  return topic.decision === 'todo' ? topic.todos : topic.todos.filter(td => td.forTab != null);
}

function liveIds(topic) {
  return new Set(topic.tab_ids.filter(id => tabDecision(topic, id) !== 'stale'));
}

// Whether a to-do on the card will be exported: not when all of its tabs
// (or all of the topic's tabs) are Stale.
export function isExported(topic, td) {
  const live = liveIds(topic);
  if (!live.size) return false;
  const own = (td.tab_ids || []).filter(id => topic.tab_ids.includes(id));
  return !own.length || own.some(id => live.has(id));
}

// The to-dos Apply will export for a topic, with Stale tabs dropped from
// their links.
export function exportTodos(topic) {
  const live = liveIds(topic);
  return effectiveTodos(topic)
    .filter(td => isExported(topic, td))
    .map(td => ({ ...td, tab_ids: (td.tab_ids || []).filter(id => live.has(id) || !topic.tab_ids.includes(id)) }));
}

// The tabs whose fate the Remove prompt asks about: the to-do's tabs in this
// topic that no other remaining to-do uses. A Follow up covers its own tab.
export function tabsFreedByRemoving(topic, td) {
  if (td.forTab != null) return [td.forTab];
  const used = new Set(topic.todos.filter(x => x !== td).flatMap(x => x.tab_ids || []));
  return (td.tab_ids || []).filter(id => topic.tab_ids.includes(id) && !used.has(id));
}

// Removes a to-do; `choice` (save_close, stale, keep_open) is applied to the
// tabs it frees. Removing the last to-do of a To-do topic moves the topic to
// `choice` too. Returns a note for the card, or ''.
export function removeTodo(topic, td, choice, tabMap) {
  const freed = tabsFreedByRemoving(topic, td);
  if (td.forTab != null) {
    // Changing the tab's decision away from To-do removes its Follow up.
    const tab = tabMap.get(td.forTab) || { id: td.forTab, title: '' };
    setTabDecision(topic, tab, choice || topic.decision);
    return '';
  }
  for (const id of freed) {
    if (choice) setTabDecision(topic, tabMap.get(id) || { id, title: '' }, choice);
  }
  topic.todos = topic.todos.filter(x => x !== td);
  if (topic.decision === 'todo' && !topic.todos.some(x => x.forTab == null) && choice) {
    setTopicDecision(topic, choice, tabMap);
    return `No to-dos left, so the topic is now ${DECISION_LABEL[choice]}.`;
  }
  return '';
}

// To-do topics that would export nothing.
export function emptyTodoTopics(topics) {
  return topics.filter(t => t.decision === 'todo' && !exportTodos(t).length);
}

export function tally(topics) {
  const out = {
    topics: topics.length, tabs: 0,
    todo: { topics: 0, tabs: 0 }, save_close: { topics: 0, tabs: 0 },
    keep_open: { topics: 0, tabs: 0 }, stale: { topics: 0, tabs: 0 },
    personalTodos: 0, workTodos: 0
  };
  for (const t of topics) {
    out[t.decision].topics++;
    for (const id of t.tab_ids) {
      out.tabs++;
      out[tabDecision(t, id)].tabs++;
    }
    for (const td of exportTodos(t)) {
      if (td.core4 === 'Work') out.workTodos++; else out.personalTodos++;
    }
  }
  out.sumOk = DECISIONS.reduce((n, d) => n + out[d].tabs, 0) === out.tabs;
  return out;
}

export function sortTodos(list) {
  return [...list].sort((a, b) => TIME_ORDER.indexOf(a.time) - TIME_ORDER.indexOf(b.time));
}

// Everything Apply will do, computed from the current decisions.
export function buildPlan(topics, tabMap) {
  const todos = topics.flatMap(t => exportTodos(t).map(td => ({
    ...td, title: (td.title || '').trim() || t.name
  })));
  const personal = sortTodos(todos.filter(td => td.core4 !== 'Work'));
  const work = sortTodos(todos.filter(td => td.core4 === 'Work'));

  // Folders: one per topic name; a topic closing a single tab goes to Other.
  // Stale tabs go into one separate Stale folder instead.
  const byName = new Map();
  const staleIds = [];
  let total = 0;
  for (const t of topics) {
    total += t.tab_ids.length;
    staleIds.push(...t.tab_ids.filter(id => tabMap.has(id) && tabDecision(t, id) === 'stale'));
    const ids = t.tab_ids.filter(id => tabMap.has(id) &&
      (tabDecision(t, id) === 'todo' || tabDecision(t, id) === 'save_close'));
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

  const savedIds = folders.flatMap(f => f.tabIds);
  const closeIds = [...savedIds, ...staleIds];
  return {
    personal, work, folders, savedIds, staleIds, closeIds,
    keepCount: total - closeIds.length,
    emptyTodoTopics: emptyTodoTopics(topics).map(t => t.name)
  };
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
