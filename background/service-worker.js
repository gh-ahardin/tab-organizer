import { analyzeTabs } from '../lib/claude-client.js';
import { extractTodos } from '../lib/todo-client.js';
import {
  contentSettings, unreadableReason, estimateRun, formatExtract, extractPageContent
} from '../lib/page-content.js';

const READ_CONCURRENCY = 8;   // loaded tabs read at once
const WAKE_CONCURRENCY = 4;   // sleeping tabs reloaded at once
const READ_TIMEOUT_MS = 8000;
const WAKE_TIMEOUT_MS = 20000;

const SKIPPED_SCHEMES = ['chrome://', 'chrome-extension://', 'about:', 'edge://', 'data:'];

function isSkippable(tab) {
  if (!tab.url || !tab.title) return true;
  if (tab.title === 'New Tab' || tab.title === '') return true;
  return SKIPPED_SCHEMES.some(scheme => tab.url.startsWith(scheme));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'analyzeTabs') {
    handleAnalyzeTabs(message.goal).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true; // keep channel open for async response
  }

  if (message.action === 'extractTodos') {
    handleExtractTodos(message).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.action === 'estimateTodos') {
    handleEstimateTodos(message.windowId).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.action === 'bookmarkTodos') {
    handleBookmarkTodos(message.folders, message.staleTabIds, message.replaceFolderIds, message.stamp).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.action === 'bookmarkTabs') {
    handleBookmarkTabs(message.excludedIds).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.action === 'closeTabs') {
    handleCloseTabs(message.idsToClose).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }
});

async function handleAnalyzeTabs(goal) {
  const { anthropicApiKey } = await chrome.storage.local.get('anthropicApiKey');
  if (!anthropicApiKey) {
    return { error: 'No API key set. Please open Settings and enter your Anthropic API key.' };
  }

  const allTabs = await chrome.tabs.query({});
  const tabs = allTabs.filter(t => !isSkippable(t)).map(t => ({
    id: t.id,
    title: t.title,
    url: t.url,
    windowId: t.windowId
  }));

  if (tabs.length === 0) {
    return { error: 'No organizable tabs found. Open some tabs first!' };
  }

  const result = await analyzeTabs(anthropicApiKey, tabs, goal);

  await chrome.storage.session.set({
    analysisResult: result,
    tabData: tabs,
    goal
  });

  await chrome.tabs.create({ url: chrome.runtime.getURL('review/review.html') });

  return { success: true, tabCount: tabs.length };
}

async function handleBookmarkTabs(excludedIds) {
  // Read the tab data and groups from session storage rather than the message —
  // avoids serializing the whole tab array across the message channel.
  const { analysisResult, tabData } = await chrome.storage.session.get(['analysisResult', 'tabData']);
  if (!analysisResult || !tabData) {
    return { error: 'Session data expired. Please re-run the analysis from the toolbar.' };
  }

  const excluded = new Set(Array.isArray(excludedIds) ? excludedIds : []);
  const groups = Array.isArray(analysisResult.groups) ? analysisResult.groups : [];
  const tabMap = new Map(tabData.map(t => [t.id, t]));
  const folders = groups.map(group => ({
    title: `${group.name} (${group.relevance})`,
    tabs: group.tabs.map(id => tabMap.get(id)).filter(tab => tab && !excluded.has(tab.id))
  }));
  const count = await createBookmarkTree('Tab Organizer', folders);

  return { success: true, count };
}

async function handleCloseTabs(idsToClose) {
  // Skip tabs the user already closed by hand: one stale ID would otherwise
  // make chrome.tabs.remove reject the whole call.
  const open = new Set((await chrome.tabs.query({})).map(t => t.id));
  const validIds = (Array.isArray(idsToClose) ? idsToClose : [])
    .filter(id => typeof id === 'number' && open.has(id));
  if (validIds.length > 0) {
    await chrome.tabs.remove(validIds);
  }
  return { success: true, closed: validIds.length };
}

// Creates "<prefix> — <timestamp>" with one subfolder per entry in `folders`
// ({ title, tabs }); an entry with a null title puts its bookmarks directly in
// the parent. Returns how many bookmarks were made.
async function createBookmarkTree(prefix, folders) {
  // Include the time so re-running on the same day (e.g. tabs from another
  // machine) creates a distinct, clearly-labeled folder instead of a second
  // folder with an identical name.
  const stamp = new Date().toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
  });

  const parentFolder = await chrome.bookmarks.create({ title: `${prefix} — ${stamp}` });

  // Folders are created sequentially (there are only a handful), but each
  // folder's bookmarks are created in parallel — this collapses the wall-clock
  // time from O(total tabs) sequential round-trips to O(number of groups).
  // Order within a folder is not guaranteed, which is fine for topic groups.
  let count = 0;
  for (const f of folders) {
    if (!f.tabs.length) continue;
    const parentId = f.title == null
      ? parentFolder.id
      : (await chrome.bookmarks.create({ parentId: parentFolder.id, title: f.title })).id;
    await Promise.all(f.tabs.map(tab =>
      chrome.bookmarks.create({ parentId, title: tab.title, url: tab.url })
    ));
    count += f.tabs.length;
  }

  // If every tab was excluded, don't leave an empty parent folder behind.
  if (count === 0) {
    await chrome.bookmarks.remove(parentFolder.id).catch(() => {});
  }
  return count;
}

