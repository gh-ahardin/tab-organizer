// Tabs → To-dos pipeline.
//
//   1. extract (batched): each batch of ~100 tabs is classified with the
//      extract_todos tool, in parallel up to a concurrency cap. A failed batch
//      is split in half and retried; tabs that still fail land in Reference.
//   2. validate: unknown tab IDs dropped, enums checked, each tab kept in the
//      first bucket that claims it, unclaimed tabs put in Reference.
//   3. merge (one call, when there is more than one batch or a pasted list):
//      the merge_todos tool names duplicate to-dos and to-dos already on the
//      user's list. Only indices come back, so the call stays small; the
//      merging itself is done here, so no tab can be lost.
//   4. sort in code: Critical → Important → Later.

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
const CONFIDENCE = ['high', 'medium', 'low'];
export const OTHER_TOPIC = 'Other';
const TOPIC_DESC = 'Short topic label (2-4 words) used to file the bookmark, e.g. "Oncology AI models"';

// ── Prompt + tool schemas ──────────────────────────────────────────

export const TODO_SYSTEM = `You help a busy person turn open browser tabs into to-do items. They keep tabs open as reminders ("I need to do something about this"), so most tabs stand for an unfinished intention. Your job is to name that intention so they can close the tab without losing it.

They use the "Chunk It Down" method. Every to-do gets:
- Time: Critical (needs to be done ASAP), Important (soon, but not critical), Later (can wait or isn't urgent).
- Filter: Do it myself (needs their expertise or touch), Delegate (someone else should own it), Automate (a tool, rule or recurring setup can handle it), Eliminate (drop it), Defer (schedule it for later).
- Core 4 area: Body (health, fitness), Being (mind, growth, reading, coaching), Balance (family, marriage, home, friends), Business (personal money and admin). Use Work for anything about their job: work items go to a separate list, so never file a job task under Business.
- Next physical action: the very next concrete step, small enough to start in 10 minutes. "Book the dealer service appointment", not "car stuff".

Classify every tab into exactly one bucket:
- todo: the tab stands for something they need to do. When several tabs are about the same thing (5 tabs comparing standing desks), make ONE to-do that lists all of their tab IDs.
  A cluster of three or more tabs on one topic is research toward a decision or a deliverable, even when each tab is an article, paper, repo or product page. Make it one to-do that names that outcome ("Plan an assessment of multimodal oncology AI models", "Choose a CRM for the practice"), not reading.
- reference: worth keeping but not a task (documentation they use, a recipe, a dashboard they check). It will be bookmarked.
- read_later: a standalone article, video or post they meant to read or watch, not part of a cluster and not serving one of their priorities. Do not turn these into separate to-dos. Mark keep=false when it has sat for months or looks like something they will never get to.
- done_or_stale: the task looks finished (an order confirmation, a submitted form, a "thanks for registering" page) or abandoned. Safe to close.

When the user lists their priorities, use them to decide what matters. Tabs that serve a priority are to-dos, usually Important or Critical, and their titles should say how they move that priority forward. Tabs unrelated to any priority lean toward read_later, Later, Defer or Eliminate.

Each tab line shows how long ago it was opened, its tab group if any, and whether it is pinned. A tab untouched for ${STALE_DAYS}+ days is strong evidence the item can be eliminated: if it sat open for months and nothing broke, say so and suggest Eliminate, or put it in done_or_stale. Be blunt about this. Pinned tabs are usually tools in daily use, which makes them reference.

Give every to-do, reference and read_later tab a short topic label (2-4 words, like "Oncology AI models", "House sale", "Standing desk"). Tabs are bookmarked into one folder per topic, so reuse the exact same label for related tabs, and pick topics broad enough to hold several tabs rather than one label per tab.

Write titles verb-first ("Choose a standing desk", "Renew passport"). Only fill due when the page title or URL makes a date clear; otherwise leave it empty. Never invent facts that are not in the tab. Use confidence low when the title alone doesn't make the intention clear.`;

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
    tab_ids: { type: 'array', items: { type: 'integer' }, description: 'Every tab ID this to-do covers' },
    confidence: { type: 'string', enum: CONFIDENCE },
    why: { type: 'string', description: 'One line: what in the tab(s) suggested this task' },
    topic: { type: 'string', description: TOPIC_DESC }
  },
  required: ['title', 'next_action', 'core4', 'time', 'filter', 'how', 'due', 'est_min', 'tab_ids', 'confidence', 'why', 'topic'],
  additionalProperties: false
};

