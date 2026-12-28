/* Cloud Device client */
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $('screen');
  const ctx = canvas.getContext('2d');
  const urlBar = $('urlBar');
  const connDot = $('connDot');
  const connText = $('connText');
  const stageMsg = $('stageMsg');
  const acStatus = $('acStatus');

  const qs = new URLSearchParams(location.search);
  let sessionId = qs.get('session') || 'main';
  $('sessionInput').value = sessionId;

  let ws = null;
  let pickMode = false;
  let mouseDown = false;
  let mouseX = 0.5;
  let mouseY = 0.5;
  let lastMoveSent = 0;
  let latestFrame = null;
  let drawing = false;
  let reconnectTimer = null;

  function setConn(on, text) {
    connDot.className = 'dot ' + (on ? 'on' : 'off');
    connText.textContent = text || (on ? 'Connected' : 'Disconnected');
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  async function connect() {
    clearTimeout(reconnectTimer);
    try {
      setConn(false, 'Connecting…');
      const r = await fetch('/api/token');
      if (r.status === 401) { setConn(false, 'Login required — reload the page'); return; }
      const j = await r.json();
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/ws?session=' + encodeURIComponent(sessionId) + '&token=' + encodeURIComponent(j.token));
    } catch (e) {
      setConn(false, 'Cannot reach server — retrying…');
      reconnectTimer = setTimeout(connect, 3000);
      return;
    }
    ws.onopen = () => {
      send({ t: 'attach' });
      setConn(true);
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (err) { return; }
      handleMessage(m);
    };
    ws.onclose = () => {
      setConn(false, 'Disconnected — reconnecting…');
      reconnectTimer = setTimeout(connect, 2500);
    };
    ws.onerror = () => {};
  }

  function handleMessage(m) {
    switch (m.t) {
      case 'frame': queueFrame(m); break;
      case 'info':
        if (m.url) urlBar.value = m.url;
        stageMsg.hidden = true;
        break;
      case 'ac': updateAcStatus(m); break;
      case 'error':
        if (String(m.message || '').includes('no session')) send({ t: 'attach' });
        flash(m.message);
        break;
    }
  }

  function flash(text) {
    stageMsg.textContent = text;
    stageMsg.hidden = false;
    setTimeout(() => { stageMsg.hidden = true; }, 5000);
  }

  function queueFrame(m) {
    latestFrame = m;
    if (drawing) return;
    drawing = true;
    const pump = () => {
      const f = latestFrame;
      latestFrame = null;
      if (!f) { drawing = false; return; }
      const img = new Image();
      img.onload = () => {
        if (canvas.width !== f.w || canvas.height !== f.h) { canvas.width = f.w; canvas.height = f.h; }
        ctx.drawImage(img, 0, 0);
        requestAnimationFrame(pump);
      };
      img.onerror = () => requestAnimationFrame(pump);
      img.src = 'data:image/jpeg;base64,' + f.data;
    };
    requestAnimationFrame(pump);
  }

  function canvasPos(e) {
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) / r.width,
      y: (e.clientY - r.top) / r.height
    };
  }

  function btnName(b) { return b === 2 ? 'right' : b === 1 ? 'middle' : 'left'; }

  canvas.addEventListener('mousemove', (e) => {
    const p = canvasPos(e);
    mouseX = p.x; mouseY = p.y;
    const now = performance.now();
    if (mouseDown || now - lastMoveSent > 40) {
      lastMoveSent = now;
      send({ t: 'mouse', act: 'move', x: p.x, y: p.y });
    }
  });

  canvas.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const p = canvasPos(e);
    if (pickMode) {
      pickMode = false;
      document.body.classList.remove('picking');
      addStep({ x: Math.round(p.x * canvas.width), y: Math.round(p.y * canvas.height) });
      flash('Step ' + steps.length + ' added at (' + steps[steps.length - 1].x + ', ' + steps[steps.length - 1].y + ')');
      return;
    }
    mouseDown = true;
    send({ t: 'mouse', act: 'down', x: p.x, y: p.y, button: btnName(e.button), clickCount: e.detail >= 2 ? 2 : 1 });
  });

  window.addEventListener('mouseup', (e) => {
    if (!mouseDown) return;
    mouseDown = false;
    const p = canvasPos(e);
    send({ t: 'mouse', act: 'up', x: p.x, y: p.y, button: btnName(e.button), clickCount: e.detail >= 2 ? 2 : 1 });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    send({ t: 'mouse', act: 'wheel', x: mouseX, y: mouseY, dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) });
  }, { passive: false });

  const localKeys = new Set(['F5', 'F11', 'F12']);
  function isUiTarget(e) {
    const t = e.target;
    if (!t || t === canvas) return false;
    const tag = (t.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
  }

  document.addEventListener('keydown', (e) => {
    if (!$('kbdOn').checked || isUiTarget(e) || localKeys.has(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R')) return;
    e.preventDefault();
    send({ t: 'key', act: 'down', key: e.key });
  });
  document.addEventListener('keyup', (e) => {
    if (!$('kbdOn').checked || isUiTarget(e) || localKeys.has(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R')) return;
    e.preventDefault();
    send({ t: 'key', act: 'up', key: e.key });
  });

  // toolbar
  const go = () => send({ t: 'nav', url: urlBar.value });
  $('btnGo').addEventListener('click', go);
  urlBar.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  $('btnBack').addEventListener('click', () => send({ t: 'back' }));
  $('btnFwd').addEventListener('click', () => send({ t: 'forward' }));
  $('btnReload').addEventListener('click', () => send({ t: 'reload' }));
  $('btnHome').addEventListener('click', () => send({ t: 'home' }));
  $('btnGoogle').addEventListener('click', () => send({ t: 'google-login' }));
  $('btnSwitch').addEventListener('click', () => {
    const s = $('sessionInput').value.trim() || 'main';
    location.href = location.pathname + '?session=' + encodeURIComponent(s);
  });

  // text helper
  $('btnSendText').addEventListener('click', () => {
    const text = $('pasteBox').value;
    if (!text) return;
    send({ t: 'insert', text });
    $('pasteBox').value = '';
    flash('Text sent to the cloud browser');
  });

  // auto clicker UI
  let steps = [];
  const ACTIONS = [['click', 'Click'], ['double', 'Double click'], ['longpress', 'Long press'], ['swipe', 'Swipe']];

  function addStep(base) {
    steps.push(Object.assign({
      action: 'click', x: 0, y: 0, x2: 0, y2: 0,
      button: 'left',
      delayAfterMs: parseInt($('defDelay').value, 10) || 0,
      holdMs: 800, durationMs: 400, jitterPx: 0
    }, base || {}));
    renderSteps();
  }

  function renderSteps() {
    const wrap = $('acSteps');
    wrap.innerHTML = '';
    steps.forEach((st, i) => {
      const row = document.createElement('div');
      row.className = 'step-row';
      const head = document.createElement('div');
      head.className = 'step-head';
      head.innerHTML = '<b>Step ' + (i + 1) + '</b>';
      const actionSel = document.createElement('select');
      ACTIONS.forEach((pair) => {
        const o = document.createElement('option');
        o.value = pair[0]; o.textContent = pair[1];
        if (st.action === pair[0]) o.selected = true;
        actionSel.appendChild(o);
      });
      actionSel.addEventListener('change', () => { st.action = actionSel.value; renderSteps(); });
      head.appendChild(actionSel);
      const del = document.createElement('button');
      del.className = 'mini danger';
      del.textContent = 'x';
      del.addEventListener('click', () => { steps.splice(i, 1); renderSteps(); });
      head.appendChild(del);
      row.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'step-grid';
      const numField = (label, key, val) => {
        const lab = document.createElement('label');
        lab.innerHTML = label + ' ';
        const inp = document.createElement('input');
        inp.type = 'number'; inp.value = val;
        inp.addEventListener('change', () => { st[key] = parseInt(inp.value, 10) || 0; });
        lab.appendChild(inp);
        grid.appendChild(lab);
      };
      numField('X', 'x', st.x);
      numField('Y', 'y', st.y);
      if (st.action === 'swipe') { numField('X2', 'x2', st.x2); numField('Y2', 'y2', st.y2); numField('Swipe ms', 'durationMs', st.durationMs); }
      if (st.action === 'longpress') numField('Hold ms', 'holdMs', st.holdMs);
      numField('Delay ms', 'delayAfterMs', st.delayAfterMs);
      numField('Jitter px', 'jitterPx', st.jitterPx);
      row.appendChild(grid);
      wrap.appendChild(row);
    });
  }

  $('btnPick').addEventListener('click', () => {
    pickMode = true;
    document.body.classList.add('picking');
    flash('Now click a place on the screen to add a step');
  });
  $('btnAddCursor').addEventListener('click', () => {
    addStep({ x: Math.round(mouseX * canvas.width), y: Math.round(mouseY * canvas.height) });
  });
  $('btnClearSteps').addEventListener('click', () => { steps = []; renderSteps(); });

  $('acStart').addEventListener('click', () => {
    if (!steps.length) { flash('Add at least one step first'); return; }
    send({ t: 'autoclicker-start', cfg: { steps: steps, cycles: parseInt($('acCycles').value, 10) || 0 } });
  });
  $('acStop').addEventListener('click', () => send({ t: 'autoclicker-stop' }));

  function updateAcStatus(m) {
    if (m.running) {
      acStatus.textContent = 'Running — step ' + (m.step || '-') + '/' + (m.total || steps.length) +
        ', cycle ' + (m.cycle || 1) + (m.cycles ? '/' + m.cycles : '') + ', total clicks ' + (m.clicks || 0);
      $('acStart').disabled = true;
    } else {
      acStatus.textContent = 'Stopped — total clicks ' + (m.clicks || 0) + (m.error ? ' — ' + m.error : '') + (m.stopped ? ' (you stopped it)' : '');
      $('acStart').disabled = false;
    }
  }

  renderSteps();
  connect();
})();
