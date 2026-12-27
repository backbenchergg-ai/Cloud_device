const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const state = {
  authRequired: false,
  authenticated: false,
  sessions: [],
  activity: [],
  view: 'overview',
  currentSession: null,
  elements: [],
  selectedElement: null,
  inspectorTab: 'elements',
  pollTimer: null,
  screenshotRequest: 0,
  lastPollError: '',
};

const viewNames = {
  overview: 'Overview',
  browsers: 'My browsers',
  automations: 'Automations',
  activity: 'Activity',
  browser: 'Browser workspace',
};

function icon(name) {
  return `<svg aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function displayUrl(value) {
  if (!value || value === 'about:blank') return 'Blank page';
  try {
    const url = new URL(value);
    return url.hostname || value;
  } catch {
    return value;
  }
}

function formatDate(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

function timeAgo(value) {
  if (!value) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return formatDate(value);
}

function toast(message, type = 'success') {
  const container = $('#toast-container');
  const element = document.createElement('div');
  element.className = `toast ${type === 'error' ? 'error' : ''}`;
  element.innerHTML = icon(type === 'error' ? 'close' : 'check');
  const text = document.createElement('span');
  text.textContent = message;
  element.append(text);
  container.append(element);
  window.setTimeout(() => element.remove(), 4500);
}

async function api(path, options = {}) {
  const config = { ...options, headers: { ...(options.headers || {}) } };
  if (config.body && !config.headers['Content-Type']) config.headers['Content-Type'] = 'application/json';
  const response = await fetch(path, config);
  if (response.status === 401 && !path.includes('/auth/login')) {
    state.authenticated = false;
    showAuth();
  }
  let data = {};
  try { data = await response.json(); } catch { /* A non-JSON error is handled below. */ }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function showAuth() {
  stopPolling();
  $('#app-shell').classList.add('hidden');
  $('#auth-screen').classList.remove('hidden');
  $('#new-browser-modal').classList.add('hidden');
}

function showApp() {
  $('#auth-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
}

function updateNav() {
  $('#nav-session-count').textContent = String(state.sessions.length);
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === state.view));
  $('#breadcrumb-current').textContent = viewNames[state.view] || 'Overview';
}

function sessionBadge(session) {
  if (session.status === 'ready') return '<span class="badge"><span class="status-dot"></span>Ready</span>';
  return '<span class="badge error">Needs attention</span>';
}

function sessionRow(session) {
  return `<div class="session-row">
    <div class="session-favicon">${session.url && session.url !== 'about:blank' ? escapeHtml(displayUrl(session.url).charAt(0).toUpperCase()) : icon('globe')}</div>
    <div class="session-row-main"><strong>${escapeHtml(session.name)}</strong><span>${escapeHtml(displayUrl(session.url))} · ${timeAgo(session.lastActivity)}</span></div>
    <span class="session-row-status"><span class="status-dot"></span>${session.status === 'ready' ? 'Live' : 'Error'}</span>
    <button class="icon-button" data-action="open-session" data-session-id="${escapeHtml(session.id)}" title="Open browser" aria-label="Open ${escapeHtml(session.name)}">${icon('chevron')}</button>
  </div>`;
}

function emptyState(title, description, action = true, full = false) {
  return `<div class="empty-state ${full ? 'full-empty' : ''}">
    <div class="empty-state-icon">${icon('globe')}</div>
    <h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p>
    ${action ? `<button class="button button-primary" data-action="new-browser">${icon('plus')} Launch a browser</button>` : ''}
  </div>`;
}

function renderOverview() {
  const active = state.sessions.filter((session) => session.status === 'ready').length;
  const automations = state.sessions.filter((session) => session.automation?.enabled).length;
  const recent = state.sessions.slice(0, 4);
  $('#view-root').innerHTML = `
    <section class="page-heading">
      <div><p class="eyebrow">YOUR CLOUD WORKSPACE</p><h1>Welcome back.</h1><p>Launch a browser, pick up where you left off, or automate a simple click.</p></div>
      <button class="button button-primary" data-action="new-browser">${icon('plus')} New browser</button>
    </section>
    <section class="hero">
      <div class="hero-copy">
        <span class="hero-pill"><span class="status-dot"></span> BROWSER AS A SERVICE</span>
        <h1>One workspace.<br><span>Every website.</span></h1>
        <p>Open any public website in an isolated cloud browser. Sign in, interact with pages, and put simple clicks on autopilot.</p>
        <div class="hero-actions"><button class="button button-primary" data-action="new-browser">Open a browser ${icon('arrow')}</button><button class="button button-secondary" data-view-target="automations">Explore automations</button></div>
      </div>
      <div class="hero-visual" aria-hidden="true">
        <div class="mock-browser"><div class="mock-browser-bar"><i></i><i></i><i></i><span class="mock-address"></span></div><div class="mock-page"><div class="mock-page-line"></div><div class="mock-page-line"></div><div class="mock-page-line"></div><div class="mock-button"></div></div></div>
        <div class="float-card float-card-one">${icon('shield')} Google ready</div>
        <div class="float-card float-card-two">${icon('bolt')} Auto clicker on</div>
      </div>
    </section>
    <section class="stats-grid">
      <div class="stat-card"><div class="stat-icon">${icon('globe')}</div><div><span class="stat-value">${active}</span><span class="stat-label">Active browsers</span></div></div>
      <div class="stat-card"><div class="stat-icon purple">${icon('bolt')}</div><div><span class="stat-value">${automations}</span><span class="stat-label">Running automations</span></div></div>
      <div class="stat-card"><div class="stat-icon green">${icon('activity')}</div><div><span class="stat-value">${state.sessions.length}</span><span class="stat-label">Sessions this runtime</span></div></div>
    </section>
    <section class="dashboard-grid">
      <div class="panel"><div class="panel-header"><div><h2>Recent browsers</h2><p>Your latest cloud sessions</p></div>${state.sessions.length ? '<button class="text-button" data-view-target="browsers">View all</button>' : ''}</div>
        ${recent.length ? `<div class="session-list">${recent.map(sessionRow).join('')}</div>` : emptyState('No browsers yet', 'Launch your first isolated browser to start exploring the web.', false)}
      </div>
      <div class="panel"><div class="panel-header"><div><h2>Quick actions</h2><p>Jump back into your workflow</p></div></div><div class="quick-actions">
        <button class="quick-action" data-action="quick-google"><span class="quick-action-icon">${icon('globe')}</span><span class="quick-action-copy"><span class="quick-action-title">Sign in to Google</span><small>Open a fresh Google session</small></span>${icon('chevron')}</button>
        <button class="quick-action" data-view-target="automations"><span class="quick-action-icon green">${icon('bolt')}</span><span class="quick-action-copy"><span class="quick-action-title">Auto clicker</span><small>Set an element and interval</small></span>${icon('chevron')}</button>
        <button class="quick-action" data-view-target="activity"><span class="quick-action-icon orange">${icon('activity')}</span><span class="quick-action-copy"><span class="quick-action-title">Workspace activity</span><small>See recent session events</small></span>${icon('chevron')}</button>
      </div></div>
    </section>`;
}

function renderBrowsers() {
  const cards = state.sessions.map((session) => `<article class="browser-card">
    <div class="browser-card-preview">${icon('globe')}</div>
    <div class="browser-card-body"><div class="browser-card-title"><h3>${escapeHtml(session.name)}</h3>${sessionBadge(session)}</div><p>${escapeHtml(displayUrl(session.url))} · ${timeAgo(session.lastActivity)}</p>
      <div class="browser-card-footer"><button class="button button-secondary button-small" data-action="open-session" data-session-id="${escapeHtml(session.id)}">Open browser ${icon('arrow')}</button><button class="icon-button" data-action="close-session" data-session-id="${escapeHtml(session.id)}" title="Close session" aria-label="Close ${escapeHtml(session.name)}">${icon('trash')}</button></div>
    </div></article>`).join('');
  $('#view-root').innerHTML = `<section class="page-heading"><div><p class="eyebrow">YOUR SESSIONS</p><h1>My browsers</h1><p>Each session runs in its own isolated browser context.</p></div><button class="button button-primary" data-action="new-browser">${icon('plus')} New browser</button></section>
    ${state.sessions.length ? `<section class="browser-grid">${cards}</section>` : `<section class="panel">${emptyState('Your workspace is ready', 'Launch a cloud browser to open a website, sign in, or start an automation.', true, true)}</section>`}`;
}

function renderAutomations() {
  const configured = state.sessions.filter((session) => session.automation);
  const cards = configured.map((session) => {
    const automation = session.automation;
    const running = automation.enabled;
    return `<article class="browser-card"><div class="browser-card-preview">${icon('bolt')}</div><div class="browser-card-body">
      <div class="browser-card-title"><h3>${escapeHtml(session.name)}</h3><span class="badge ${running ? '' : 'neutral'}">${running ? 'Running' : 'Stopped'}</span></div>
      <p>${running ? `Clicks every ${automation.intervalMs / 1000}s · ${automation.clicks} clicks` : escapeHtml(automation.lastError || 'Auto-clicker is stopped')}</p>
      <div class="browser-card-footer"><button class="button button-secondary button-small" data-action="open-session" data-session-id="${escapeHtml(session.id)}">Open controls ${icon('arrow')}</button>${running ? `<button class="button button-danger button-small" data-action="stop-session-automation" data-session-id="${escapeHtml(session.id)}">Stop</button>` : ''}</div>
    </div></article>`;
  }).join('');
  $('#view-root').innerHTML = `<section class="page-heading"><div><p class="eyebrow">SIMPLE AUTOMATION</p><h1>Automations</h1><p>Choose a page element and let CloudDevice click it on a timer.</p></div><button class="button button-primary" data-action="new-browser">${icon('plus')} New browser</button></section>
    ${configured.length ? `<section class="browser-grid">${cards}</section>` : `<section class="panel">${emptyState('Put a simple click on autopilot', 'Open a browser, choose an element, and set your preferred interval in the Auto clicker tab.', true, true)}</section>`}`;
}

function renderActivity() {
  const rows = state.activity.map((event) => `<div class="activity-row"><div class="activity-row-icon">${icon(event.type === 'automation' ? 'bolt' : event.type === 'click' ? 'click' : event.type === 'navigation' ? 'globe' : 'activity')}</div><div class="activity-row-copy"><p>${escapeHtml(event.message)}</p><time>${timeAgo(event.createdAt)} · ${formatDate(event.createdAt)}</time></div>${icon('chevron')}</div>`).join('');
  $('#view-root').innerHTML = `<section class="page-heading"><div><p class="eyebrow">WORKSPACE HISTORY</p><h1>Activity</h1><p>Session and automation events from this runtime. Text you type is never logged.</p></div><button class="button button-secondary" data-action="refresh-activity">${icon('reload')} Refresh</button></section>
    <section class="panel">${state.activity.length ? `<div class="activity-list">${rows}</div>` : emptyState('No activity yet', 'Session launches, navigations, clicks, and automations will appear here.', false)}</section>`;
}

function renderView() {
  updateNav();
  if (state.view === 'browser') {
    if (!state.currentSession) return navigateView('browsers');
    renderBrowser();
    return;
  }
  stopPolling();
  if (state.view === 'browsers') renderBrowsers();
  else if (state.view === 'automations') renderAutomations();
  else if (state.view === 'activity') renderActivity();
  else renderOverview();
}

function navigateView(view) {
  if (view === 'browser') return;
  stopPolling();
  state.view = view;
  state.currentSession = null;
  state.selectedElement = null;
  renderView();
  closeSidebar();
}

async function loadDashboard() {
  const [sessionData, activityData] = await Promise.all([api('/api/sessions'), api('/api/activity')]);
  state.sessions = sessionData.sessions;
  state.activity = activityData.activity;
  updateNav();
  if (state.view !== 'browser') renderView();
}

async function init() {
  try {
    const auth = await api('/api/auth/me');
    state.authRequired = auth.authRequired;
    state.authenticated = auth.authenticated;
    if (auth.authRequired && !auth.authenticated) {
      showAuth();
      return;
    }
    showApp();
    await loadDashboard();
  } catch (error) {
    $('#view-root').innerHTML = `<div class="panel full-empty"><div class="empty-state-icon">${icon('close')}</div><h2>Workspace unavailable</h2><p>${escapeHtml(error.message)}</p><button class="button button-primary" data-action="retry">${icon('reload')} Try again</button></div>`;
    showApp();
  }
}

function openNewBrowser(startUrl = '') {
  $('#new-browser-form').reset();
  $('#browser-name').value = `Cloud browser ${state.sessions.length + 1}`;
  $('#browser-url').value = startUrl;
  $('#new-browser-modal').classList.remove('hidden');
  window.setTimeout(() => $('#browser-name').focus(), 50);
}

function closeNewBrowser() {
  $('#new-browser-modal').classList.add('hidden');
}

async function openSession(id) {
  const session = state.sessions.find((item) => item.id === id);
  if (!session) {
    toast('Refresh the workspace and try again.', 'error');
    return;
  }
  stopPolling();
  state.currentSession = session;
  state.view = 'browser';
  state.selectedElement = null;
  state.elements = [];
  state.inspectorTab = 'elements';
  state.lastPollError = '';
  renderView();
  closeSidebar();
}

function renderBrowser() {
  const session = state.currentSession;
  $('#view-root').innerHTML = `
    <section class="page-heading workspace-heading"><div class="workspace-heading-left"><button class="icon-button" data-action="back-browsers" aria-label="Back to browsers">${icon('back')}</button><div><p class="eyebrow">LIVE CLOUD SESSION</p><h1 id="browser-title">${escapeHtml(session.name)}</h1><p id="browser-subtitle">${escapeHtml(displayUrl(session.url))}</p></div></div><div class="workspace-heading-actions"><button class="button button-danger" data-action="close-session" data-session-id="${escapeHtml(session.id)}">${icon('trash')} Close session</button></div></section>
    <div class="browser-layout">
      <section class="browser-panel">
        <div class="browser-toolbar">
          <button class="icon-button" data-action="browser-back" title="Back" aria-label="Back">${icon('back')}</button><button class="icon-button" data-action="browser-forward" title="Forward" aria-label="Forward">${icon('forward')}</button><button class="icon-button" data-action="browser-reload" title="Reload" aria-label="Reload">${icon('reload')}</button>
          <form class="address-form" id="address-form">${icon('search')}<input id="address-input" type="url" placeholder="Enter a public website URL" aria-label="Website URL" /><button type="submit" aria-label="Navigate">${icon('arrow')}</button></form>
          <button class="google-shortcut" data-action="quick-google"><span class="google-letter">G</span> Google</button>
        </div>
        <div class="browser-viewport"><img id="screenshot-image" alt="Live preview of the cloud browser" /><div class="viewport-loading" id="viewport-loading"><span class="spinner"></span><span>Loading browser preview…</span></div><div class="viewport-badge"><span class="status-dot"></span> LIVE PREVIEW</div></div>
        <div class="input-dock"><div class="input-dock-label"><span>Type into selected element</span><span class="selected-target" id="selected-target">Choose an element →</span></div><form class="input-dock-form" id="type-form"><input id="type-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Text for the selected field" aria-label="Text for selected element" /><button class="button button-secondary button-small" type="button" data-action="press-enter">Enter</button><button class="button button-primary button-small" type="submit" id="type-submit">${icon('keyboard')} Send text</button></form><p class="input-dock-note">${icon('shield')} Input is sent once and is not saved or logged. Choose an element from the panel first.</p></div>
      </section>
      <aside class="inspector"><div class="inspector-tabs"><button class="inspector-tab active" data-action="inspector-tab" data-tab="elements">Elements</button><button class="inspector-tab" data-action="inspector-tab" data-tab="auto">Auto clicker</button><button class="inspector-tab" data-action="inspector-tab" data-tab="details">Details</button></div><div class="inspector-content" id="inspector-content"></div></aside>
    </div>`;
  renderInspector();
  updateBrowserChrome();
  startPolling();
  loadElements().catch((error) => toast(error.message, 'error'));
}

function updateBrowserChrome() {
  const session = state.currentSession;
  if (!session || state.view !== 'browser') return;
  const title = $('#browser-title');
  const subtitle = $('#browser-subtitle');
  const address = $('#address-input');
  if (title) title.textContent = session.name;
  if (subtitle) subtitle.textContent = `${displayUrl(session.url)} · ${session.status === 'ready' ? 'Ready' : 'Needs attention'}`;
  if (address && document.activeElement !== address) address.value = session.url === 'about:blank' ? '' : session.url;
  updateAutomationStatus();
}

function updateScreenshot() {
  const session = state.currentSession;
  const image = $('#screenshot-image');
  if (!session || !image || session.status !== 'ready') return;
  const request = ++state.screenshotRequest;
  image.onload = () => {
    if (request !== state.screenshotRequest) return;
    $('#viewport-loading')?.classList.add('hidden');
  };
  image.onerror = () => {
    if (request !== state.screenshotRequest) return;
    const loading = $('#viewport-loading');
    if (loading) loading.innerHTML = '<span>Preview unavailable. Try reloading the page.</span>';
  };
  image.src = `/api/sessions/${encodeURIComponent(session.id)}/screenshot?t=${Date.now()}`;
}

async function refreshSession() {
  const session = state.currentSession;
  if (!session || state.view !== 'browser') return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}`);
    if (state.view !== 'browser' || state.currentSession?.id !== session.id) return;
    const previousUrl = state.currentSession.url;
    state.currentSession = data.session;
    state.lastPollError = '';
    updateBrowserChrome();
    updateScreenshot();
    if (previousUrl !== data.session.url) {
      state.selectedElement = null;
      loadElements().catch(() => {});
    }
  } catch (error) {
    if (state.lastPollError === error.message) return;
    state.lastPollError = error.message;
    const loading = $('#viewport-loading');
    if (loading && !loading.classList.contains('hidden')) loading.innerHTML = `<span>${escapeHtml(error.message)}</span>`;
  }
}

