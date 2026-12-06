// Tabs → To-dos pipeline, organized around topics.
//
//   1. extract (batched): each batch of ~100 tabs is grouped into real-world
//      topics with the extract_topics tool, in parallel up to a concurrency
//      cap. A failed batch is split in half and retried; tabs that still fail
//      go into an "Unsorted" topic that stays open.
//   2. validate: unknown tab IDs dropped, enums checked, each tab kept in the
//      first topic that claims it, unclaimed tabs put in "Unsorted".
//   3. merge (one call, when there is more than one batch or a pasted list):
//      the merge_topics tool names topics that are the same subject across
//      batches, duplicate to-dos, and to-dos already on the user's list. Only
//      numbers come back; the merging is done here, so no tab can be lost.
//   4. sort: To-do topics first, then Save & close, then Keep open.

import { callClaude, chunk, runWithConcurrency, truncate } from './claude-client.js';

const BATCH_SIZE = 100;
const MAX_CONCURRENCY = 4;
const MIN_SPLIT_SIZE = 25;         // below this a failed batch is not split again
const STALE_DAYS = 60;
const CURRENT_LIST_CHARS = 20000;  // cap on the pasted list sent to the merge call
const PRIORITIES_CHARS = 4000;     // cap on the priorities sent with every call

export const CORE4 = ['Body', 'Being', 'Balance', 'Business', 'Work'];
export const TIMES = ['Critical', 'Important', 'Later'];
export const FILTERS = ['Do it myself', 'Delegate', 'Automate', 'Eliminate', 'Defer'];
export const KINDS = ['trip', 'event', 'purchase', 'project', 'research', 'reference', 'reading', 'admin', 'other'];
export const STATES = ['active', 'upcoming', 'past', 'done'];
export const DECISIONS = ['todo', 'save_close', 'keep_open', 'stale'];
export const UNSORTED = 'Unsorted';
const CONFIDENCE = ['high', 'medium', 'low'];

// ── Prompt + tool schemas ──────────────────────────────────────────

export const TODO_SYSTEM = `You help a busy person clear their browser tabs. They keep tabs open as reminders ("I need to do something about this"), so most open tabs stand for an unfinished intention, or for something already finished that they never closed.

Group the tabs into topics: one topic per real-world thing the tabs are about, such as a project, trip, event, purchase, decision, research thread, or a body of reference material. Group by subject, not by type of page: a vacation's flights, hotel, activity pages and restaurant articles all belong to one "Hawaii vacation" topic, and five tabs comparing standing desks are one "Standing desk" topic. Standalone articles and videos that belong to no other topic go into one topic named "Reading pile" (kind reading). Every tab ID goes into exactly one topic.

For each topic:
- name: short and specific, with a date when the tabs make one clear ("Hawaii vacation (Aug 2026)", "Standing desk", "Mom's clinical trial").
- summary: one line on what the tabs are.
- kind: trip, event, purchase, project, research, reference, reading, admin or other.
- state: active (still in progress), upcoming (planned, hasn't happened yet), past (a trip or event whose dates have passed), done (finished: ordered, submitted, paid, decided).
- core4 area: Body (health, fitness), Being (mind, growth, reading, coaching), Balance (family, marriage, home, friends), Business (personal money and admin). Use Work for anything about their job: work items go to a separate list, so never file a job topic under Business.
- suggested_decision:
  - todo: something still needs doing. Give the to-dos; afterwards the tabs are bookmarked and closed.
  - save_close: nothing left to do: reference material, finished or past things, abandoned research. The tabs are bookmarked into the topic's folder and closed.
  - keep_open: tools in daily use, or something they are working in right now. Pinned tabs usually belong here.
  - stale: they don't need it anymore. Idle browsing, curiosity and shopping (searches, product pages, articles) untouched for ${STALE_DAYS}+ days with no sign of an open decision. The tabs are closed with no to-do (still bookmarked, in a separate Stale folder).
  Past and done topics are never todo. Prefer save_close over stale for anything they would plausibly want to find again: a finished trip, documents, receipts, confirmations.
- stale_tab_ids: in a topic that is not stale itself, the tabs that are stale on their own (an old product page in a still-open purchase decision). Empty otherwise.
- reason: a few words on why ("Trip is over", "Still choosing a desk").
- todos: only for todo topics, usually one and at most a few. A research thread toward a decision becomes one to-do that names the outcome ("Plan an assessment of multimodal oncology AI models"), not reading. The Reading pile gets one to-do, "Read: N saved articles" (Being, Later, Defer), or save_close if it is mostly stale.

Every to-do uses the "Chunk It Down" method:
- title: verb-first ("Choose a standing desk", "Renew passport").
- next_action: the very next physical step, small enough to start in 10 minutes. "Book the dealer service appointment", not "car stuff".
- time: Critical (needs to be done ASAP), Important (soon, but not critical), Later (can wait or isn't urgent).
- filter: Do it myself (needs their expertise or touch), Delegate (someone else should own it), Automate (a tool, rule or recurring setup can handle it), Eliminate (drop it), Defer (schedule it for later).
- core4: as above.
- due: only when the page title or URL makes a date clear; otherwise empty.

When the user lists their priorities, use them to decide what matters: topics that serve a priority are todo, usually Important or Critical, and the to-do titles say how they move that priority forward. Topics unrelated to any priority lean toward save_close, Later, Defer or Eliminate.

Each tab line shows how long ago it was opened, its tab group if any, and whether it is pinned. Use the age to judge state and staleness. A topic untouched for ${STALE_DAYS}+ days where nothing broke is evidence it can go: suggest stale (or save_close if it is worth finding again) and say so bluntly in the reason. Tab group names are strong hints about topics.

Never invent facts that are not in the tabs. Use confidence low when the titles alone don't make the intention clear.`;

