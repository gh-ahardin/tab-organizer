// Offline tests for Tabs → To-dos mode (spec: docs/todos-mode-spec.md §8).
// Run with:  node --test tests/
// The Claude API and the Chrome APIs are replaced with fakes, so nothing
// leaves the machine and no real tabs or bookmarks are touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractTodos } from '../lib/todo-client.js';
import * as P from '../lib/todo-plan.js';

const now = Date.now();
const DAY = 86400000;

function makeTabs(n, start = 1000) {
  return Array.from({ length: n }, (_, i) => ({
    id: start + i, title: `Tab ${i}`, url: `https://ex${i}.com/p`, windowId: 1,
    lastAccessed: now - (i < 30 ? 150 : 3) * DAY, groupName: '', pinned: false
  }));
}

// A fake Claude API. Each batch returns the same five topics; the merge
// combines the trips and the desks by name.
function installFakeApi() {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const tool = body.tools[0].name;
    const msg = body.messages[0].content;
    calls.push({ tool, body });
    const ok = input => ({ ok: true, status: 200, json: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: tool, input }] }) });
    if (tool === 'merge_topics') {
      const lines = [...msg.matchAll(/^(\d+)\. \[.*?\] (\S+)/gm)].map(m => [+m[1], m[2]]);
      const idx = name => lines.filter(l => l[1] === name).map(l => l[0]);
      const h = idx('Hawaii');
      return ok({
        topic_merges: h.length ? [{ keep: h[0], absorb: [...h.slice(1), 9999, h[0]], name: 'Hawaii vacation (Aug 2026)' }] : [],
        todo_duplicates: [], already_on_list: []
      });
    }
    const ids = [...msg.matchAll(/ID (\d+):/g)].map(m => +m[1]);
    const T = (title, tab_ids = []) => ({ title, next_action: 'n', core4: 'Balance', time: 'Important', filter: 'Do it myself', how: 'h', due: '', est_min: 20, tab_ids, confidence: 'high', why: 'w' });
    const q = Math.floor(ids.length / 5);
    const desk = ids.slice(q, 2 * q);
    return ok({ topics: [
      // The model wrongly says To-do for a past trip; code must make it Save & close.
      { name: 'Hawaii', summary: 'trip', kind: 'trip', state: 'past', core4: 'Balance', suggested_decision: 'todo', reason: 'x', tab_ids: ids.slice(0, q), stale_tab_ids: [], todos: [T('Write trip review')] },
      // An unknown ID and one already claimed: both dropped. One stale tab inside.
      { name: 'Desk', summary: 'desks', kind: 'purchase', state: 'active', core4: 'Balance', suggested_decision: 'todo', reason: 'deciding', tab_ids: [...desk, 424242, ids[0]], stale_tab_ids: [desk[0], 777777], todos: [T('Choose a standing desk', desk.slice(1, 4)), T('Buy a chair mat', desk.slice(4, 6))] },
      { name: 'Reading', summary: 'articles', kind: 'reading', state: 'active', core4: 'Being', suggested_decision: 'todo', reason: '', tab_ids: ids.slice(2 * q, 3 * q), stale_tab_ids: [], todos: [T('Read: 7 saved articles')] },
      { name: 'Old shopping', summary: 'carts', kind: 'purchase', state: 'active', core4: 'Business', suggested_decision: 'stale', reason: 'untouched for months', tab_ids: ids.slice(3 * q, 4 * q), stale_tab_ids: [], todos: [] },
      { name: 'Oncology', summary: 'models', kind: 'research', state: 'active', core4: 'Work', suggested_decision: 'todo', reason: '', tab_ids: ids.slice(4 * q, ids.length - 2), stale_tab_ids: [], todos: [{ ...T('Plan an assessment'), core4: 'Work' }] }
    ]});
  };
  return calls;
}

async function analyze(n = 250) {
  const tabs = makeTabs(n);
  const calls = installFakeApi();
  const result = await extractTodos('test-key', tabs, '', 'Work: oncology');
  const tabMap = new Map(tabs.map(t => [t.id, t]));
  const topics = result.topics.map(t => P.initTopic(t, tabMap));
  return { tabs, tabMap, result, topics, calls };
}

const find = (topics, prefix) => topics.find(t => t.name.startsWith(prefix));

test('requests use the current model and ask for the tool by name', async () => {
  const { calls } = await analyze(30);
  for (const c of calls) {
    assert.equal(c.body.tool_choice.type, 'auto');
    assert.match(c.body.messages[0].content, new RegExp(`calling the ${c.tool} tool`));
  }
});

test('every tab ends up in exactly one topic; skipped tabs go to Unsorted (Keep open)', async () => {
  const { tabs, result } = await analyze();
  const seen = result.topics.flatMap(t => t.tab_ids);
  assert.equal(seen.length, tabs.length);
  assert.equal(new Set(seen).size, tabs.length);
  const unsorted = result.topics.find(t => t.unsorted);
  assert.ok(unsorted && unsorted.decision === 'keep_open');
  assert.ok(result.warnings.some(w => w.includes('Unsorted')));
});

