const views = {
  main: document.getElementById('main-view'),
  confirm: document.getElementById('confirm-view'),
  loading: document.getElementById('loading-view'),
  done: document.getElementById('done-view'),
  error: document.getElementById('error-view')
};

function showView(name) {
  Object.entries(views).forEach(([key, el]) => el.classList.toggle('hidden', key !== name));
}

async function checkApiKey() {
  const { anthropicApiKey } = await chrome.storage.local.get('anthropicApiKey');
  if (!anthropicApiKey) {
    document.getElementById('no-key-banner').classList.remove('hidden');
  }
}

document.getElementById('open-settings').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

document.getElementById('settings-link').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

// ── Mode switch ────────────────────────────────────────────────────

let reviewPage = 'review/review.html';

function setMode(mode) {
  document.querySelectorAll('.mode-btn').forEach(btn => {
    const on = btn.dataset.mode === mode;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  document.getElementById('mode-eod').classList.toggle('hidden', mode !== 'eod');
  document.getElementById('mode-todos').classList.toggle('hidden', mode !== 'todos');
  chrome.storage.local.set({ popupMode: mode });
}

document.querySelectorAll('.mode-btn').forEach(btn => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

chrome.storage.local.get(['popupMode', 'todoPriorities', 'todoWork']).then(({ popupMode, todoPriorities, todoWork }) => {
  if (popupMode === 'todos') setMode('todos');
  if (todoPriorities) document.getElementById('priorities').value = todoPriorities;
  if (todoWork) document.getElementById('work').value = todoWork;
});

// The run waiting on the confirmation screen.
let pendingRun = null;

const REASON_LABEL = {
  skipped: 'on your skip list', sleeping: 'sleeping', pdf: 'PDFs', restricted: 'pages Chrome won\u2019t let extensions read'
};

// Step 1: show what the run will read and roughly how much it sends.
document.getElementById('todos-btn').addEventListener('click', async () => {
  const val = id => document.getElementById(id).value.trim();
  const run = { focus: val('focus'), work: val('work'), priorities: val('priorities'), currentList: val('current-list') };
  // Work and priorities change rarely, so they're remembered for the next run.
  await chrome.storage.local.set({ todoPriorities: run.priorities, todoWork: run.work });
  // Not remembered between runs, so a full run is never limited by accident.
  run.windowId = document.getElementById('this-window').checked
    ? (await chrome.windows.getCurrent()).id : undefined;

  const est = await chrome.runtime.sendMessage({ action: 'estimateTodos', windowId: run.windowId });
  if (!est || est.error) {
    document.getElementById('error-text').textContent =
      est?.error ?? 'Extension error — try reloading the extension and retrying.';
    return showView('error');
  }
  if (!est.total) {
    document.getElementById('error-text').textContent = 'No organizable tabs found. Open some tabs first!';
    return showView('error');
  }

  const lines = [`${est.total} tab${est.total === 1 ? '' : 's'}${run.windowId !== undefined ? ' in this window' : ' in all windows'}`];
  if (est.enabled) {
    lines.push(`Page content: on, about ${est.chars} characters from each of ${est.readable} tabs`);
    for (const [key, label] of Object.entries(REASON_LABEL)) {
      if (est[key]) lines.push(`${est[key]} ${label}: title only`);
    }
    if (est.toWake) lines.push(`${est.toWake} sleeping tabs will be reloaded to read them. This can take a few minutes.`);
  } else {
    lines.push('Page content: off, so tabs are sorted by title and address only. Turn it on in Settings.');
  }
  const k = Math.max(1, Math.round(est.tokens / 1000));
  lines.push(`About ${k}k input tokens sent to Anthropic (an estimate)`);
  const box = document.getElementById('confirm-lines');
  box.textContent = '';
  lines.forEach(text => {
    const p = document.createElement('p');
    p.textContent = text;
    box.appendChild(p);
  });
  pendingRun = run;
  showView('confirm');
});

document.getElementById('confirm-cancel').addEventListener('click', () => {
  pendingRun = null;
  showView('main');
});

// Step 2: run it.
document.getElementById('confirm-start').addEventListener('click', async () => {
  if (!pendingRun) return showView('main');
  const run = pendingRun;
  pendingRun = null;
  reviewPage = 'review/todos.html';

  showView('loading');
  document.getElementById('loading-text').textContent =
    'Reading your tabs and finding to-dos... this can take a few minutes for a few hundred tabs.';

  const response = await chrome.runtime.sendMessage({ action: 'extractTodos', ...run });

  if (!response || response.error) {
    document.getElementById('error-text').textContent =
      response?.error ?? 'Extension error — try reloading the extension and retrying.';
    showView('error');
  } else {
    showView('done');
  }
});

document.getElementById('analyze-btn').addEventListener('click', async () => {
  const goal = document.getElementById('goal-input').value.trim();
  if (!goal) {
    document.getElementById('goal-input').focus();
    return;
  }

  reviewPage = 'review/review.html';
  showView('loading');
  document.getElementById('loading-text').textContent = 'Gathering tabs...';

  const response = await chrome.runtime.sendMessage({ action: 'analyzeTabs', goal });

  if (!response || response.error) {
    document.getElementById('error-text').textContent =
      response?.error ?? 'Extension error — try reloading the extension and retrying.';
    showView('error');
  } else {
    showView('done');
  }
});

document.getElementById('retry-btn').addEventListener('click', () => {
  showView('main');
});

document.getElementById('reopen-btn').addEventListener('click', async () => {
  const url = chrome.runtime.getURL(reviewPage);
  const tabs = await chrome.tabs.query({ url });
  if (tabs.length > 0) {
    chrome.tabs.update(tabs[0].id, { active: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

checkApiKey();