const TODO_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Verb-first to-do title, under 80 characters' },
    next_action: { type: 'string', description: 'The very next physical action, small enough to start in 10 minutes' },
    core4: { type: 'string', enum: CORE4 },
    time: { type: 'string', enum: TIMES },
    filter: { type: 'string', enum: FILTERS },
    how: { type: 'string', description: 'For Delegate: who or what kind of person, and how to hand it off. For Automate: which tool or rule. Otherwise empty.' },
    due: { type: 'string', description: 'A date only if the page title or URL makes it clear (YYYY-MM-DD when possible), else empty' },
    est_min: { type: 'integer', description: 'Estimated minutes to finish the whole item' },
    tab_ids: { type: 'array', items: { type: 'integer' }, description: 'The tabs of this topic that this to-do is about' },
    confidence: { type: 'string', enum: CONFIDENCE },
    why: { type: 'string', description: 'One line: what in the tabs suggested this task' }
  },
  required: ['title', 'next_action', 'core4', 'time', 'filter', 'how', 'due', 'est_min', 'tab_ids', 'confidence', 'why'],
  additionalProperties: false
};

export const EXTRACT_TOOL = {
  name: 'extract_topics',
  description: 'Group every tab into real-world topics, suggest a decision for each topic, and write Chunk It Down to-dos for the topics that still need doing. Every tab ID must appear in exactly one topic.',
  input_schema: {
    type: 'object',
    properties: {
      topics: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short, specific topic name, with a date when clear' },
            summary: { type: 'string', description: 'One line on what these tabs are' },
            kind: { type: 'string', enum: KINDS },
            state: { type: 'string', enum: STATES },
            core4: { type: 'string', enum: CORE4 },
            suggested_decision: { type: 'string', enum: DECISIONS },
            reason: { type: 'string', description: 'A few words on why this decision' },
            tab_ids: { type: 'array', items: { type: 'integer' }, description: 'Every tab ID in this topic' },
            stale_tab_ids: { type: 'array', items: { type: 'integer' }, description: 'Tabs of this topic that are stale on their own, when the topic itself is not stale; else empty' },
            todos: { type: 'array', items: TODO_ITEM_SCHEMA, description: 'Only for todo topics; empty otherwise' }
          },
          required: ['name', 'summary', 'kind', 'state', 'core4', 'suggested_decision', 'reason', 'tab_ids', 'stale_tab_ids', 'todos'],
          additionalProperties: false
        }
      }
    },
    required: ['topics'],
    additionalProperties: false
  }
};

