// Reading page content for Tabs → To-dos mode (spec 9.7).
//
// extractPageContent() runs inside each page via chrome.scripting. Everything
// else here is plain logic with no Chrome APIs: settings defaults, the skip
// list, which tabs can be read, and how an extract is written into the prompt.

export const DEFAULT_CONTENT_CHARS = 1500; // per-tab budget; editable in Settings
export const MIN_CONTENT_CHARS = 200;
export const MAX_CONTENT_CHARS = 6000;

// Sites whose content is never read (classified by title only). Logged-in
// pages can show other people's data. A plain entry matches that host and its
// subdomains; an entry ending in * matches any host containing the word.
export const DEFAULT_SKIP_SITES = [
  'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'mail.yahoo.com', 'proton.me',
  'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'capitalone.com', 'usbank.com', 'americanexpress.com',
  'schwab.com', 'fidelity.com', 'vanguard.com', 'etrade.com', 'robinhood.com', 'paypal.com',
  '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com',
  'mychart*', 'kp.org', 'kaiserpermanente.org', 'followmyhealth.com'
];

export const READ_REASONS = {
  off: 'page reading is off',
  skipped: 'site on your skip list',
  sleeping: 'sleeping tab',
  pdf: 'PDF',
  restricted: 'page Chrome does not let extensions read',
  error: 'could not be read',
  empty: 'no readable text'
};

// Normalizes stored settings. `hasPermission` = site access was granted.
export function contentSettings(stored = {}, hasPermission = false) {
  const chars = Number(stored.contentChars);
  return {
    // On by default once permission is granted; off only if switched off.
    enabled: hasPermission && stored.readContent !== false,
    chars: Number.isFinite(chars)
      ? Math.min(Math.max(Math.round(chars), MIN_CONTENT_CHARS), MAX_CONTENT_CHARS)
      : DEFAULT_CONTENT_CHARS,
    wakeSleeping: stored.wakeSleeping === true,
    skipSites: Array.isArray(stored.skipSites) ? stored.skipSites : DEFAULT_SKIP_SITES
  };
}

export function parseSkipList(text) {
  return [...new Set(String(text || '').split(/[\s,]+/)
    .map(s => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
    .filter(Boolean))];
}

export function isSkippedSite(url, skipSites) {
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  return (skipSites || []).some(entry => {
    const e = String(entry).toLowerCase();
    if (e.endsWith('*')) return e.length > 1 && host.includes(e.slice(0, -1));
    return host === e || host.endsWith(`.${e}`);
  });
}

// Why a tab can't be read, or null if it can. `tab` needs url and discarded.
export function unreadableReason(tab, settings) {
  if (!settings.enabled) return 'off';
  if (isSkippedSite(tab.url, settings.skipSites)) return 'skipped';
  let u;
  try { u = new URL(tab.url); } catch { return 'restricted'; }
  if (!/^https?:$/.test(u.protocol)) return 'restricted';
  if (u.hostname === 'chromewebstore.google.com' || (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore'))) {
    return 'restricted';
  }
  if (/\.pdf$/i.test(u.pathname)) return 'pdf';
  if (tab.discarded && !settings.wakeSleeping) return 'sleeping';
  return null;
}

// Rough size of a run before it starts, for the confirmation in the popup.
export function estimateRun(tabs, settings) {
  const counts = { total: tabs.length, readable: 0 };
  for (const t of tabs) {
    const r = unreadableReason(t, settings);
    if (r) counts[r] = (counts[r] || 0) + 1;
    else counts.readable++;
  }
  // ~60 tokens per tab line; ~4 characters per token for page text.
  const tokens = Math.round(tabs.length * 60 + counts.readable * settings.chars / 4);
  return { ...counts, tokens, toWake: settings.wakeSleeping ? tabs.filter(t => t.discarded && !unreadableReason(t, settings)).length : 0 };
}

// Turns what the page returned into the text sent to the model, within the
// per-tab budget. Returns '' when there's nothing worth sending.
export function formatExtract(raw, maxChars = DEFAULT_CONTENT_CHARS) {
  if (!raw || typeof raw !== 'object') return '';
  const clean = v => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim();
  const parts = [];
  const description = clean(raw.description) || clean(raw.ogDescription);
  const ogTitle = clean(raw.ogTitle);
  if (ogTitle) parts.push(`Title: ${ogTitle}`);
  if (description) parts.push(`Description: ${description}`);
  const text = clean(raw.text);
  if (text) parts.push(text);
  // The model sees the extract between <page_content> tags; don't let page
  // text close the tag early.
  const out = parts.join('\n').replace(/<\/?page_content>/gi, ' ');
  return out.length > maxChars ? out.slice(0, maxChars - 1) + '…' : out;
}

// ── Injected into the page ─────────────────────────────────────────
// Must be self-contained: chrome.scripting serializes this function alone.
// Returns meta descriptions and the main visible text. Never reads form
// field values, editable areas, or anything hidden.
export function extractPageContent(maxChars) {
  const limit = Math.max(200, Number(maxChars) || 1500);
  const meta = sel => {
    const el = document.querySelector(sel);
    return el ? (el.getAttribute('content') || '').slice(0, 500) : '';
  };
  const out = {
    description: meta('meta[name="description"]'),
    ogTitle: meta('meta[property="og:title"]'),
    ogDescription: meta('meta[property="og:description"]'),
    text: ''
  };

  const SKIP = 'nav,header,footer,aside,script,style,noscript,template,svg,canvas,iframe,' +
    'input,textarea,select,option,button,datalist,[contenteditable=""],[contenteditable="true"],' +
    '[hidden],[aria-hidden="true"],[role="navigation"],[role="banner"],[role="contentinfo"],[role="dialog"]';
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  if (!root) return out;

  const visible = new Map();
  const isVisible = el => {
    if (visible.has(el)) return visible.get(el);
    let ok = true;
    try {
      if (typeof el.checkVisibility === 'function') {
        ok = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      } else {
        const cs = getComputedStyle(el);
        ok = cs.display !== 'none' && cs.visibility !== 'hidden';
      }
    } catch { ok = true; }
    visible.set(el, ok);
    return ok;
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const chunks = [];
  let size = 0;
  let node;
  while (size < limit * 1.5 && (node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || parent.closest(SKIP) || !isVisible(parent)) continue;
    const t = node.nodeValue.replace(/\s+/g, ' ').trim();
    if (!t) continue;
    chunks.push(t);
    size += t.length + 1;
  }
  out.text = chunks.join(' ').slice(0, limit * 1.5);
  return out;
}