function startPolling() {
  stopPolling();
  refreshSession();
  state.pollTimer = window.setInterval(refreshSession, 2500);
}

function stopPolling() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.screenshotRequest += 1;
}

async function loadElements() {
  const session = state.currentSession;
  if (!session || state.view !== 'browser') return;
  const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/elements`);
  if (state.view !== 'browser' || state.currentSession?.id !== session.id) return;
  state.elements = data.elements;
  if (state.selectedElement && !state.elements.some((element) => element.id === state.selectedElement)) state.selectedElement = null;
  updateSelectedTarget();
  renderInspector();
}

function selectedElement() {
  return state.elements.find((element) => element.id === state.selectedElement);
}

function updateSelectedTarget() {
  const target = $('#selected-target');
  const element = selectedElement();
  if (target) target.textContent = element ? element.label : 'Choose an element →';
  const input = $('#type-input');
  if (input) {
    input.placeholder = element ? `Text for ${element.label}` : 'Choose an element first';
    input.type = element?.tag === 'input' && element.type === 'password' ? 'password' : 'text';
  }
}

function elementItem(element) {
  const selected = element.id === state.selectedElement;
  const typeLabel = element.tag === 'input' ? (element.type || 'text') : element.tag;
  return `<div class="element-item ${selected ? 'selected' : ''}" data-action="select-element" data-element-id="${escapeHtml(element.id)}"><span class="element-type">${escapeHtml(typeLabel.slice(0, 4))}</span><div class="element-copy"><strong>${escapeHtml(element.label)}</strong><span>${escapeHtml(element.tag)}${element.type ? ` · ${escapeHtml(element.type)}` : ''}</span></div><div class="element-actions"><button data-action="click-element" data-element-id="${escapeHtml(element.id)}" title="Click element" aria-label="Click ${escapeHtml(element.label)}">${icon('click')}</button><button data-action="type-element" data-element-id="${escapeHtml(element.id)}" title="Type into element" aria-label="Type into ${escapeHtml(element.label)}">${icon('keyboard')}</button></div></div>`;
}

function automationStatusMarkup() {
  const automation = state.currentSession?.automation;
  if (!automation) return { className: '', message: 'No auto-clicker configured for this session.' };
  if (!automation.enabled) return { className: automation.lastError ? 'error' : '', message: automation.lastError || `Stopped · ${automation.clicks} clicks completed` };
  return { className: 'running', message: `Running · every ${automation.intervalMs / 1000}s · ${automation.clicks} clicks` };
}

function updateAutomationStatus() {
  const element = $('#automation-status');
  if (!element) return;
  const status = automationStatusMarkup();
  element.className = `automation-status ${status.className}`;
  element.innerHTML = `<span class="status-dot"></span><span>${escapeHtml(status.message)}</span>`;
}

function renderInspector() {
  const content = $('#inspector-content');
  if (!content || !state.currentSession) return;
  $$('.inspector-tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === state.inspectorTab));
  if (state.inspectorTab === 'auto') {
    const automation = state.currentSession.automation;
    const status = automationStatusMarkup();
    const options = state.elements.map((element) => `<option value="${escapeHtml(element.id)}" ${element.id === state.selectedElement ? 'selected' : ''}>${escapeHtml(element.label)} (${escapeHtml(element.tag)})</option>`).join('');
    content.innerHTML = `<div class="inspector-title-row"><h3>Auto clicker</h3><span>${icon('bolt')}</span></div><div class="automation-status ${status.className}" id="automation-status"><span class="status-dot"></span><span>${escapeHtml(status.message)}</span></div>
      <div class="form-field"><label for="auto-element">Page element</label><select id="auto-element"><option value="">Choose an element…</option>${options}</select><small>Choose an element above, or paste a CSS selector below.</small></div>
      <div class="form-field"><label for="auto-selector">CSS selector <span>optional</span></label><input id="auto-selector" placeholder="button[type='submit']" /></div>
      <div class="form-field"><label for="auto-interval">Click interval</label><input id="auto-interval" type="number" min="1" max="60" step="1" value="${automation?.intervalMs ? automation.intervalMs / 1000 : 3}" /><small>Between 1 and 60 seconds. The timer stops when you navigate or close the session.</small></div>
      <div class="automation-actions"><button class="button button-primary button-small" data-action="auto-start">${icon('bolt')} Start</button><button class="button button-secondary button-small" data-action="auto-stop">Stop</button></div>
      <p class="inspector-hint">${icon('shield')} Automation only clicks the element you choose. Stop it before leaving this page.</p>`;
    return;
  }
  if (state.inspectorTab === 'details') {
    const session = state.currentSession;
    content.innerHTML = `<div class="inspector-title-row"><h3>Session details</h3><span>${icon('shield')}</span></div><dl class="detail-list"><div class="detail-row"><dt>Status</dt><dd>${escapeHtml(session.status)}</dd></div><div class="detail-row"><dt>Current URL</dt><dd class="break">${escapeHtml(session.url)}</dd></div><div class="detail-row"><dt>Page title</dt><dd>${escapeHtml(session.title)}</dd></div><div class="detail-row"><dt>Started</dt><dd>${escapeHtml(formatDate(session.createdAt))}</dd></div><div class="detail-row"><dt>Session ID</dt><dd class="break">${escapeHtml(session.id)}</dd></div></dl><p class="inspector-hint">${icon('shield')} This context is isolated. Closing the session discards its browser state.</p>`;
    return;
  }
  content.innerHTML = `<div class="inspector-title-row"><h3>Page elements</h3><button class="icon-button" data-action="refresh-elements" title="Refresh elements" aria-label="Refresh elements">${icon('reload')}</button></div>${state.elements.length ? `<div class="element-list">${state.elements.map(elementItem).join('')}</div>` : `<div class="empty-state"><div class="empty-state-icon">${icon('click')}</div><h3>No elements found</h3><p>Refresh after the page finishes loading.</p></div>`}<p class="inspector-hint">${icon('click')} Select an element to type into it, or use the click icon to interact with the page.</p>`;
  updateSelectedTarget();
}

function selectElement(id) {
  state.selectedElement = id;
  if (state.inspectorTab === 'auto') {
    const select = $('#auto-element');
    if (select) select.value = id;
  }
  $$('.element-item').forEach((item) => item.classList.toggle('selected', item.dataset.elementId === id));
  updateSelectedTarget();
}

async function clickElement(id) {
  state.selectedElement = id;
  const session = state.currentSession;
  if (!session) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/click`, { method: 'POST', body: JSON.stringify({ elementId: id }) });
    state.currentSession = data.session;
    updateBrowserChrome();
    toast('Element clicked.');
    window.setTimeout(() => { loadElements().catch(() => {}); refreshSession(); }, 450);
  } catch (error) { toast(error.message, 'error'); }
}