test('§8: a past-trip topic defaults to Save & close and its tabs land in one bookmark folder', async () => {
  const { topics, tabMap } = await analyze();
  const trips = topics.filter(t => t.name.startsWith('Hawaii'));
  assert.equal(trips.length, 1, 'trip split across batches is one topic');
  assert.equal(trips[0].decision, 'save_close');
  const plan = P.buildPlan(topics, tabMap);
  const folders = plan.folders.filter(f => f.tabIds.some(id => trips[0].tab_ids.includes(id)));
  assert.equal(folders.length, 1);
  assert.deepEqual([...folders[0].tabIds].sort(), [...trips[0].tab_ids].sort());
});

test('model-suggested stale topics and stale tabs start as Stale', async () => {
  const { topics } = await analyze();
  assert.equal(find(topics, 'Old shopping').decision, 'stale');
  const desk = find(topics, 'Desk');
  const staleTabs = desk.tab_ids.filter(id => P.tabDecision(desk, id) === 'stale');
  assert.ok(staleTabs.length >= 1, 'per-tab stale suggestion applied');
  assert.ok(!staleTabs.includes(777777));
});

test('§8: a tab set to Stale ends up only in the Stale folder and is closed', async () => {
  const { topics, tabMap } = await analyze();
  const desk = find(topics, 'Desk');
  const id = desk.tab_ids.find(i => P.tabDecision(desk, i) !== 'stale');
  P.setTabDecision(desk, tabMap.get(id), 'stale');
  const plan = P.buildPlan(topics, tabMap);
  assert.ok(plan.staleIds.includes(id));
  assert.ok(plan.closeIds.includes(id));
  assert.ok(!plan.folders.some(f => f.tabIds.includes(id)), 'not in any topic folder');
  assert.ok(!plan.personal.some(td => td.tab_ids.includes(id)), 'dropped from to-do links');
});

test('Stale on a topic sets all its tabs to Stale and its to-dos are not exported', async () => {
  const { topics, tabMap } = await analyze();
  const desk = find(topics, 'Desk');
  P.setTabDecision(desk, tabMap.get(desk.tab_ids[1]), 'keep_open');
  P.setTopicDecision(desk, 'stale', tabMap);
  assert.ok(desk.tab_ids.every(id => P.tabDecision(desk, id) === 'stale'));
  assert.equal(P.exportTodos(desk).length, 0);
  const plan = P.buildPlan(topics, tabMap);
  assert.ok(desk.tab_ids.every(id => plan.staleIds.includes(id)));
});

test('a to-do whose own tabs are all Stale is not exported; the others stay', async () => {
  const { topics, tabMap } = await analyze();
  const desk = find(topics, 'Desk');
  const mat = desk.todos.find(td => td.title === 'Buy a chair mat');
  mat.tab_ids.forEach(id => P.setTabDecision(desk, tabMap.get(id), 'stale'));
  const exported = P.exportTodos(desk).map(td => td.title);
  assert.ok(!exported.includes('Buy a chair mat'));
  assert.ok(exported.includes('Choose a standing desk'));
});

test('§8: removing one of several to-dos applies the chosen decision to its own tabs only', async () => {
  const { topics, tabMap } = await analyze();
  const desk = find(topics, 'Desk');
  const mat = desk.todos.find(td => td.title === 'Buy a chair mat');
  const freed = P.tabsFreedByRemoving(desk, mat);
  assert.deepEqual(freed, mat.tab_ids);
  const note = P.removeTodo(desk, mat, 'keep_open', tabMap);
  assert.equal(note, '');
  assert.equal(desk.decision, 'todo');
  assert.ok(freed.every(id => P.tabDecision(desk, id) === 'keep_open'));
  assert.ok(desk.todos.some(td => td.title === 'Choose a standing desk'));
});

test('§8: removing the last to-do moves the topic to the chosen decision, with a note', async () => {
  const { topics, tabMap } = await analyze();
  const onc = find(topics, 'Oncology');
  assert.equal(onc.todos.length, 1);
  const note = P.removeTodo(onc, onc.todos[0], 'save_close', tabMap);
  assert.match(note, /No to-dos left, so the topic is now Save & close/);
  assert.equal(onc.decision, 'save_close');
  assert.ok(onc.tab_ids.every(id => P.tabDecision(onc, id) === 'save_close'));
});

test('§8: removing a Follow up applies the chosen decision to its one tab', async () => {
  const { topics, tabMap } = await analyze();
  const trip = find(topics, 'Hawaii');
  const tab = tabMap.get(trip.tab_ids[0]);
  P.setTabDecision(trip, tab, 'todo');
  const follow = P.effectiveTodos(trip).find(td => td.forTab === tab.id);
  assert.ok(follow, 'Follow up created');
  assert.deepEqual(P.tabsFreedByRemoving(trip, follow), [tab.id]);
  P.removeTodo(trip, follow, 'stale', tabMap);
  assert.equal(P.tabDecision(trip, tab.id), 'stale');
  assert.ok(!P.effectiveTodos(trip).some(td => td.forTab === tab.id));
});