// ── Tabs → To-dos mode ─────────────────────────────────────────────

async function loadContentSettings() {
  const stored = await chrome.storage.local.get(['readContent', 'contentChars', 'wakeSleeping', 'skipSites']);
  const has = await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false);
  return contentSettings(stored, has);
}

async function organizableTabs(windowId) {
  const all = await chrome.tabs.query(Number.isInteger(windowId) ? { windowId } : {});
  return all.filter(t => !isSkippable(t));
}

// What a run would read and roughly how much it would send, for the popup's
// confirmation. Nothing is read or sent here.
async function handleEstimateTodos(windowId) {
  const cfg = await loadContentSettings();
  const kept = await organizableTabs(windowId);
  return { ...estimateRun(kept, cfg), enabled: cfg.enabled, wakeSleeping: cfg.wakeSleeping, chars: cfg.chars };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

async function runPool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]).catch(() => {});
  }));
}

async function readOne(tab, chars) {
  try {
    const [res] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: extractPageContent, args: [chars]
    }), READ_TIMEOUT_MS);
    const text = formatExtract(res?.result, chars);
    if (text) tab.extract = text; else tab.readReason = 'empty';
  } catch {
    tab.readReason = 'error';
  }
}

// Reloads a sleeping tab, reads it, and puts it back to sleep.
async function wakeAndRead(tab, chars) {
  try {
    await chrome.tabs.reload(tab.id);
    const start = Date.now();
    for (;;) {
      await new Promise(r => setTimeout(r, 500));
      const t = await chrome.tabs.get(tab.id);
      if (t.status === 'complete' && !t.discarded) break;
      if (Date.now() - start > WAKE_TIMEOUT_MS) throw new Error('timeout');
    }
    await readOne(tab, chars);
  } catch {
    tab.readReason = 'error';
  }
  // Chrome may give a discarded tab a new ID; keep ours in step.
  const again = await chrome.tabs.discard(tab.id).catch(() => null);
  if (again && again.id !== tab.id) tab.id = again.id;
}

// Fills in tab.extract (page text) or tab.readReason (why there is none).
// `raw` holds Chrome's tab objects, for the discarded flag.
async function readPages(tabs, raw, cfg) {
  const rawById = new Map(raw.map(t => [t.id, t]));
  const loaded = [], sleeping = [];
  for (const tab of tabs) {
    const r = rawById.get(tab.id);
    const reason = unreadableReason({ url: tab.url, discarded: !!r?.discarded }, cfg);
    if (reason) tab.readReason = reason;
    else if (r?.discarded) sleeping.push(tab);
    else loaded.push(tab);
  }
  await runPool(loaded, READ_CONCURRENCY, tab => readOne(tab, cfg.chars));
  await runPool(sleeping, WAKE_CONCURRENCY, tab => wakeAndRead(tab, cfg.chars));
}

// msg: { currentList, priorities, work, focus, windowId }. `windowId` limits
// the run to one window ("This window only" in the popup).
async function handleExtractTodos(msg) {
  const { anthropicApiKey } = await chrome.storage.local.get('anthropicApiKey');
  if (!anthropicApiKey) {
    return { error: 'No API key set. Please open Settings and enter your Anthropic API key.' };
  }

  const kept = await organizableTabs(msg.windowId);
  if (kept.length === 0) {
    return { error: 'No organizable tabs found. Open some tabs first!' };
  }

  // Ages are recorded here, before any sleeping tab is reloaded.
  const groupNames = await getGroupNames(kept);
  const tabs = kept.map(t => ({
    id: t.id,
    title: t.title,
    url: t.url,
    windowId: t.windowId,
    lastAccessed: typeof t.lastAccessed === 'number' ? t.lastAccessed : null,
    groupName: groupNames.get(t.groupId) || '',
    pinned: !!t.pinned,
    favIconUrl: t.favIconUrl || '' // shown on the review page only, never sent to Claude
  }));

  const cfg = await loadContentSettings();
  await readPages(tabs, kept, cfg);

  const text = v => (typeof v === 'string' ? v : '');
  const context = { focus: text(msg.focus), work: text(msg.work), priorities: text(msg.priorities) };
  const result = await extractTodos(anthropicApiKey, tabs, { ...context, currentList: text(msg.currentList) });

  // The review page needs to know which tabs were read, not the text itself.
  const reasons = {};
  let read = 0;
  for (const t of tabs) {
    if (t.extract) read++; else reasons[t.readReason || 'error'] = (reasons[t.readReason || 'error'] || 0) + 1;
  }
  await chrome.storage.session.set({
    todoResult: result,
    todoTabData: tabs.map(({ extract, ...t }) => ({ ...t, wasRead: !!extract })),
    todoContext: context,
    todoReadStats: { enabled: cfg.enabled, read, titleOnly: tabs.length - read, reasons },
    todoGeneratedAt: Date.now()
  });

  await chrome.tabs.create({ url: chrome.runtime.getURL('review/todos.html') });
  return { success: true, tabCount: tabs.length };
}

