import {
  contentSettings, parseSkipList, DEFAULT_SKIP_SITES, MIN_CONTENT_CHARS, MAX_CONTENT_CHARS
} from '../lib/page-content.js';

const ORIGINS = { origins: ['<all_urls>'] };
const KEYS = ['readContent', 'contentChars', 'wakeSleeping', 'skipSites'];
const el = id => document.getElementById(id);

function status(msg, type) {
  const s = el('content-status');
  s.textContent = msg;
  s.className = `status ${type}`;
  s.classList.remove('hidden');
  setTimeout(() => s.classList.add('hidden'), 4000);
}

async function load() {
  const stored = await chrome.storage.local.get(KEYS);
  const has = await chrome.permissions.contains(ORIGINS);
  const cfg = contentSettings(stored, has);
  el('read-content').checked = cfg.enabled;
  el('content-chars').value = cfg.chars;
  el('wake-sleeping').checked = cfg.wakeSleeping;
  el('skip-sites').value = cfg.skipSites.join('\n');
  el('content-perm').textContent = has
    ? 'Site access is granted.'
    : 'Site access is not granted yet, so pages are classified by title only.';
}

// Turning it on asks Chrome for site access. This must run straight from the
// click, before any other await.
el('read-content').addEventListener('change', async e => {
  if (e.target.checked) {
    const granted = await chrome.permissions.request(ORIGINS).catch(() => false);
    if (!granted) {
      e.target.checked = false;
      status('Site access was not granted, so page reading stays off.', 'error');
      return load();
    }
    await chrome.storage.local.set({ readContent: true });
    status('Page reading is on.', 'success');
  } else {
    await chrome.storage.local.set({ readContent: false });
    status('Page reading is off. Pages are classified by title only.', 'success');
  }
  load();
});

el('save-content-btn').addEventListener('click', async () => {
  const chars = Math.min(Math.max(Math.round(Number(el('content-chars').value) || 0), MIN_CONTENT_CHARS), MAX_CONTENT_CHARS);
  await chrome.storage.local.set({
    contentChars: chars,
    wakeSleeping: el('wake-sleeping').checked,
    skipSites: parseSkipList(el('skip-sites').value)
  });
  status('Page content settings saved.', 'success');
  load();
});

el('reset-skip-btn').addEventListener('click', async () => {
  await chrome.storage.local.set({ skipSites: DEFAULT_SKIP_SITES });
  status('Skip list reset to the starter sites.', 'success');
  load();
});

load();