export const EXTRACT_TOOL = {
  name: 'extract_todos',
  description: 'Classify every tab as a to-do, reference, read-later or done/stale, and turn the to-do tabs into Chunk It Down items. Every tab ID must appear exactly once across all buckets.',
  input_schema: {
    type: 'object',
    properties: {
      todos: { type: 'array', items: TODO_ITEM_SCHEMA },
      reference: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tab_id: { type: 'integer' },
            why: { type: 'string', description: 'A few words on why it is worth keeping' },
            topic: { type: 'string', description: TOPIC_DESC }
          },
          required: ['tab_id', 'why', 'topic'],
          additionalProperties: false
        }
      },
      read_later: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tab_id: { type: 'integer' },
            keep: { type: 'boolean', description: 'false if it should simply be dropped' },
            topic: { type: 'string', description: TOPIC_DESC }
          },
          required: ['tab_id', 'keep', 'topic'],
          additionalProperties: false
        }
      },
      done_or_stale: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tab_id: { type: 'integer' },
            reason: { type: 'string', description: 'A few words: finished, or abandoned and why' }
          },
          required: ['tab_id', 'reason'],
          additionalProperties: false
        }
      }
    },
    required: ['todos', 'reference', 'read_later', 'done_or_stale'],
    additionalProperties: false
  }
};

export const MERGE_TOOL = {
  name: 'merge_todos',
  description: 'Find to-dos that duplicate each other, saved articles that belong to a to-do, and to-dos that are already on the user\'s existing list. Refer to items only by their numbers.',
  input_schema: {
    type: 'object',
    properties: {
      merges: {
        type: 'array',
        description: 'Groups of to-dos that are the same task. Leave out items that have no duplicate.',
        items: {
          type: 'object',
          properties: {
            keep: { type: 'integer', description: 'Number of the item to keep' },
            absorb: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the duplicates folded into it' },
            title: { type: 'string', description: 'A better verb-first title for the merged item, or empty to keep the original' }
          },
          required: ['keep', 'absorb', 'title'],
          additionalProperties: false
        }
      },
      promote_reading: {
        type: 'array',
        description: 'Saved articles (R numbers) that belong to a to-do: either several on one topic that together are research toward a decision or deliverable, or ones that serve an existing to-do. Leave standalone reading alone.',
        items: {
          type: 'object',
          properties: {
            read_items: { type: 'array', items: { type: 'integer' }, description: 'R numbers of the articles' },
            into: { type: 'integer', description: 'Number of the existing to-do they belong to, or 0 for a new to-do' },
            title: { type: 'string', description: 'For a new to-do: verb-first title naming the outcome. Otherwise empty.' },
            next_action: { type: 'string', description: 'For a new to-do: the next physical action. Otherwise empty.' },
            core4: { type: 'string', enum: CORE4 },
            time: { type: 'string', enum: TIMES },
            filter: { type: 'string', enum: FILTERS },
            topic: { type: 'string', description: 'For a new to-do: its topic label. Otherwise empty.' }
          },
          required: ['read_items', 'into', 'title', 'next_action', 'core4', 'time', 'filter', 'topic'],
          additionalProperties: false
        }
      },
      topic_renames: {
        type: 'array',
        description: 'Topic labels that mean the same thing as another label, mapped onto one shared label. Leave out labels that stay as they are.',
        items: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'A label exactly as listed' },
            to: { type: 'string', description: 'The shared label to use instead' }
          },
          required: ['from', 'to'],
          additionalProperties: false
        }
      },
      already_on_list: {
        type: 'array',
        description: 'To-dos the user already has on their existing list',
        items: {
          type: 'object',
          properties: {
            item: { type: 'integer' },
            matches: { type: 'string', description: 'The line of the existing list it matches' }
          },
          required: ['item', 'matches'],
          additionalProperties: false
        }
      }
    },
    required: ['merges', 'promote_reading', 'already_on_list', 'topic_renames'],
    additionalProperties: false
  }
};