async function historyAction(action) {
  const session = state.currentSession;
  if (!session) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/history`, { method: 'POST', body: JSON.stringify({ action }) });
    state.currentSession = data.session;
    state.selectedElement = null;
    updateBrowserChrome();
    await Promise.all([refreshSession(), loadElements()]);
  } catch (error) { toast(error.message, 'error'); }
}

async function navigateTo(url) {
  const session = state.currentSession;
  if (!session) return;
  if (!url.trim()) return toast('Enter a website URL first.', 'error');
  const button = $('#address-form button');
  if (button) button.disabled = true;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/navigate`, { method: 'POST', body: JSON.stringify({ url }) });
    state.currentSession = data.session;
    state.selectedElement = null;
    updateBrowserChrome();
    await Promise.all([refreshSession(), loadElements()]);
    toast('Website opened in the cloud browser.');
  } catch (error) { toast(error.message, 'error'); }
  finally { if (button) button.disabled = false; }
}

async function quickGoogle() {
  if (!state.currentSession) {
    openNewBrowser('https://accounts.google.com/');
    return;
  }
  await navigateTo('https://accounts.google.com/');
}

async function pressKey(key) {
  const session = state.currentSession;
  if (!session) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/press`, { method: 'POST', body: JSON.stringify({ key }) });
    state.currentSession = data.session;
    updateBrowserChrome();
    window.setTimeout(() => loadElements().catch(() => {}), 350);
  } catch (error) { toast(error.message, 'error'); }
}

async function startAutomation() {
  const session = state.currentSession;
  if (!session) return;
  const elementId = $('#auto-element')?.value || state.selectedElement;
  const selector = $('#auto-selector')?.value.trim();
  const intervalMs = Number($('#auto-interval')?.value || 3) * 1000;
  if (!elementId && !selector) return toast('Choose an element or enter a CSS selector.', 'error');
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/automation`, { method: 'POST', body: JSON.stringify({ elementId: selector ? undefined : (elementId || undefined), selector: selector || undefined, intervalMs, enabled: true }) });
    state.currentSession = data.session;
    renderInspector();
    toast(`Auto clicker started · every ${intervalMs / 1000} seconds.`);
  } catch (error) { toast(error.message, 'error'); }
}