test('a removed to-do whose tabs another to-do still uses needs no question', async () => {
  const { topics, tabMap } = await analyze();
  const desk = find(topics, 'Desk');
  const first = desk.todos[0];
  desk.todos.push({ ...first, id: 'copy', title: 'Copy' });
  assert.deepEqual(P.tabsFreedByRemoving(desk, desk.todos.at(-1)), []);
  P.removeTodo(desk, desk.todos.at(-1), null, tabMap);
  assert.equal(desk.decision, 'todo');
});

test('a To-do topic with nothing to export is flagged for the Apply summary', async () => {
  const { topics, tabMap } = await analyze();
  const onc = find(topics, 'Oncology');
  onc.todos = [];
  assert.ok(P.buildPlan(topics, tabMap).emptyTodoTopics.includes(onc.name));
});

test('§8: the tally sums to the total with all four decisions in use', async () => {
  const { topics, tabMap, tabs } = await analyze();
  const desk = find(topics, 'Desk');
  P.setTabDecision(desk, tabMap.get(desk.tab_ids[2]), 'keep_open');
  const t = P.tally(topics);
  for (const d of P.DECISIONS) assert.ok(t[d].tabs > 0, `${d} in use`);
  assert.equal(P.DECISIONS.reduce((n, d) => n + t[d].tabs, 0), tabs.length);
  assert.ok(t.sumOk);
  const plan = P.buildPlan(topics, tabMap);
  assert.equal(plan.closeIds.length + plan.keepCount, tabs.length);
  assert.equal(new Set(plan.closeIds).size, plan.closeIds.length);
});

test('exports keep their formats, and Work stays apart', async () => {
  const { topics, tabMap } = await analyze();
  const plan = P.buildPlan(topics, tabMap);
  const rows = P.sheetTsv(plan.personal, tabMap, '2026-12-06').split('\n');
  assert.ok(rows.every(r => r.split('\t').length === 15));
  assert.ok(plan.work.length && plan.work.every(td => td.core4 === 'Work'));
  assert.ok(!plan.personal.some(td => td.core4 === 'Work'));
  const rem = JSON.parse(P.remindersJson(plan.personal, tabMap));
  for (const item of rem.items) {
    assert.ok(['high', 'medium', 'low'].includes(item.priority));
    assert.ok(item.tags === undefined || item.tags[0].startsWith('#'));
    assert.match(item.notes, /How: /, 'How line kept in notes');
  }
});

test('worker: topic folders plus one Stale folder, each bookmark verified; retry replaces partial folders', async () => {
  const tabs = makeTabs(6, 1);
  let listener, nextId = 1, failUrl = tabs[2].url;
  const store = new Map();
  const removed = [];
  globalThis.chrome = {
    runtime: { onMessage: { addListener: f => { listener = f; } } },
    storage: { session: { get: async () => ({ todoTabData: tabs }) } },
    bookmarks: {
      create: async b => {
        if (b.url && b.url === failUrl) throw new Error('nope');
        const id = String(nextId++);
        store.set(id, { id, ...b });
        return { id };
      },
      get: async ids => {
        const a = [].concat(ids);
        if (a.some(i => !store.has(i))) throw new Error('missing');
        return a.map(i => store.get(i));
      },
      removeTree: async id => { removed.push(id); }
    }
  };
  await import('../background/service-worker.js');
  const send = msg => new Promise(res => listener(msg, {}, res));
  const folders = [{ title: 'Hawaii', tabIds: [1, 2, 3] }];
  const msg = { action: 'bookmarkTodos', folders, staleTabIds: [4, 5, 99] };

  let r = await send(msg);
  assert.deepEqual(r.failed, [3]);
  assert.equal(r.folderIds.length, 2);
  const parents = [...store.values()].filter(b => !b.url && !b.parentId).map(b => b.title);
  assert.ok(parents.some(t => t.startsWith('Tab Organizer — To-dos — ')));
  assert.ok(parents.some(t => t.startsWith('Tab Organizer — Stale — ')));
  const staleParent = [...store.values()].find(b => b.title?.startsWith('Tab Organizer — Stale'));
  const inStale = [...store.values()].filter(b => b.parentId === staleParent.id).map(b => b.url);
  assert.deepEqual(inStale.sort(), [tabs[3].url, tabs[4].url].sort(), 'stale tabs only in the Stale folder');

  failUrl = null;
  r = await send({ ...msg, replaceFolderIds: r.folderIds });
  assert.equal(removed.length, 2);
  assert.deepEqual(r.failed, []);
  assert.deepEqual([...r.confirmed].sort(), [1, 2, 3, 4, 5]);
});