// ── Public entry point ─────────────────────────────────────────────

export async function extractTodos(apiKey, tabs, currentList = '', priorities = '') {
  const now = Date.now();
  const prio = truncate(String(priorities || '').trim(), PRIORITIES_CHARS);
  const warnings = [];

  // 1. Extract, batched.
  const batches = chunk(tabs, BATCH_SIZE);
  const perBatch = await runWithConcurrency(batches, MAX_CONCURRENCY,
    batch => extractWithSplit(apiKey, batch, now, prio, warnings));

  // 2. Validate and bucket.
  const result = bucketize(tabs, perBatch.flat(), warnings);
  canonicalizeTopics(result);

  // 3. Merge duplicates across batches and drop what's already on the list.
  const list = String(currentList || '').trim();
  // Across batches: duplicates, related reading split between batches, and
  // topic labels each batch named differently.
  if (batches.length > 1 || (list && result.todos.length > 0)) {
    try {
      await mergeTodos(apiKey, result, list, prio, new Map(tabs.map(t => [t.id, t])));
    } catch (err) {
      warnings.push(`Couldn't merge duplicates or check against your list (${err.message}). Some to-dos may repeat.`);
    }
  }

  // 4. Sort.
  sortTodos(result.todos);
  result.todos.forEach((t, i) => { t.id = `t${i + 1}`; });
  result.warnings = warnings;
  assertAccounted(tabs, result);
  return result;
}

// ── Phase 1: extraction ────────────────────────────────────────────

async function extractWithSplit(apiKey, batch, now, prio, warnings) {
  try {
    const out = await extractBatch(apiKey, batch, now, prio);
    return [out];
  } catch (err) {
    if (batch.length >= MIN_SPLIT_SIZE * 2) {
      const mid = Math.ceil(batch.length / 2);
      const [a, b] = await Promise.all([
        extractWithSplit(apiKey, batch.slice(0, mid), now, prio, warnings),
        extractWithSplit(apiKey, batch.slice(mid), now, prio, warnings)
      ]);
      return [...a, ...b];
    }
    warnings.push(`${batch.length} tab${batch.length === 1 ? '' : 's'} couldn't be classified (${err.message}) and were put under Reference.`);
    return [{
      todos: [], read_later: [], done_or_stale: [],
      reference: batch.map(t => ({ tab_id: t.id, why: 'Not classified: Claude request failed' }))
    }];
  }
}