async function stopAutomation(sessionId = state.currentSession?.id) {
  if (!sessionId) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/automation`, { method: 'DELETE' });
    if (state.currentSession?.id === sessionId) {
      state.currentSession = data.session;
      renderInspector();
    }
    toast('Auto clicker stopped.');
    if (state.view === 'automations') await loadDashboard();
  } catch (error) { toast(error.message, 'error'); }
}

async function closeSession(id) {
  const session = state.sessions.find((item) => item.id === id) || (state.currentSession?.id === id ? state.currentSession : null);
  if (!session) return;
  if (!window.confirm(`Close “${session.name}”? Its browser state will be discarded.`)) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.sessions = state.sessions.filter((item) => item.id !== id);
    if (state.currentSession?.id === id) {
      stopPolling();
      state.currentSession = null;
      state.view = 'browsers';
    }
    toast('Browser session closed.');
    await loadDashboard();
  } catch (error) { toast(error.message, 'error'); }
}

function openSidebar() {
  $('#sidebar').classList.add('open');
  $('#sidebar-scrim').classList.add('visible');
}
function closeSidebar() {
  $('#sidebar').classList.remove('open');
  $('#sidebar-scrim').classList.remove('visible');
}

// Navigation and actions are delegated so dynamically rendered panels stay in sync.
document.addEventListener('click', async (event) => {
  const viewTarget = event.target.closest('[data-view-target]');
  if (viewTarget) {
    navigateView(viewTarget.dataset.viewTarget);
    return;
  }
  const navItem = event.target.closest('.nav-item[data-view]');
  if (navItem) {
    navigateView(navItem.dataset.view);
    return;
  }
  const actionElement = event.target.closest('[data-action]');
  if (!actionElement) return;
  const action = actionElement.dataset.action;
  const id = actionElement.dataset.elementId || actionElement.dataset.sessionId;
  try {
    if (action === 'new-browser') openNewBrowser();
    else if (action === 'open-session') await openSession(id);
    else if (action === 'close-session') await closeSession(id);
    else if (action === 'back-browsers') navigateView('browsers');
    else if (action === 'quick-google') await quickGoogle();
    else if (action === 'browser-back') await historyAction('back');
    else if (action === 'browser-forward') await historyAction('forward');
    else if (action === 'browser-reload') await historyAction('reload');
    else if (action === 'refresh-elements') await loadElements();
    else if (action === 'select-element') selectElement(id);
    else if (action === 'click-element') await clickElement(id);
    else if (action === 'type-element') { selectElement(id); $('#type-input')?.focus(); }
    else if (action === 'press-enter') await pressKey('Enter');
    else if (action === 'inspector-tab') { state.inspectorTab = actionElement.dataset.tab; renderInspector(); }
    else if (action === 'auto-start') await startAutomation();
    else if (action === 'auto-stop') await stopAutomation();
    else if (action === 'stop-session-automation') await stopAutomation(id);
    else if (action === 'refresh-activity') await loadDashboard();
    else if (action === 'retry') await init();
  } catch (error) { toast(error.message, 'error'); }
});

$('#new-browser-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#launch-browser-button');
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> Launching…';
  try {
    const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name: $('#browser-name').value, url: $('#browser-url').value }) });
    state.sessions.unshift(data.session);
    state.currentSession = data.session;
    state.view = 'browser';
    state.selectedElement = null;
    closeNewBrowser();
    renderView();
    toast('Your cloud browser is ready.');
  } catch (error) { toast(error.message, 'error'); }
  finally {
    button.disabled = false;
    button.innerHTML = `Launch browser ${icon('arrow')}`;
  }
});

$$('[data-start-url]').forEach((button) => button.addEventListener('click', () => {
  $('#browser-url').value = button.dataset.startUrl;
}));
$('#close-modal').addEventListener('click', closeNewBrowser);
$('#new-browser-modal').addEventListener('click', (event) => { if (event.target === event.currentTarget) closeNewBrowser(); });
document.addEventListener('submit', async (event) => {
  if (event.target.id === 'address-form') {
    event.preventDefault();
    navigateTo($('#address-input').value);
    return;
  }
  if (event.target.id !== 'type-form') return;
  event.preventDefault();
  const session = state.currentSession;
  const input = $('#type-input');
  if (!session) return;
  if (!state.selectedElement) return toast('Choose an element from the Elements panel first.', 'error');
  const text = input.value;
  input.value = '';
  const button = $('#type-submit');
  button.disabled = true;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(session.id)}/type`, { method: 'POST', body: JSON.stringify({ elementId: state.selectedElement, text }) });
    state.currentSession = data.session;
    toast('Text sent to the selected element.');
    await loadElements();
  } catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; }
});
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#login-form button[type="submit"]');
  const password = $('#access-password').value;
  $('#access-password').value = '';
  button.disabled = true;
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) });
    state.authenticated = true;
    showApp();
    await loadDashboard();
  } catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; }
});
$('#logout-button').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* Local mode has no session to clear. */ }
  state.sessions = [];
  state.activity = [];
  state.currentSession = null;
  state.view = 'overview';
  if (state.authRequired) showAuth();
  else {
    showApp();
    loadDashboard().catch((error) => toast(error.message, 'error'));
  }
});
$('#mobile-menu').addEventListener('click', openSidebar);
$('#sidebar-close').addEventListener('click', closeSidebar);
$('#sidebar-scrim').addEventListener('click', closeSidebar);
$('#activity-button').addEventListener('click', () => navigateView('activity'));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { closeNewBrowser(); closeSidebar(); }
});

init();
