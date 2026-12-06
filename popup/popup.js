const views = {
  main: document.getElementById('main-view'),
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

chrome.storage.local.get(['popupMode', 'todoPriorities']).then(({ popupMode, todoPriorities }) => {
  if (popupMode === 'todos') setMode('todos');
  if (todoPriorities) document.getElementById('priorities').value = todoPriorities;
});

document.getElementById('todos-btn').addEventListener('click', async () => {
  const currentList = document.getElementById('current-list').value.trim();
  const priorities = document.getElementById('priorities').value.trim();
  // Priorities change rarely, so they're remembered for the next run.
  await chrome.storage.local.set({ todoPriorities: priorities });
  reviewPage = 'review/todos.html';

  showView('loading');
  document.getElementById('loading-text').textContent =
    'Finding to-dos in your tabs... this can take a minute or two for a few hundred tabs.';

  // Not remembered between runs, so a full run is never limited by accident.
  const windowId = document.getElementById('this-window').checked
    ? (await chrome.windows.getCurrent()).id : undefined;

  const response = await chrome.runtime.sendMessage({ action: 'extractTodos', currentList, priorities, windowId });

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
