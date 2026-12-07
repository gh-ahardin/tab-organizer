// Pure functions behind the To-dos review page: what each tab's decision is,
// the tally, the Apply plan and the export formats. No Chrome APIs here, so
// this can be tested on its own.

export const DECISIONS = ['todo', 'save_close', 'keep_open', 'stale'];
export const DECISION_LABEL = { todo: 'To-do', save_close: 'Save & close', keep_open: 'Keep open', stale: 'Stale' };
const PRIORITY = { Critical: 'high', Important: 'medium', Later: 'low' };
const TIME_ORDER = ['Critical', 'Important', 'Later'];
export const OTHER_FOLDER = 'Other';
export const STALE_DAYS = 60;
const AREAS = ['Body', 'Being', 'Balance', 'Business'];

// Page state for a topic from the analysis: the model's per-tab Stale
// suggestions start as overrides.
export function initTopic(topic, tabMap) {
  const t = {
    ...topic,
    tab_ids: (topic.tab_ids || []).filter(id => tabMap.has(id)),
    todos: (topic.todos || []).map(td => ({ ...td })),
    ideas: (topic.ideas || []).map(idea => ({ ...idea })),
    relevance: topic.relevance || 'medium',
    suggested_todos: (topic.todos || []).map(td => ({ ...td })), // for "Reset to Claude's suggestions"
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

// Focus tabs start as Keep open, even inside a topic that is closing.
// Returns the focus tab IDs that exist, in order.
export function applyFocus(topics, focusIds) {
  const kept = [];
  for (const id of focusIds || []) {
    const topic = topics.find(t => t.tab_ids.includes(id));
    if (!topic || kept.includes(id)) continue;
    kept.push(id);
    if (topic.decision !== 'keep_open') topic.overrides[id] = 'keep_open';
    else delete topic.overrides[id];
  }
  return kept;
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
    personalTodos: 0, workTodos: 0, ideas: 0
  };
  for (const t of topics) {
    out.ideas += (t.ideas || []).length;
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

// ── Quick changes (bulk), each undoable ────────────────────────────

// The decisions and to-dos of every topic, to undo a quick change.
export function snapshot(topics) {
  return topics.map(t => ({
    decision: t.decision, overrides: { ...t.overrides }, note: t.note,
    todos: t.todos.map(td => ({ ...td }))
  }));
}

export function restore(topics, snap) {
  topics.forEach((t, i) => {
    if (!snap[i]) return;
    t.decision = snap[i].decision;
    t.overrides = { ...snap[i].overrides };
    t.note = snap[i].note;
    t.todos = snap[i].todos.map(td => ({ ...td }));
  });
}

export const BULK = {
  reset: 'Reset to Claude’s suggestions',
  focus_only: 'Keep only Focus open',
  past_done: 'Past & done → Save & close',
  stale_old: `Untouched ${STALE_DAYS}+ days → Stale`
};

// Applies one quick change. ctx: { focusIds, now }.
export function applyBulk(kind, topics, tabMap, ctx = {}) {
  const focus = new Set(ctx.focusIds || []);
  const now = ctx.now ?? Date.now();
  const tabOf = id => tabMap.get(id) || { id, title: '' };

  if (kind === 'reset') {
    for (const t of topics) {
      t.decision = t.suggested || 'keep_open';
      t.overrides = {};
      t.note = '';
      t.todos = (t.suggested_todos || []).map(td => ({ ...td }));
      if (t.decision !== 'stale') {
        for (const id of t.stale_tab_ids || []) if (t.tab_ids.includes(id)) t.overrides[id] = 'stale';
      }
    }
    applyFocus(topics, [...focus]);
  } else if (kind === 'focus_only') {
    for (const t of topics) {
      if (t.decision === 'keep_open') {
        setTopicDecision(t, 'save_close', tabMap);
        for (const id of t.tab_ids) if (focus.has(id)) setTabDecision(t, tabOf(id), 'keep_open');
      }
      for (const id of t.tab_ids) {
        if (!focus.has(id) && tabDecision(t, id) === 'keep_open') setTabDecision(t, tabOf(id), 'save_close');
      }
    }
  } else if (kind === 'past_done') {
    for (const t of topics) {
      if ((t.state === 'past' || t.state === 'done') && (t.decision === 'todo' || t.decision === 'keep_open')) {
        setTopicDecision(t, 'save_close', tabMap);
      }
    }
  } else if (kind === 'stale_old') {
    for (const t of topics) {
      if (t.decision === 'todo') continue;
      for (const id of t.tab_ids) {
        const last = tabMap.get(id)?.lastAccessed;
        if (focus.has(id) || typeof last !== 'number' || last <= 0) continue;
        const d = tabDecision(t, id);
        if (d === 'stale' || d === 'todo') continue;
        if (now - last >= STALE_DAYS * 86400000) setTabDecision(t, tabOf(id), 'stale');
      }
    }
  }
}

// What a quick change would do, without doing it.
export function previewBulk(kind, topics, tabMap, ctx) {
  const before = topics.map(t => t.tab_ids.map(id => tabDecision(t, id)));
  const snap = snapshot(topics);
  applyBulk(kind, topics, tabMap, ctx);
  let tabs = 0, changedTopics = 0;
  topics.forEach((t, i) => {
    const n = t.tab_ids.filter((id, k) => tabDecision(t, id) !== before[i][k]).length;
    const todosChanged = t.todos.length !== snap[i].todos.length;
    tabs += n;
    if (n || t.decision !== snap[i].decision || todosChanged) changedTopics++;
  });
  restore(topics, snap);
  return { tabs, topics: changedTopics };
}

// ── Ideas ──────────────────────────────────────────────────────────

// Every idea with its topic's name and area. Work ideas are kept apart.
export function allIdeas(topics) {
  return topics.flatMap(t => (t.ideas || [])
    .filter(idea => (idea.title || '').trim() || (idea.note || '').trim())
    .map(idea => ({ ...idea, title: (idea.title || '').trim() || t.name, topic: t.name, core4: t.core4 })));
}

// Everything Apply will do, computed from the current decisions.
// `focusIds` are the Focus tabs; `stampLabel` dates the bookmark folders.
export function buildPlan(topics, tabMap, focusIds = [], stampLabel = '') {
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
  const closing = new Set(closeIds);
  const ideas = allIdeas(topics);
  const t = tally(topics);
  const rootFolder = `Tab Organizer — To-dos — ${stampLabel}`;
  const staleFolder = `Tab Organizer — Stale — ${stampLabel}`;
  return {
    personal, work, folders, savedIds, staleIds, closeIds,
    keepCount: total - closeIds.length,
    emptyTodoTopics: emptyTodoTopics(topics).map(t => t.name),
    ideas: ideas.filter(i => i.core4 !== 'Work'),
    workIdeas: ideas.filter(i => i.core4 === 'Work'),
    focusKept: focusIds.filter(id => tabMap.has(id) && !closing.has(id)),
    stampLabel, rootFolder, staleFolder,
    counts: { tabs: t.tabs, topics: t.topics, kept: total - closeIds.length, saved: savedIds.length, stale: staleIds.length },
    // Where each topic's tabs end up, for the session summary.
    topicRows: topics.map(topic => {
      const saved = topic.tab_ids.filter(id => tabMap.has(id) &&
        (tabDecision(topic, id) === 'todo' || tabDecision(topic, id) === 'save_close')).length;
      const stale = topic.tab_ids.filter(id => tabMap.has(id) && tabDecision(topic, id) === 'stale').length;
      return {
        name: topic.name, core4: topic.core4, decision: topic.decision, tabs: topic.tab_ids.length,
        saved, stale, kept: topic.tab_ids.length - saved - stale,
        folder: saved ? `${rootFolder} / ${saved === 1 ? OTHER_FOLDER : topic.name}` : ''
      };
    })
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

function md(s) {
  return String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\[\]*_`])/g, '\\$1').trim();
}

function mdLink(tab) {
  return `[${md(tab.title)}](${tab.url.replace(/\)/g, '%29')})`;
}

function ideaLines(idea, tabMap, today) {
  const lines = [`### ${md(idea.title)}`, ''];
  if (idea.note) lines.push(md(idea.note), '');
  for (const id of idea.tab_ids || []) {
    const t = tabMap.get(id);
    if (t) lines.push(`- Source: ${mdLink(t)}`);
  }
  lines.push(`- Topic: ${md(idea.topic)}`);
  lines.push(`- Captured: ${today}${idea.from_title_only ? ' (from the page title only; the page was not read)' : ''}`);
  lines.push('');
  return lines;
}

// Personal ideas, in sections by Core 4 area. Plain Markdown for a notes app.
export function ideasMarkdown(ideas, tabMap, today) {
  const lines = [`# Ideas from browser tabs — ${today}`, ''];
  for (const area of AREAS) {
    const list = ideas.filter(i => i.core4 === area);
    if (!list.length) continue;
    lines.push(`## ${area}`, '');
    list.forEach(i => lines.push(...ideaLines(i, tabMap, today)));
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n';
}

// The record of one run. ctx: { today, focus, priorities, work }.
export function sessionMarkdown(plan, tabMap, ctx = {}) {
  const c = plan.counts;
  const lines = [`# Tab session — ${ctx.today}`, ''];
  const block = (label, text) => {
    if (String(text || '').trim()) lines.push(`**${label}:** ${md(text)}`, '');
  };
  block('Today’s focus', ctx.focus);
  block('Work', ctx.work);
  block('Priorities', ctx.priorities);

  lines.push('## Tally', '',
    `- ${c.tabs} tabs in ${c.topics} topics`,
    `- ${c.kept} kept open`,
    `- ${c.saved} saved and closed`,
    `- ${c.stale} stale, closed`, '');

  lines.push('## Focus tabs left open', '');
  if (plan.focusKept.length) plan.focusKept.forEach(id => lines.push(`- ${mdLink(tabMap.get(id))}`));
  else lines.push('None.');
  lines.push('');

  const todoLine = td => `- [ ] ${md(td.title)}${td.next_action ? ` (next: ${md(td.next_action)})` : ''}`;
  lines.push(`## To-dos added: personal (${plan.personal.length})`, '');
  for (const area of AREAS) {
    const inArea = plan.personal.filter(td => td.core4 === area);
    if (!inArea.length) continue;
    lines.push(`### ${area}`, '');
    for (const time of TIME_ORDER) {
      const list = inArea.filter(td => td.time === time);
      if (!list.length) continue;
      lines.push(`**${time}**`, '', ...list.map(todoLine), '');
    }
  }
  if (!plan.personal.length) lines.push('None.', '');
  lines.push(`## To-dos added: work (${plan.work.length})`, '');
  if (plan.work.length) lines.push(...plan.work.map(td => `- [ ] ${md(td.title)} (${td.time})`), '');
  else lines.push('None.', '');

  const ideas = [...plan.ideas, ...plan.workIdeas];
  lines.push(`## Ideas captured (${ideas.length})`, '');
  if (ideas.length) lines.push(...ideas.map(i => `- **${md(i.title)}** (${i.core4}): ${md(i.note)}`), '');
  else lines.push('None.', '');

  lines.push('## Topics', '', '| Topic | Area | Decision | Tabs | Bookmark folder |', '|---|---|---|---|---|');
  const cellMd = s => md(s).replace(/\|/g, '\\|');
  for (const r of plan.topicRows) {
    const where = [r.folder && cellMd(r.folder), r.stale ? `${r.stale} in ${cellMd(plan.staleFolder)}` : '',
      r.kept ? `${r.kept} left open` : ''].filter(Boolean).join('; ');
    lines.push(`| ${cellMd(r.name)} | ${r.core4} | ${DECISION_LABEL[r.decision]} | ${r.tabs} | ${where} |`);
  }
  return lines.join('\n') + '\n';
}

export function workMarkdown(todos, tabMap, today, ideas = []) {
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
      if (t) lines.push(`  - ${mdLink(t)}`);
    }
  }
  if (ideas.length) {
    lines.push('', '## Ideas', '');
    ideas.forEach(i => lines.push(...ideaLines(i, tabMap, today)));
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n';
}
