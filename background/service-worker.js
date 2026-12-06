import { analyzeTabs } from '../lib/claude-client.js';
import { extractTodos } from '../lib/todo-client.js';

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
    handleExtractTodos(message.currentList, message.priorities, message.windowId).then(sendResponse).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.action === 'bookmarkTodos') {
    handleBookmarkTodos(message.folders, message.staleTabIds, message.replaceFolderIds).then(sendResponse).catch(err => {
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

// `windowId` limits the run to one window ("This window only" in the popup).
async function handleExtractTodos(currentList, priorities, windowId) {
  const { anthropicApiKey } = await chrome.storage.local.get('anthropicApiKey');
  if (!anthropicApiKey) {
    return { error: 'No API key set. Please open Settings and enter your Anthropic API key.' };
  }

  const allTabs = await chrome.tabs.query(Number.isInteger(windowId) ? { windowId } : {});
  const kept = allTabs.filter(t => !isSkippable(t));
  if (kept.length === 0) {
    return { error: 'No organizable tabs found. Open some tabs first!' };
  }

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

  const list = typeof currentList === 'string' ? currentList : '';
  const prio = typeof priorities === 'string' ? priorities : '';
  const result = await extractTodos(anthropicApiKey, tabs, list, prio);

  await chrome.storage.session.set({
    todoResult: result,
    todoTabData: tabs,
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
async function handleBookmarkTodos(folders, staleTabIds, replaceFolderIds) {
  const { todoTabData } = await chrome.storage.session.get('todoTabData');
  if (!todoTabData) {
    return { error: 'Session data expired. Please re-run Find to-dos from the toolbar.' };
  }
  for (const id of Array.isArray(replaceFolderIds) ? replaceFolderIds : []) {
    if (id) await chrome.bookmarks.removeTree(String(id)).catch(() => {});
  }
  const tabMap = new Map(todoTabData.map(t => [t.id, t]));

  const stamp = new Date().toLocaleString('en-US', {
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