export const MERGE_TOOL = {
  name: 'merge_topics',
  description: 'Combine topics from different batches that are the same real-world subject, find duplicate to-dos, and find to-dos already on the user\'s existing list. Refer to topics and to-dos only by their numbers.',
  input_schema: {
    type: 'object',
    properties: {
      topic_merges: {
        type: 'array',
        description: 'Groups of topics that are the same subject. Leave out topics that have no duplicate.',
        items: {
          type: 'object',
          properties: {
            keep: { type: 'integer', description: 'Number of the topic to keep' },
            absorb: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the topics folded into it' },
            name: { type: 'string', description: 'A better name for the combined topic, or empty to keep the original' }
          },
          required: ['keep', 'absorb', 'name'],
          additionalProperties: false
        }
      },
      todo_duplicates: {
        type: 'array',
        description: 'Groups of to-dos (T numbers) that are the same task. Leave out to-dos with no duplicate.',
        items: {
          type: 'object',
          properties: {
            keep: { type: 'integer' },
            absorb: { type: 'array', items: { type: 'integer' } }
          },
          required: ['keep', 'absorb'],
          additionalProperties: false
        }
      },
      already_on_list: {
        type: 'array',
        description: 'To-dos (T numbers) the user already has on their existing list',
        items: {
          type: 'object',
          properties: {
            todo: { type: 'integer' },
            matches: { type: 'string', description: 'The line of the existing list it matches' }
          },
          required: ['todo', 'matches'],
          additionalProperties: false
        }
      }
    },
    required: ['topic_merges', 'todo_duplicates', 'already_on_list'],
    additionalProperties: false
  }
};

// ── Public entry point ─────────────────────────────────────────────

export async function extractTodos(apiKey, tabs, currentList = '', priorities = '') {
  const now = Date.now();
  const warnings = [];
  const prio = truncate(String(priorities || '').trim(), PRIORITIES_CHARS);
  const tabMap = new Map(tabs.map(t => [t.id, t]));

  // 1. Extract, batched.
  const batches = chunk(tabs, BATCH_SIZE);
  const perBatch = await runWithConcurrency(batches, MAX_CONCURRENCY,
    batch => extractWithSplit(apiKey, batch, now, prio, warnings));

  // 2. Validate.
  let topics = combineSameName(validateTopics(tabs, perBatch.flat(), warnings));

  // 3. Merge across batches and drop to-dos already on the list.
  const list = String(currentList || '').trim();
  const hasTodos = topics.some(t => t.todos.length);
  if (topics.length > 1 && (batches.length > 1 || (list && hasTodos))) {
    try {
      topics = await mergeTopics(apiKey, topics, list, prio, tabMap, now);
    } catch (err) {
      warnings.push(`Couldn't combine topics across batches or check your list (${err.message}). Some topics or to-dos may repeat.`);
    }
  }

  // 4. Final clean-up, sort, ids.
  topics.forEach(finalizeTopic);
  sortTopics(topics);
  let todoN = 0;
  topics.forEach((t, i) => {
    t.id = `p${i + 1}`;
    t.todos.forEach(td => { td.id = `t${++todoN}`; });
  });
  assertAccounted(tabs, topics);
  return { topics, warnings };
}

// ── Phase 1: extraction ────────────────────────────────────────────