async function extractBatch(apiKey, batch, now, prio) {
  const userMessage = `${priorityBlock(prio)}Here are ${batch.length} of my open tabs:
${batch.map(t => todoTabLine(t, now)).join('\n')}

Classify every one of these tab IDs into exactly one bucket, and turn the to-do tabs into Chunk It Down items.`;

  return callClaude(apiKey, {
    system: TODO_SYSTEM,
    tools: [EXTRACT_TOOL],
    toolName: 'extract_todos',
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

function bucketize(tabs, outputs, warnings) {
  const tabMap = new Map(tabs.map(t => [t.id, t]));
  const claimed = new Set();
  const claim = (id) => {
    if (!Number.isInteger(id) || !tabMap.has(id) || claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };

  const todos = [];
  const reference = [];
  const readLater = [];
  const doneOrStale = [];

  // Claim order decides ties when the model puts a tab in two buckets:
  // to-dos first, then reference (keeps the tab), then the closable buckets.
  for (const out of outputs) {
    for (const raw of arr(out?.todos)) {
      const item = normalizeTodo(raw, tabMap);
      if (!item) continue;
      item.tab_ids = item.tab_ids.filter(claim);
      if (item.tab_ids.length === 0) continue;
      if (!item.title) item.title = truncate(tabMap.get(item.tab_ids[0]).title, 80);
      todos.push(item);
    }
  }
  for (const out of outputs) {
    for (const r of arr(out?.reference)) {
      if (claim(r?.tab_id)) reference.push({ tab_id: r.tab_id, why: str(r.why, 140), topic: topicOf(r.topic) });
    }
  }
  for (const out of outputs) {
    for (const r of arr(out?.read_later)) {
      if (claim(r?.tab_id)) readLater.push({ tab_id: r.tab_id, keep: r.keep !== false, topic: topicOf(r.topic) });
    }
  }
  for (const out of outputs) {
    for (const r of arr(out?.done_or_stale)) {
      if (claim(r?.tab_id)) doneOrStale.push({ tab_id: r.tab_id, reason: str(r.reason, 140) });
    }
  }

  let missed = 0;
  for (const t of tabs) {
    if (!claimed.has(t.id)) {
      claimed.add(t.id);
      reference.push({ tab_id: t.id, why: 'Not classified by Claude: review it yourself', topic: OTHER_TOPIC });
      missed++;
    }
  }
  if (missed > 0) {
    warnings.push(`Claude skipped ${missed} tab${missed === 1 ? '' : 's'}; ${missed === 1 ? 'it was' : 'they were'} put under Reference.`);
  }

  return { todos, reference, read_later: readLater, done_or_stale: doneOrStale, already_listed: [] };
}

function normalizeTodo(raw, tabMap) {
  if (!raw || typeof raw !== 'object') return null;
  let lowConfidence = false;
  const pick = (value, allowed, fallback) => {
    if (allowed.includes(value)) return value;
    lowConfidence = true;
    return fallback;
  };
  const item = {
    title: str(raw.title, 120),
    next_action: str(raw.next_action, 240),
    core4: pick(raw.core4, CORE4, 'Business'),
    time: pick(raw.time, TIMES, 'Important'),
    filter: pick(raw.filter, FILTERS, 'Do it myself'),
    how: str(raw.how, 240),
    due: str(raw.due, 40),
    est_min: Number.isFinite(raw.est_min) ? Math.min(Math.max(Math.round(raw.est_min), 1), 6000) : null,
    tab_ids: [...new Set(arr(raw.tab_ids).filter(id => Number.isInteger(id) && tabMap.has(id)))],
    confidence: CONFIDENCE.includes(raw.confidence) ? raw.confidence : 'low',
    why: str(raw.why, 240),
    topic: topicOf(raw.topic)
  };
  if (lowConfidence) item.confidence = 'low';
  return item;
}

// ── Phase 3: merge ─────────────────────────────────────────────────

async function mergeTodos(apiKey, result, currentList, prio, tabMap) {
  const items = result.todos;
  const lines = items.map((t, i) =>
    `${i + 1}. [${t.core4}] ${truncate(t.title, 100)} (next: ${truncate(t.next_action, 100)})`).join('\n') || '(none)';
  const reads = result.read_later.filter(r => r.keep);
  const readLines = reads.map((r, i) => {
    const t = tabMap.get(r.tab_id);
    return `R${i + 1}. ${truncate(t.title, 120)} — ${truncate(hostOf(t.url), 60)}`;
  }).join('\n');

  const listPart = currentList
    ? `\n\nMy existing to-do list (mark any of the items above that are already on it):\n${truncate(currentList, CURRENT_LIST_CHARS)}`
    : '\n\nI have not pasted an existing list, so leave already_on_list empty.';

  const readPart = readLines
    ? `\n\nSaved articles I kept to read later (sorted in separate batches, so related ones may have been missed):\n${readLines}`
    : '';

  const topicCounts = new Map();
  const countTopic = (t, n = 1) => topicCounts.set(t, (topicCounts.get(t) || 0) + n);
  items.forEach(t => countTopic(t.topic, t.tab_ids.length));
  result.reference.forEach(r => countTopic(r.topic));
  result.read_later.forEach(r => countTopic(r.topic));
  topicCounts.delete(OTHER_TOPIC);
  const topicPart = topicCounts.size
    ? `\n\nTopic labels used to file bookmarks (tab counts):\n${[...topicCounts].map(([t, c]) => `- ${t} (${c})`).join('\n')}`
    : '';

  const userMessage = `${priorityBlock(prio)}These to-dos were extracted from my tabs in separate batches, so the same task may appear more than once:
${lines}${readPart}${topicPart}${listPart}

Group the to-dos that are the same task (only true duplicates, not merely related items). Promote saved articles that belong to a to-do: three or more on one topic become a new to-do naming the decision or deliverable, and articles that serve an existing to-do join it. Map topic labels that mean the same thing onto one shared label. Then list the to-dos already on my existing list.`;

  const out = await callClaude(apiKey, {
    system: TODO_SYSTEM,
    tools: [MERGE_TOOL],
    toolName: 'merge_todos',
    userMessage,
    maxTokens: 8000
  });

  // Indices in the prompt are 1-based. Each item is used at most once.
  const n = items.length;
  const valid = (k) => Number.isInteger(k) && k >= 1 && k <= n;
  const owner = new Array(n).fill(-1); // index of the item it was folded into
  const retitle = new Map();
  for (const m of arr(out.merges)) {
    if (!valid(m?.keep)) continue;
    const keep = m.keep - 1;
    if (owner[keep] !== -1) continue;
    owner[keep] = keep;
    for (const a of arr(m.absorb)) {
      if (!valid(a) || owner[a - 1] !== -1) continue;
      owner[a - 1] = keep;
    }
    const title = str(m.title, 120);
    if (title) retitle.set(keep, title);
  }

  // Promote reading into to-dos. New to-dos are appended after the existing
  // ones; they're not checked against the list (the model saw them as reading).
  const readUsed = new Set();
  const promotedIds = new Set();
  const additions = new Map(); // existing index -> tab ids
  const created = [];
  for (const p of arr(out.promote_reading)) {
    const picked = arr(p?.read_items)
      .filter(k => Number.isInteger(k) && k >= 1 && k <= reads.length && !readUsed.has(k));
    const into = Number.isInteger(p?.into) ? p.into : 0;
    if (valid(into)) {
      if (!picked.length) continue;
      const root = owner[into - 1] === -1 ? into - 1 : owner[into - 1];
      picked.forEach(k => readUsed.add(k));
      const ids = picked.map(k => reads[k - 1].tab_id);
      additions.set(root, [...(additions.get(root) || []), ...ids]);
      ids.forEach(id => promotedIds.add(id));
    } else if (into === 0 && picked.length >= 2) {
      const item = normalizeTodo({
        title: p.title, next_action: p.next_action, core4: p.core4, time: p.time, filter: p.filter,
        how: '', due: '', est_min: null, confidence: 'medium',
        why: `${picked.length} saved articles on one topic`,
        topic: p.topic || reads[picked[0] - 1].topic,
        tab_ids: picked.map(k => reads[k - 1].tab_id)
      }, tabMap);
      if (!item || !item.title || item.tab_ids.length !== picked.length) continue;
      picked.forEach(k => readUsed.add(k));
      item.tab_ids.forEach(id => promotedIds.add(id));
      created.push(item);
    }
  }
  if (promotedIds.size) {
    result.read_later = result.read_later.filter(r => !promotedIds.has(r.tab_id));
  }

  const onList = new Map(); // root index -> matched line
  for (const a of arr(out.already_on_list)) {
    if (!valid(a?.item)) continue;
    const idx = a.item - 1;
    const root = owner[idx] === -1 ? idx : owner[idx];
    if (!onList.has(root)) onList.set(root, str(a.matches, 200));
  }

  const merged = [];
  for (let i = 0; i < n; i++) {
    if (owner[i] !== -1 && owner[i] !== i) continue; // folded into another item
    const item = items[i];
    for (let j = 0; j < n; j++) {
      if (j !== i && owner[j] === i) {
        item.tab_ids.push(...items[j].tab_ids);
        if (items[j].why && !item.why.includes(items[j].why)) {
          item.why = truncate(`${item.why}; ${items[j].why}`, 400);
        }
        // Keep the most urgent time across the duplicates.
        if (TIMES.indexOf(items[j].time) < TIMES.indexOf(item.time)) item.time = items[j].time;
      }
    }
    if (retitle.has(i)) item.title = retitle.get(i);
    if (additions.has(i)) item.tab_ids.push(...additions.get(i));
    if (onList.has(i)) {
      result.already_listed.push({ title: item.title, matches: onList.get(i), tab_ids: item.tab_ids, topic: item.topic });
    } else {
      merged.push(item);
    }
  }
  result.todos = [...merged, ...created];

  // Topic renames: only labels that exist can be renamed.
  const renames = new Map();
  for (const r of arr(out.topic_renames)) {
    const from = topicOf(r?.from);
    const to = topicOf(r?.to);
    if (topicCounts.has(from) && from !== to) renames.set(from, to);
  }
  if (renames.size) {
    const fix = o => { if (renames.has(o.topic)) o.topic = renames.get(o.topic); };
    [result.todos, result.already_listed, result.reference, result.read_later].forEach(list => list.forEach(fix));
  }
  canonicalizeTopics(result);
}

// Same label in different case or spacing → one spelling (the first seen).
function canonicalizeTopics(result) {
  const spelling = new Map();
  const fix = o => {
    const key = o.topic.toLowerCase();
    if (!spelling.has(key)) spelling.set(key, o.topic);
    o.topic = spelling.get(key);
  };
  [result.todos, result.already_listed, result.reference, result.read_later].forEach(list => list.forEach(fix));
}

// ── Phase 4: sort + accounting ─────────────────────────────────────

const CONF_RANK = { high: 0, medium: 1, low: 2 };

export function sortTodos(todos) {
  todos.sort((a, b) =>
    TIMES.indexOf(a.time) - TIMES.indexOf(b.time) ||
    (CONF_RANK[a.confidence] ?? 2) - (CONF_RANK[b.confidence] ?? 2) ||
    a.title.localeCompare(b.title));
}

// Every tab must be in exactly one bucket. Fails loudly if a bug breaks that.
function assertAccounted(tabs, result) {
  const seen = new Map();
  const add = (id) => seen.set(id, (seen.get(id) || 0) + 1);
  result.todos.forEach(t => t.tab_ids.forEach(id => add(id)));
  result.already_listed.forEach(t => t.tab_ids.forEach(id => add(id)));
  result.reference.forEach(r => add(r.tab_id));
  result.read_later.forEach(r => add(r.tab_id));
  result.done_or_stale.forEach(r => add(r.tab_id));
  for (const t of tabs) {
    if (seen.get(t.id) !== 1) {
      throw new Error(`Internal error: tab ${t.id} was counted ${seen.get(t.id) || 0} times. Please report this.`);
    }
  }
  if (seen.size !== tabs.length) {
    throw new Error('Internal error: the result contains unknown tabs. Please report this.');
  }
}

// ── Helpers ────────────────────────────────────────────────────────

function topicOf(v) {
  return str(v, 60).replace(/[\/\\]/g, '-') || OTHER_TOPIC;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return String(url || ''); }
}

function arr(v) { return Array.isArray(v) ? v : []; }

function str(v, max) {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