// Map of groupId -> group title for every tab group the tabs belong to.
async function getGroupNames(tabs) {
  const names = new Map();
  const none = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
  const ids = [...new Set(tabs.map(t => t.groupId).filter(id => typeof id === 'number' && id !== none))];
  await Promise.all(ids.map(async id => {
    try {
      const g = await chrome.tabGroups.get(id);
      if (g?.title) names.set(id, g.title);
    } catch { /* group closed meanwhile: no name */ }
  }));
  return names;
}

// Apply step 2 of the To-dos review: bookmark the tabs the page is about to
// close: one subfolder per topic ({ title, tabIds }) under "Tab Organizer —
// To-dos — <time>", and Stale tabs flat in a separate "Tab Organizer — Stale —
// <time>" folder. Every bookmark is read back to confirm it exists. Tab data
// comes from session storage, so the page can only bookmark tabs from this
// run. `replaceFolderIds` (a retry) removes the earlier, partial folders first
// so nothing is duplicated.
async function handleBookmarkTodos(folders, staleTabIds, replaceFolderIds, pageStamp) {
  const { todoTabData } = await chrome.storage.session.get('todoTabData');
  if (!todoTabData) {
    return { error: 'Session data expired. Please re-run Find to-dos from the toolbar.' };
  }
  for (const id of Array.isArray(replaceFolderIds) ? replaceFolderIds : []) {
    if (id) await chrome.bookmarks.removeTree(String(id)).catch(() => {});
  }
  const tabMap = new Map(todoTabData.map(t => [t.id, t]));

  // The page names the folders in its session summary, so it sends the stamp.
  const stamp = (typeof pageStamp === 'string' && pageStamp.trim()) ? pageStamp.trim().slice(0, 40)
    : new Date().toLocaleString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  const made = [];   // { tabId, bookmarkId }
  const failed = []; // tab IDs
  const list = Array.isArray(folders) ? folders.filter(f => Array.isArray(f?.tabIds) && f.tabIds.length) : [];
  const stale = (Array.isArray(staleTabIds) ? staleTabIds : []).map(id => tabMap.get(id)).filter(Boolean);

  let parent = null;
  if (list.length) {
    parent = await chrome.bookmarks.create({ title: `Tab Organizer — To-dos — ${stamp}` });
  }
  for (const f of list) {
    const tabs = (Array.isArray(f?.tabIds) ? f.tabIds : []).map(id => tabMap.get(id)).filter(Boolean);
    if (!tabs.length) continue;
    let folderId;
    try {
      folderId = (await chrome.bookmarks.create({
        parentId: parent.id, title: String(f.title || 'Other').slice(0, 120)
      })).id;
    } catch {
      failed.push(...tabs.map(t => t.id));
      continue;
    }
    const results = await Promise.allSettled(tabs.map(tab =>
      chrome.bookmarks.create({ parentId: folderId, title: tab.title, url: tab.url })));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') made.push({ tabId: tabs[i].id, bookmarkId: r.value.id });
      else failed.push(tabs[i].id);
    });
  }

  let staleParent = null;
  if (stale.length) {
    staleParent = await chrome.bookmarks.create({ title: `Tab Organizer — Stale — ${stamp}` });
    const results = await Promise.allSettled(stale.map(tab =>
      chrome.bookmarks.create({ parentId: staleParent.id, title: tab.title, url: tab.url })));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') made.push({ tabId: stale[i].id, bookmarkId: r.value.id });
      else failed.push(stale[i].id);
    });
  }

  // Verify: read every bookmark back.
  const confirmed = [];
  for (let i = 0; i < made.length; i += 200) {
    const slice = made.slice(i, i + 200);
    // One missing ID makes a batch lookup reject, so fall back to one by one.
    let found = await chrome.bookmarks.get(slice.map(m => m.bookmarkId)).catch(() => null);
    if (!found) {
      found = (await Promise.all(slice.map(m =>
        chrome.bookmarks.get(m.bookmarkId).then(r => r[0]).catch(() => null)))).filter(Boolean);
    }
    const byId = new Map(found.map(b => [b.id, b]));
    // Chrome may store a URL slightly differently than given, so existence
    // with a URL is the check.
    slice.forEach(m => {
      if (byId.get(m.bookmarkId)?.url) confirmed.push(m.tabId);
      else failed.push(m.tabId);
    });
  }

  return {
    success: true,
    folderIds: [parent?.id, staleParent?.id].filter(Boolean),
    confirmed, failed
  };
}