async function extractWithSplit(apiKey, batch, now, prio, warnings) {
  try {
    return [await extractBatch(apiKey, batch, now, prio)];
  } catch (err) {
    if (batch.length >= MIN_SPLIT_SIZE * 2) {
      const mid = Math.ceil(batch.length / 2);
      const [a, b] = await Promise.all([
        extractWithSplit(apiKey, batch.slice(0, mid), now, prio, warnings),
        extractWithSplit(apiKey, batch.slice(mid), now, prio, warnings)
      ]);
      return [...a, ...b];
    }
    warnings.push(`${batch.length} tab${batch.length === 1 ? '' : 's'} couldn't be sorted (${err.message}). ${batch.length === 1 ? 'It is' : 'They are'} in "${UNSORTED}" and will stay open.`);
    // No topics: these tabs fall through to Unsorted.
    return [{ topics: [], failedIds: batch.map(t => t.id) }];
  }
}

async function extractBatch(apiKey, batch, now, prio) {
  const userMessage = `${priorityBlock(prio)}Here are ${batch.length} of my open tabs:
${batch.map(t => todoTabLine(t, now)).join('\n')}

Group every one of these tab IDs into exactly one topic, suggest a decision for each topic, and write the to-dos.`;

  return callClaude(apiKey, {
    system: TODO_SYSTEM,
    tools: [EXTRACT_TOOL],
    toolName: 'extract_topics',
    userMessage
  });
}

function priorityBlock(prio) {
  return prio ? `My current priorities:\n${prio}\n\n` : '';
}

export function todoTabLine(t, now = Date.now()) {
  const parts = [`- ID ${t.id}: "${truncate(t.title, 160)}" — ${truncate(t.url, 200)}`];
  const days = ageDays(t.lastAccessed, now);
  if (days !== null) parts.push(days === 0 ? 'opened today' : `opened ~${days} day${days === 1 ? '' : 's'} ago`);
  if (t.groupName) parts.push(`group: "${truncate(t.groupName, 40)}"`);
  if (t.pinned) parts.push('pinned');
  return parts.join(' | ');
}

export function ageDays(lastAccessed, now = Date.now()) {
  if (typeof lastAccessed !== 'number' || !Number.isFinite(lastAccessed) || lastAccessed <= 0) return null;
  return Math.max(0, Math.floor((now - lastAccessed) / 86400000));
}

// ── Phase 2: validation ────────────────────────────────────────────

function validateTopics(tabs, outputs, warnings) {
  const tabMap = new Map(tabs.map(t => [t.id, t]));
  const claimed = new Set();
  const failed = new Set(outputs.flatMap(o => arr(o?.failedIds)));
  const topics = [];

  for (const out of outputs) {
    for (const raw of arr(out?.topics)) {
      if (!raw || typeof raw !== 'object') continue;
      const ids = [...new Set(arr(raw.tab_ids))].filter(id =>
        Number.isInteger(id) && tabMap.has(id) && !claimed.has(id));
      if (!ids.length) continue;
      ids.forEach(id => claimed.add(id));
      const own = new Set(ids);
      topics.push({
        name: str(raw.name, 80) || truncate(tabMap.get(ids[0]).title, 60),
        summary: str(raw.summary, 240),
        kind: pick(raw.kind, KINDS, 'other'),
        state: pick(raw.state, STATES, 'active'),
        core4: pick(raw.core4, CORE4, 'Business'),
        suggested: pick(raw.suggested_decision, DECISIONS, 'keep_open'),
        reason: str(raw.reason, 160),
        tab_ids: ids,
        stale_tab_ids: [...new Set(arr(raw.stale_tab_ids).filter(id => own.has(id)))],
        todos: arr(raw.todos).map(td => normalizeTodo(td, own, ids)).filter(Boolean),
        already_listed: []
      });
    }
  }

  const missed = tabs.filter(t => !claimed.has(t.id)).map(t => t.id);
  if (missed.length) {
    topics.push(unsortedTopic(missed));
    const skipped = missed.filter(id => !failed.has(id)).length; // failed batches already warned
    if (skipped) {
      warnings.push(`Claude left ${skipped} tab${skipped === 1 ? '' : 's'} out of every topic. ${skipped === 1 ? 'It is' : 'They are'} in "${UNSORTED}" and will stay open.`);
    }
  }
  return topics;
}

function unsortedTopic(ids) {
  return {
    name: UNSORTED,
    summary: 'Tabs Claude could not place in a topic. Review them yourself.',
    kind: 'other', state: 'active', core4: 'Business',
    suggested: 'keep_open', reason: 'Not sorted, so left alone',
    tab_ids: ids, stale_tab_ids: [], todos: [], already_listed: [], unsorted: true
  };
}

// `own` = the topic's tab IDs; a to-do may only point at those. With none
// left it covers the whole topic.
function normalizeTodo(raw, own, topicIds) {
  if (!raw || typeof raw !== 'object') return null;
  let low = false;
  const p = (v, allowed, fallback) => {
    if (allowed.includes(v)) return v;
    low = true;
    return fallback;
  };
  const ids = [...new Set(arr(raw.tab_ids).filter(id => own.has(id)))];
  const item = {
    title: str(raw.title, 120),
    next_action: str(raw.next_action, 240),
    core4: p(raw.core4, CORE4, 'Business'),
    time: p(raw.time, TIMES, 'Important'),
    filter: p(raw.filter, FILTERS, 'Do it myself'),
    how: str(raw.how, 240),
    due: str(raw.due, 40),
    est_min: Number.isFinite(raw.est_min) ? Math.min(Math.max(Math.round(raw.est_min), 1), 6000) : null,
    tab_ids: ids.length ? ids : [...topicIds],
    confidence: CONFIDENCE.includes(raw.confidence) ? raw.confidence : 'low',
    why: str(raw.why, 240)
  };
  if (!item.title) return null;
  if (low) item.confidence = 'low';
  return item;
}

// ── Phase 3: merge ─────────────────────────────────────────────────

async function mergeTopics(apiKey, topics, currentList, prio, tabMap, now) {
  // Number every to-do across topics: T1, T2, ...
  const todoRefs = [];
  topics.forEach((t, ti) => t.todos.forEach(td => todoRefs.push({ ti, td })));

  const topicLines = topics.map((t, i) => {
    const ages = t.tab_ids.map(id => ageDays(tabMap.get(id)?.lastAccessed, now)).filter(d => d !== null);
    const age = ages.length ? `, opened ${Math.min(...ages)}–${Math.max(...ages)} days ago` : '';
    return `${i + 1}. [${t.core4} · ${t.kind} · ${t.state}] ${t.name} (${t.tab_ids.length} tabs${age}): ${truncate(t.summary, 120)}`;
  }).join('\n');
  const todoLines = todoRefs.map((r, i) =>
    `T${i + 1} (topic ${r.ti + 1}). ${truncate(r.td.title, 100)}`).join('\n') || '(none)';
  const listPart = currentList
    ? `\n\nMy existing to-do list (mark any to-dos above that are already on it):\n${truncate(currentList, CURRENT_LIST_CHARS)}`
    : '\n\nI have not pasted an existing list, so leave already_on_list empty.';

  const userMessage = `${priorityBlock(prio)}These topics were found in my tabs in separate batches, so the same subject may appear more than once:
${topicLines}

Their to-dos:
${todoLines}${listPart}

Combine topics that are the same real-world subject (a vacation split across batches is one topic; merely related subjects stay apart, and so does "${UNSORTED}"). Name the to-dos that duplicate each other, and the ones already on my existing list.`;

  const out = await callClaude(apiKey, {
    system: TODO_SYSTEM,
    tools: [MERGE_TOOL],
    toolName: 'merge_topics',
    userMessage,
    maxTokens: 8000
  });

  // Topic merges (1-based). Each topic is used at most once.
  const n = topics.length;
  const validTopic = k => Number.isInteger(k) && k >= 1 && k <= n && !topics[k - 1].unsorted;
  const owner = new Array(n).fill(-1);
  const rename = new Map();
  for (const m of arr(out.topic_merges)) {
    if (!validTopic(m?.keep) || owner[m.keep - 1] !== -1) continue;
    const keep = m.keep - 1;
    owner[keep] = keep;
    for (const a of arr(m.absorb)) {
      if (validTopic(a) && owner[a - 1] === -1) owner[a - 1] = keep;
    }
    const name = str(m.name, 80);
    if (name) rename.set(keep, name);
  }

  // Duplicate to-dos and to-dos already on the list.
  const nt = todoRefs.length;
  const validTodo = k => Number.isInteger(k) && k >= 1 && k <= nt;
  const drop = new Set();
  for (const d of arr(out.todo_duplicates)) {
    if (!validTodo(d?.keep) || drop.has(d.keep - 1)) continue;
    const keep = todoRefs[d.keep - 1].td;
    for (const a of arr(d.absorb)) {
      if (!validTodo(a) || a === d.keep || drop.has(a - 1)) continue;
      drop.add(a - 1);
      const dup = todoRefs[a - 1].td;
      if (TIMES.indexOf(dup.time) < TIMES.indexOf(keep.time)) keep.time = dup.time;
    }
  }
  const listed = new Map();
  for (const a of arr(out.already_on_list)) {
    if (validTodo(a?.todo) && !listed.has(a.todo - 1)) listed.set(a.todo - 1, str(a.matches, 200));
  }
  const listedOf = new Map(); // to-do object -> matched line
  const dropped = new Set();  // to-do objects folded into a duplicate
  todoRefs.forEach((r, i) => {
    if (listed.has(i)) listedOf.set(r.td, listed.get(i));
    else if (drop.has(i)) dropped.add(r.td);
  });

  // Build the merged topic list.
  const merged = [];
  for (let i = 0; i < n; i++) {
    if (owner[i] !== -1 && owner[i] !== i) continue;
    const topic = topics[i];
    for (let j = 0; j < n; j++) {
      if (j !== i && owner[j] === i) absorbTopic(topic, topics[j]);
    }
    if (rename.has(i)) topic.name = rename.get(i);
    merged.push(topic);
  }
  for (const topic of merged) {
    const keep = [];
    let duplicated = false;
    for (const td of topic.todos) {
      if (listedOf.has(td)) topic.already_listed.push({ title: td.title, matches: listedOf.get(td) });
      else if (dropped.has(td)) duplicated = true;
      else keep.push(td);
    }
    topic.todos = keep;
    if (duplicated && !keep.length) topic.todo_elsewhere = true;
  }
  return merged;
}

function absorbTopic(topic, other) {
  topic.tab_ids.push(...other.tab_ids);
  // A wholly stale part keeps its tabs stale inside the combined topic.
  topic.stale_tab_ids.push(...(other.suggested === 'stale' ? other.tab_ids : other.stale_tab_ids));
  topic.todos.push(...other.todos);
  topic.already_listed.push(...other.already_listed);
  if (other.summary && !topic.summary.includes(other.summary)) {
    topic.summary = truncate(`${topic.summary} ${other.summary}`.trim(), 300);
  }
  // A combined topic is only as finished as its most active part.
  if (STATES.indexOf(other.state) < STATES.indexOf(topic.state)) topic.state = other.state;
  if (other.suggested === 'todo') topic.suggested = 'todo';
  else if (topic.suggested === 'stale' && other.suggested !== 'stale') {
    // The kept part was stale: its tabs stay stale, the topic takes the other's decision.
    topic.stale_tab_ids.push(...topic.tab_ids.filter(id => !other.tab_ids.includes(id)));
    topic.suggested = other.suggested;
  }
}

// Topics with exactly the same name (ignoring case) are the same topic, even
// when the merge call is skipped or fails. Unsorted stays separate.
function combineSameName(topics) {
  const byKey = new Map();
  const out = [];
  for (const t of topics) {
    const key = t.unsorted ? null : t.name.toLowerCase();
    if (key && byKey.has(key)) absorbTopic(byKey.get(key), t);
    else {
      if (key) byKey.set(key, t);
      out.push(t);
    }
  }
  return out;
}

// ── Phase 4: clean-up, sort, accounting ────────────────────────────

function finalizeTopic(topic) {
  // Same title twice in one topic (e.g. from two batches) is one to-do.
  const byTitle = new Map();
  topic.todos = topic.todos.filter(td => {
    const key = td.title.toLowerCase();
    const first = byTitle.get(key);
    if (!first) { byTitle.set(key, td); return true; }
    first.tab_ids = [...new Set([...first.tab_ids, ...td.tab_ids])];
    if (TIMES.indexOf(td.time) < TIMES.indexOf(first.time)) first.time = td.time;
    return false;
  });
  // Past and done topics default to Save & close, never To-do.
  if ((topic.state === 'past' || topic.state === 'done') && topic.suggested === 'todo') {
    topic.suggested = 'save_close';
    topic.reason = topic.state === 'past' ? 'It is over' : 'It is finished';
  }
  if (topic.suggested === 'todo' && topic.todos.length === 0) {
    if (topic.already_listed.length) {
      topic.suggested = 'save_close';
      topic.reason = 'Already on your list';
    } else if (topic.todo_elsewhere) {
      topic.suggested = 'save_close';
      topic.reason = 'Its to-do is under another topic';
    } else {
      topic.todos.push({
        title: `Follow up: ${topic.name}`,
        next_action: 'Open the saved tabs and decide the next step',
        core4: topic.core4, time: 'Later', filter: 'Do it myself',
        how: '', due: '', est_min: null, tab_ids: [...topic.tab_ids],
        confidence: 'low', why: topic.reason || topic.summary
      });
    }
  }
  // One "Read: N saved articles" per reading pile, with the right count.
  if (topic.kind === 'reading') {
    let seen = false;
    topic.todos = topic.todos.filter(td => {
      if (!/^Read: \d+ saved/.test(td.title)) return true;
      if (seen) return false;
      seen = true;
      const n = topic.tab_ids.length;
      td.title = `Read: ${n} saved article${n === 1 ? '' : 's'}`;
      td.tab_ids = [...topic.tab_ids];
      return true;
    });
  }
  // Per-tab Stale only means something inside a topic that isn't Stale.
  const own = new Set(topic.tab_ids);
  topic.stale_tab_ids = topic.suggested === 'stale'
    ? [] : [...new Set(topic.stale_tab_ids)].filter(id => own.has(id));
  topic.decision = topic.suggested;
}

const DECISION_RANK = { todo: 0, save_close: 1, keep_open: 2, stale: 3 };

export function topicTimeRank(topic) {
  const ranks = topic.todos.map(td => TIMES.indexOf(td.time)).filter(r => r >= 0);
  return ranks.length ? Math.min(...ranks) : TIMES.length;
}

export function sortTopics(topics) {
  topics.sort((a, b) =>
    (a.unsorted ? 1 : 0) - (b.unsorted ? 1 : 0) ||
    DECISION_RANK[a.decision ?? a.suggested] - DECISION_RANK[b.decision ?? b.suggested] ||
    topicTimeRank(a) - topicTimeRank(b) ||
    b.tab_ids.length - a.tab_ids.length);
}

// Every tab must be in exactly one topic. Fails loudly if a bug breaks that.
function assertAccounted(tabs, topics) {
  const seen = new Map();
  topics.forEach(t => t.tab_ids.forEach(id => seen.set(id, (seen.get(id) || 0) + 1)));
  for (const t of tabs) {
    if (seen.get(t.id) !== 1) {
      throw new Error(`Internal error: tab ${t.id} is in ${seen.get(t.id) || 0} topics. Please report this.`);
    }
  }
  if (seen.size !== tabs.length) {
    throw new Error('Internal error: the result contains unknown tabs. Please report this.');
  }
}

// ── Helpers ────────────────────────────────────────────────────────

function pick(v, allowed, fallback) {
  return allowed.includes(v) ? v : fallback;
}

function arr(v) { return Array.isArray(v) ? v : []; }

function str(v, max) {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
