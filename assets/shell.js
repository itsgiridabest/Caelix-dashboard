/* Caelix shell - routing, the activity bus, history buffer, clocks, widget
 * layout, achievements, the companion and the matrix background.
 *
 * Everything here is bounded on purpose: 2 160 history points (six hours at
 * ten seconds), 220 activity rows, 10 achievements, one 120 ms timer for the
 * matrix. The whole shell costs a few hundred kilobytes, not a few gigabytes. */

(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const two = (n) => String(n).padStart(2, '0');

  const K = {
    activity: 'caelix.activity',
    history: 'caelix.history',
    ach: 'caelix.ach',
    layout: 'caelix.layout',
    widgets: 'caelix.widgets',
    zones: 'caelix.zones',
    toggles: 'caelix.toggles',
    limits: 'caelix.limits',
    gh: 'caelix.gh',
    creds: 'caelix.ui',
  };

  const ROUTES = ['overview', 'assistant', 'telemetry', 'cyber', 'terminal', 'integrations', 'settings'];
  const MAX_SAMPLES = 2160;
  const MAX_HISTORY_SAVED = 720;
  const MAX_ACTIVITY = 220;

  const state = {
    route: 'overview',
    latest: null,
    mode: 'boot',
    samples: [],
    activity: [],
    ach: {},
    hidden: [],
    order: {},
    sizes: {},
    layout: { mode: 'auto', density: 'normal' },
    zones: ['UTC', 'Europe/London', 'America/New_York', 'Asia/Tokyo'],
    toggles: { alerts: false, sound: false, matrixMode: false },
    limits: { temp: 75, cpu: 90, ram: 85 },
    gh: '',
    latency: null,
    lastSampleAt: 0,
    lastAlert: {},
    lastMood: '',
    startedAt: Date.now(),
  };

  /* ------------------------------------------------------------- storage */

  function read(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function write(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* full or blocked: carry on with memory only */
    }
  }

  function loadStored() {
    const zones = read(K.zones, null);
    if (Array.isArray(zones) && zones.length) state.zones = zones.slice(0, 6);

    const toggles = read(K.toggles, null);
    if (toggles && typeof toggles === 'object') state.toggles = Object.assign(state.toggles, toggles);

    const limits = read(K.limits, null);
    if (limits && typeof limits === 'object') state.limits = Object.assign(state.limits, limits);

    const ach = read(K.ach, null);
    if (ach && typeof ach === 'object') state.ach = ach;

    const widgets = read(K.widgets, null);
    if (widgets && typeof widgets === 'object') {
      state.hidden = Array.isArray(widgets.hidden) ? widgets.hidden : [];
      state.order = widgets.order && typeof widgets.order === 'object' ? widgets.order : {};
      state.sizes = widgets.sizes && typeof widgets.sizes === 'object' ? widgets.sizes : {};
    }

    const layout = read(K.layout, null);
    if (layout && typeof layout === 'object') {
      if (['auto', 'portrait', 'compact', 'wide'].indexOf(layout.mode) >= 0) state.layout.mode = layout.mode;
      if (['tight', 'normal', 'roomy'].indexOf(layout.density) >= 0) state.layout.density = layout.density;
    }

    const history = read(K.history, null);
    if (Array.isArray(history)) {
      state.samples = history
        .filter((row) => Array.isArray(row) && row.length >= 4)
        .map((row) => ({ t: row[0], cpu: row[1], ram: row[2], temp: row[3], rx: row[4] || 0, tx: row[5] || 0 }));
    }

    const activity = read(K.activity, null);
    if (Array.isArray(activity)) state.activity = activity.slice(0, MAX_ACTIVITY);

    const gh = read(K.gh, null);
    if (typeof gh === 'string') state.gh = gh;
  }

  let activityTimer = 0;
  function persistActivity() {
    clearTimeout(activityTimer);
    activityTimer = setTimeout(() => write(K.activity, state.activity.slice(0, MAX_ACTIVITY)), 4000);
  }

  let historyTimer = 0;
  function persistHistory() {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(() => {
      const tail = state.samples.slice(-MAX_HISTORY_SAVED);
      write(K.history, tail.map((s) => [s.t, s.cpu, s.ram, s.temp, s.rx, s.tx]));
    }, 12000);
  }

  /* ----------------------------------------------------------------- bus */

  const watchers = [];

  function emit(entry) {
    const item = {
      t: Date.now(),
      text: String(entry.text || ''),
      level: entry.level || 'info',
      kind: entry.kind || 'system',
    };
    state.activity.unshift(item);
    if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY;
    renderFeed();
    if (item.level === 'warn' || item.level === 'error') renderSecurity();
    persistActivity();
  }

  function watch(fn) {
    if (typeof fn === 'function') watchers.push(fn);
  }

  function clockString(when) {
    const date = when ? new Date(when) : new Date();
    return two(date.getHours()) + ':' + two(date.getMinutes()) + ':' + two(date.getSeconds());
  }

  function renderFeed() {
    const list = $('#feedList');
    if (!list) return;
    const frag = document.createDocumentFragment();
    const rows = state.activity.slice(0, 80);
    if (!rows.length) {
      const li = document.createElement('li');
      li.className = 'empty-feed';
      li.textContent = 'Nothing has happened yet.';
      frag.appendChild(li);
    }
    rows.forEach((row) => {
      const li = document.createElement('li');
      if (row.level) li.className = 'lvl-' + row.level;
      const time = document.createElement('time');
      time.textContent = clockString(row.t);
      const text = document.createElement('span');
      text.className = 'ev';
      text.textContent = row.text;
      li.append(time, text);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
    const count = $('#feedCount');
    if (count) count.textContent = state.activity.length + (state.activity.length === 1 ? ' event' : ' events');
  }

  function renderSecurity() {
    const list = $('#secList');
    if (!list) return;
    const rows = state.activity.filter((row) => row.level === 'warn' || row.level === 'error').slice(0, 20);
    const frag = document.createDocumentFragment();
    if (!rows.length) {
      const li = document.createElement('li');
      li.className = 'empty-feed';
      li.textContent = 'No warnings recorded.';
      frag.appendChild(li);
    }
    rows.forEach((row) => {
      const li = document.createElement('li');
      li.className = 'lvl-' + row.level;
      const time = document.createElement('time');
      time.textContent = clockString(row.t);
      const text = document.createElement('span');
      text.className = 'ev';
      text.textContent = row.text;
      li.append(time, text);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);

    const timeline = $('#secTimeline');
    if (timeline) {
      const frag2 = document.createDocumentFragment();
      const all = state.activity.slice(0, 40);
      all.forEach((row) => {
        const li = document.createElement('li');
        if (row.level) li.className = 'lvl-' + row.level;
        const time = document.createElement('time');
        time.textContent = clockString(row.t);
        const text = document.createElement('span');
        text.className = 'ev';
        text.textContent = row.text;
        li.append(time, text);
        frag2.appendChild(li);
      });
      timeline.replaceChildren(frag2);
    }
  }

  /* --------------------------------------------------------------- clock */

  function zoneTime(zone) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date());
    } catch (err) {
      return '--:--';
    }
  }

  function zoneOffset(zone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: zone, timeZoneName: 'shortOffset',
      }).formatToParts(new Date());
      const part = parts.find((p) => p.type === 'timeZoneName');
      if (!part) return '';
      return part.value.replace('GMT', '') || '\u00b10';
    } catch (err) {
      return '';
    }
  }

  function renderZones() {
    const host = $('#clockZones');
    if (!host) return;
    const frag = document.createDocumentFragment();
    state.zones.forEach((zone) => {
      const row = document.createElement('div');
      row.className = 'zone';
      const name = document.createElement('span');
      name.textContent = zone.split('/').pop().replace(/_/g, ' ');
      const time = document.createElement('b');
      time.textContent = zoneTime(zone);
      const off = document.createElement('i');
      off.textContent = zoneOffset(zone);
      row.append(name, time, off);
      frag.appendChild(row);
    });
    host.replaceChildren(frag);
    const note = $('#clockZone');
    if (note) note.textContent = state.zones.length + ' zones';
  }

  function tickClock() {
    const now = new Date();
    const time = $('#clockTime');
    if (time) time.textContent = two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds());
    const date = $('#clockDate');
    if (date) {
      const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
      date.textContent = days[now.getDay()] + ' ' + now.getDate() + ' ' + months[now.getMonth()] + ' ' + now.getFullYear();
    }
    if (now.getSeconds() % 20 === 0) renderZones();
  }

  /* ------------------------------------------------------------- history */

  function recordSample(data) {
    const now = Date.now();
    if (now - state.lastSampleAt < 9500) return;
    state.lastSampleAt = now;
    state.samples.push({
      t: now,
      cpu: num(data.cpu && data.cpu.usage) || 0,
      ram: num(data.mem && data.mem.percent) || 0,
      temp: num(data.temp && data.temp.cpu),
      rx: num(data.net && data.net.rx_bps) || 0,
      tx: num(data.net && data.net.tx_bps) || 0,
    });
    if (state.samples.length > MAX_SAMPLES) {
      state.samples.splice(0, state.samples.length - MAX_SAMPLES);
    }
    persistHistory();
    if (state.route === 'telemetry') drawHistory();
    if (state.samples.length >= 100) award('historian');
  }

  function fitCanvas(canvas) {
    if (!canvas) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 0;
    const h = canvas.clientHeight || 0;
    if (!w || !h) return null;
    const pxW = Math.round(w * dpr);
    const pxH = Math.round(h * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  function cssVar(name, fallback) {
    const value = (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim();
    return value || fallback;
  }

  function currentRange() {
    const active = $('#histRange button.on');
    return active ? Number(active.dataset.range) || 15 : 15;
  }

  function drawHistory() {
    const canvas = $('#chartHist');
    if (!canvas) return;
    const fit = fitCanvas(canvas);
    if (!fit) return;
    const { ctx, w, h } = fit;
    const accent = cssVar('--accent', '#bb6c43');
    const quiet = cssVar('--ink-2', '#4f4d46');
    const warn = cssVar('--warn', '#9a6b2f');
    const grid = cssVar('--line-strong', '#c9c5b1');

    const minutes = currentRange();
    const from = Date.now() - minutes * 60000;
    const rows = state.samples.filter((s) => s.t >= from);
    const top = 8;
    const bottom = h - 10;
    const left = 30;
    const right = w - 6;

    ctx.strokeStyle = grid;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.fillStyle = cssVar('--muted', '#787569');
    ctx.font = '9px ui-monospace, monospace';
    for (let i = 0; i <= 4; i += 1) {
      const y = Math.round(top + ((bottom - top) * i) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.fillText(String(100 - i * 25), 4, y + 3);
    }
    ctx.globalAlpha = 1;

    const points = rows.length ? rows : state.samples.slice(-1);
    if (points.length > 1) {
      const span = Math.max(1, points[points.length - 1].t - points[0].t);
      const xOf = (t) => left + ((t - points[0].t) / span) * (right - left);
      const yOf = (v) => bottom - (bottom - top) * clamp(v / 100, 0, 1);

      const line = (getter, color) => {
        ctx.beginPath();
        let started = false;
        points.forEach((p) => {
          const v = getter(p);
          if (v === null || v === undefined) return;
          const x = xOf(p.t);
          const y = yOf(v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
        });
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.8;
        ctx.lineJoin = 'round';
        ctx.stroke();
      };

      line((p) => p.cpu, accent);
      line((p) => p.ram, quiet);
      line((p) => (p.temp === null ? null : clamp((p.temp - 20) / 60 * 100, 0, 100)), warn);
    }

    const stamp = $('#histStamp');
    if (stamp) stamp.textContent = rows.length ? 'window ' + minutes + ' min' : 'collecting\u2026';
    const count = $('#histPoints');
    if (count) count.textContent = state.samples.length + ' samples buffered';

    const legend = $('#histLegend');
    if (legend && !legend.childNodes.length) {
      [['cpu %', accent], ['ram %', quiet], ['temp 20-80\u00b0C', warn]].forEach(([label, color]) => {
        const item = document.createElement('span');
        const swatch = document.createElement('i');
        swatch.style.background = color;
        item.append(swatch, document.createTextNode(label));
        legend.appendChild(item);
      });
    }
  }

  function exportCsv() {
    if (!state.samples.length) {
      emit({ text: 'csv export skipped: buffer empty', level: 'warn' });
      return;
    }
    const rows = [['iso', 'epoch_ms', 'cpu_pct', 'ram_pct', 'temp_c', 'rx_bps', 'tx_bps']];
    state.samples.forEach((s) => {
      rows.push([
        new Date(s.t).toISOString(),
        s.t,
        s.cpu,
        s.ram,
        s.temp === null ? '' : s.temp,
        s.rx,
        s.tx,
      ]);
    });
    const csv = rows.map((row) => row.join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'caelix-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    emit({ text: 'exported ' + state.samples.length + ' samples to csv', level: 'good' });
    if (window.Caelix.toast) window.Caelix.toast('csv exported');
  }

  /* ------------------------------------------------------------- widgets */

  function collectWidgets() {
    const map = {};
    $$('.panel[data-widget]').forEach((panel) => {
      const page = panel.closest('.page');
      const heading = panel.querySelector('h2');
      map[panel.dataset.widget] = {
        name: heading ? heading.textContent.trim() : panel.dataset.widget,
        page: page ? page.dataset.page : '',
      };
    });
    return map;
  }

  function applyWidgets() {
    $$('.panel[data-widget]').forEach((panel) => {
      panel.hidden = state.hidden.indexOf(panel.dataset.widget) >= 0;
    });
    $$('.page').forEach((page) => {
      const wanted = state.order[page.dataset.page];
      if (!Array.isArray(wanted)) return;
      wanted.forEach((id) => {
        const panel = page.querySelector('.panel[data-widget="' + id + '"]');
        if (panel) page.appendChild(panel);
      });
    });
  }

  function saveWidgets() {
    const order = {};
    $$('.page').forEach((page) => {
      order[page.dataset.page] = $$('.panel[data-widget]', page).map((p) => p.dataset.widget);
    });
    state.order = order;
    write(K.widgets, { hidden: state.hidden, order: order, sizes: state.sizes });
  }

  function renderWidgetList() {
    const host = $('#widgetList');
    if (!host) return;
    const map = collectWidgets();
    const cols = currentColumns();
    const frag = document.createDocumentFragment();
    Object.keys(map).forEach((id) => {
      const row = document.createElement('div');
      row.className = 'widget-row';

      const label = document.createElement('span');
      label.textContent = map[id].name;
      const page = document.createElement('small');
      page.textContent = map[id].page;
      label.appendChild(page);

      const size = document.createElement('button');
      size.type = 'button';
      size.className = 'size-btn' + (state.sizes[id] ? ' set' : '');
      size.dataset.widgetSize = id;
      size.textContent = state.sizes[id] ? state.sizes[id] + '\u00d7' : 'auto';
      size.title = 'Width in columns (auto, 1\u2013' + cols + ')';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'switch';
      toggle.setAttribute('role', 'switch');
      toggle.dataset.widgetToggle = id;
      toggle.setAttribute('aria-checked', state.hidden.indexOf(id) >= 0 ? 'false' : 'true');
      const knob = document.createElement('i');
      toggle.appendChild(knob);

      row.append(label, size, toggle);
      frag.appendChild(row);
    });
    host.replaceChildren(frag);

    host.onclick = (event) => {
      const sizeBtn = event.target.closest('[data-widget-size]');
      if (sizeBtn) {
        const id = sizeBtn.dataset.widgetSize;
        const max = currentColumns();
        const next = ((Number(state.sizes[id]) || 0) + 1) % (max + 1);
        if (next === 0) delete state.sizes[id];
        else state.sizes[id] = next;
        applyLayout();
        saveWidgets();
        renderWidgetList();
        return;
      }

      const btn = event.target.closest('[data-widget-toggle]');
      if (!btn) return;
      const id = btn.dataset.widgetToggle;
      const at = state.hidden.indexOf(id);
      if (at >= 0) state.hidden.splice(at, 1);
      else state.hidden.push(id);
      btn.setAttribute('aria-checked', at >= 0 ? 'true' : 'false');
      applyWidgets();
      saveWidgets();
    };
  }

  let dragId = '';

  function initDrag() {
    $$('.panel[data-widget]').forEach((panel) => {
      const head = panel.querySelector('.panel-head');
      if (!head) return;
      head.addEventListener('pointerdown', () => {
        panel.draggable = true;
      });
      head.addEventListener('pointerup', () => {
        panel.draggable = false;
      });
      panel.addEventListener('dragstart', (event) => {
        dragId = panel.dataset.widget;
        panel.classList.add('dragging');
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          try {
            event.dataTransfer.setData('text/plain', dragId);
          } catch (err) { /* some browsers refuse, the closure keeps the id */ }
        }
      });
      panel.addEventListener('dragend', () => {
        panel.classList.remove('dragging');
        panel.draggable = false;
        dragId = '';
        $$('.panel').forEach((p) => p.classList.remove('drop-target'));
        saveWidgets();
      });
      panel.addEventListener('dragover', (event) => {
        if (!dragId || panel.dataset.widget === dragId) return;
        event.preventDefault();
        panel.classList.add('drop-target');
      });
      panel.addEventListener('dragleave', () => panel.classList.remove('drop-target'));
      panel.addEventListener('drop', (event) => {
        event.preventDefault();
        panel.classList.remove('drop-target');
        const source = dragId ? panel.parentElement.querySelector('.panel[data-widget="' + dragId + '"]') : null;
        if (!source || source === panel) return;
        const items = Array.from(panel.parentElement.children);
        if (items.indexOf(source) < items.indexOf(panel)) panel.after(source);
        else panel.before(source);
      });
    });
  }

  /* -------------------------------------------------------------- layout */

  /* Every panel carries a designed width (its span-N class). That is a hint:
     the real width is one to --cols units, recomputed whenever the window
     changes shape, and overridable per widget from the settings list. */

  function naturalUnits(panel) {
    const match = String(panel.className).match(/span-(\d+)/);
    const size = match ? Number(match[1]) : 4;
    if (size >= 8) return 3;
    if (size >= 5) return 2;
    return 1;
  }

  function columnsFor(width) {
    if (width < 520) return 1;
    if (width < 880) return 2;
    if (width < 1360) return 3;
    return 4;
  }

  function currentColumns() {
    const mode = state.layout.mode;
    if (mode === 'portrait') return 3;
    if (mode === 'compact') return 2;
    if (mode === 'wide') return 4;
    const holder = document.getElementById('pages');
    const width = Math.min(holder ? holder.clientWidth : window.innerWidth, window.innerWidth);
    return columnsFor(width || window.innerWidth || 0);
  }

  function applyLayout() {
    const cols = currentColumns();
    const root = document.documentElement;
    const density = state.layout.density;

    root.style.setProperty('--cols', String(cols));
    root.style.setProperty('--gap', density === 'tight' ? '8px' : density === 'roomy' ? '18px' : '12px');
    root.style.setProperty('--pad', density === 'tight' ? '9px 10px 10px'
      : density === 'roomy' ? '16px 17px 17px' : '12px 13px 13px');
    root.style.setProperty('--edge', density === 'tight' ? '8px' : density === 'roomy' ? '18px' : '12px');

    $$('.panel[data-widget]').forEach((panel) => {
      const id = panel.dataset.widget;
      const wanted = Number(state.sizes[id]) || naturalUnits(panel);
      const span = clamp(wanted, 1, cols);
      if (panel.style.getPropertyValue('--span') !== String(span)) {
        panel.style.setProperty('--span', String(span));
      }
    });

    const note = $('#layoutNote');
    if (note) {
      note.textContent = cols + (cols === 1 ? ' column' : ' columns')
        + (state.layout.mode === 'auto'
          ? ' \u00b7 auto from ' + window.innerWidth + ' px'
          : ' \u00b7 pinned to ' + state.layout.mode);
    }

    if (window.Caelix.refreshCharts) window.Caelix.refreshCharts();
    drawHistory();
    if (window.CaelixWorld && window.CaelixWorld.redraw) window.CaelixWorld.redraw();
  }

  function reflectLayout() {
    $$('#layoutMode [data-mode]').forEach((btn) => {
      const on = btn.dataset.mode === state.layout.mode;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    $$('#layoutDensity [data-density]').forEach((btn) => {
      const on = btn.dataset.density === state.layout.density;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function wireLayout() {
    const mode = $('#layoutMode');
    if (mode) {
      mode.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-mode]');
        if (!btn) return;
        state.layout.mode = btn.dataset.mode;
        write(K.layout, state.layout);
        reflectLayout();
        applyLayout();
        emit({ text: 'layout: ' + state.layout.mode });
      });
    }

    const density = $('#layoutDensity');
    if (density) {
      density.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-density]');
        if (!btn) return;
        state.layout.density = btn.dataset.density;
        write(K.layout, state.layout);
        reflectLayout();
        applyLayout();
      });
    }

    let timer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(timer);
      timer = setTimeout(applyLayout, 140);
    });
    window.addEventListener('orientationchange', () => setTimeout(applyLayout, 240));
  }

  /* -------------------------------------------------------- achievements */

  const ACH_DEFS = [
    { id: 'first-light', name: 'First light', note: 'a live sample from the board' },
    { id: 'hour', name: 'One hour up', note: 'board uptime over an hour' },
    { id: 'day', name: 'One day up', note: 'board uptime over a day' },
    { id: 'cool', name: 'Cool head', note: 'under 45 C while busy' },
    { id: 'hot', name: 'Heat check', note: 'saw 70 C or more' },
    { id: 'brush', name: 'Matrix painter', note: 'sent a frame to the mcu' },
    { id: 'chatter', name: 'Conversationalist', note: 'ten messages to the assistant' },
    { id: 'automator', name: 'Automator', note: 'created a routine' },
    { id: 'historian', name: 'Historian', note: 'hundred samples buffered' },
    { id: 'resolver', name: 'Resolver', note: 'ran a dns lookup' },
  ];

  function renderAchievements() {
    const list = $('#achList');
    if (!list) return;
    const frag = document.createDocumentFragment();
    let got = 0;
    ACH_DEFS.forEach((def) => {
      const unlocked = Boolean(state.ach[def.id]);
      if (unlocked) got += 1;
      const li = document.createElement('li');
      if (unlocked) li.className = 'got';
      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = unlocked ? '\u2713' : '\u00b7';
      const name = document.createElement('span');
      name.textContent = def.name;
      const note = document.createElement('small');
      note.textContent = def.note;
      li.append(mark, name, note);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
    const counter = $('#achNote');
    if (counter) counter.textContent = got + ' / ' + ACH_DEFS.length;
  }

  function award(id) {
    if (!id || state.ach[id]) return;
    if (!ACH_DEFS.some((def) => def.id === id)) return;
    state.ach[id] = Date.now();
    write(K.ach, state.ach);
    renderAchievements();
    const def = ACH_DEFS.find((d) => d.id === id);
    emit({ text: 'achievement unlocked: ' + def.name, level: 'good', kind: 'achievement' });
    if (window.Caelix.toast) window.Caelix.toast('achievement: ' + def.name);
  }

  /* ---------------------------------------------------------- companion */

  function moodFor(data) {
    const temp = num(data.temp && data.temp.cpu);
    const cpu = num(data.cpu && data.cpu.usage) || 0;
    const ram = num(data.mem && data.mem.percent) || 0;
    if ((temp !== null && temp >= 75) || cpu >= 90 || ram >= 90) return 'critical';
    if ((temp !== null && temp >= 65) || cpu >= 70 || ram >= 75) return 'stressed';
    if (cpu < 25 && (temp === null || temp < 55)) return 'happy';
    return 'calm';
  }

  function petSvg(mood) {
    let eyes;
    if (mood === 'happy') eyes = '<path class="pet-mouth" d="M38 54q8-9 16 0M66 54q8-9 16 0"/>';
    else if (mood === 'critical') eyes = '<path class="pet-mouth" d="M40 48l12 12M52 48L40 60M68 48l12 12M80 48L68 60"/>';
    else if (mood === 'stressed') eyes = '<path class="pet-mouth" d="M40 56h14M66 56h14"/>';
    else eyes = '<circle class="pet-eye" cx="46" cy="56" r="4"/><circle class="pet-eye" cx="74" cy="56" r="4"/>';

    let mouth;
    if (mood === 'happy') mouth = '<path class="pet-mouth" d="M48 74q12 12 24 0"/>';
    else if (mood === 'stressed') mouth = '<path class="pet-mouth" d="M50 78h20"/>';
    else if (mood === 'critical') mouth = '<path class="pet-mouth" d="M48 80q12-12 24 0"/>';
    else mouth = '<path class="pet-mouth" d="M52 76h16"/>';

    return '<svg viewBox="0 0 120 120" role="img" aria-label="companion">'
      + '<path class="pet-mouth" d="M60 30V14"/>'
      + '<circle class="pet-spark" cx="60" cy="11" r="4.5"/>'
      + '<rect class="pet-shell" x="18" y="30" width="84" height="72" rx="18"/>'
      + eyes + mouth
      + '</svg>';
  }

  function updatePet(data) {
    const mood = moodFor(data);
    if (mood === state.lastMood) return;
    state.lastMood = mood;
    const host = $('#pet');
    if (!host) return;
    host.dataset.mood = mood;
    host.innerHTML = petSvg(mood);
    const label = $('#petMood');
    if (label) label.textContent = mood;
    const line = $('#petLine');
    if (line) {
      line.textContent = mood === 'critical'
        ? 'the board is running hot'
        : mood === 'stressed' ? 'working hard, keeping an eye out'
          : mood === 'happy' ? 'idle and content' : 'watching the board';
    }
    if (mood === 'critical') emit({ text: 'companion: board under heavy load', level: 'warn' });
  }

  /* ------------------------------------------------------ matrix backdrop */

  let matrixTimer = 0;

  function stopMatrixBg() {
    clearInterval(matrixTimer);
    matrixTimer = 0;
    const canvas = $('#matrixBg');
    if (canvas) canvas.hidden = true;
  }

  function startMatrixBg() {
    const canvas = $('#matrixBg');
    if (!canvas) return;
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cols = 40;
    const rows = 24;
    let cells = new Array(cols * rows).fill(0).map(() => (Math.random() < 0.1 ? Math.random() : 0));

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const cellW = w / cols;
      const cellH = h / rows;
      const accent = cssVar('--accent', '#bb6c43');
      for (let i = 0; i < 12; i += 1) {
        cells[Math.floor(Math.random() * cells.length)] = Math.random();
      }
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const value = cells[r * cols + c];
          if (!value) continue;
          ctx.globalAlpha = value * 0.22;
          ctx.fillStyle = accent;
          ctx.fillRect(c * cellW + cellW * 0.2, r * cellH + cellH * 0.2, cellW * 0.6, cellH * 0.6);
        }
      }
      ctx.globalAlpha = 1;
      cells = cells.map((v) => (v > 0.02 && Math.random() < 0.06 ? v - 0.12 : v));
    };

    stopMatrixBg();
    canvas.hidden = false;
    draw();
    matrixTimer = setInterval(() => {
      if (!document.hidden && state.toggles.matrixMode) draw();
    }, 140);
  }

  /* ------------------------------------------------------------ toggles */

  function reflectToggles() {
    $$('[data-toggle]').forEach((btn) => {
      const key = btn.dataset.toggle;
      btn.setAttribute('aria-checked', state.toggles[key] ? 'true' : 'false');
    });
    const alertNote = $('#alertNote');
    if (alertNote) alertNote.textContent = state.toggles.alerts ? 'watching' : 'off';
  }

  function wireToggles() {
    const host = document.body;
    host.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-toggle]');
      if (!btn) return;
      const key = btn.dataset.toggle;
      state.toggles[key] = !state.toggles[key];
      write(K.toggles, state.toggles);
      reflectToggles();
      if (key === 'matrixMode') {
        if (state.toggles.matrixMode) startMatrixBg();
        else stopMatrixBg();
      }
      if (key === 'alerts') {
        emit({ text: 'threshold alerts ' + (state.toggles.alerts ? 'on' : 'off') });
      }
      if (key === 'sound') {
        emit({ text: 'alert sounds ' + (state.toggles.sound ? 'on' : 'off') });
      }
    });
  }

  /* ------------------------------------------------------------- latency */

  async function pingBoard() {
    const started = performance.now();
    try {
      const res = await fetch('api/ping', { cache: 'no-store' });
      if (!res.ok) throw new Error('http');
      await res.json();
      state.latency = Math.round(performance.now() - started);
    } catch (err) {
      state.latency = null;
    }
    const el = $('#wifiLatency');
    if (el) el.textContent = state.latency === null ? '\u2014' : state.latency + ' ms';
  }

  /* -------------------------------------------------------------- alerts */

  function checkLimits(data) {
    if (!state.toggles.alerts) return;
    const checks = [
      ['temp', num(data.temp && data.temp.cpu), state.limits.temp, '\u00b0C'],
      ['cpu', num(data.cpu && data.cpu.usage), state.limits.cpu, '%'],
      ['ram', num(data.mem && data.mem.percent), state.limits.ram, '%'],
    ];
    const now = Date.now();
    checks.forEach(([key, value, limit, unit]) => {
      if (value === null || !limit) return;
      if (value < limit) return;
      if (now - (state.lastAlert[key] || 0) < 60000) return;
      state.lastAlert[key] = now;
      emit({ text: key + ' at ' + value + unit + ' (limit ' + limit + unit + ')', level: 'warn' });
      if (window.Caelix.toast) window.Caelix.toast(key + ' ' + value + unit);
      if (state.toggles.sound && window.Caelix.playTone) window.Caelix.playTone('chime');
    });
  }

  /* -------------------------------------------------------------- router */

  function go(route) {
    const target = ROUTES.indexOf(route) >= 0 ? route : 'overview';
    state.route = target;
    $$('.page').forEach((page) => page.classList.toggle('on', page.dataset.page === target));
    $$('#nav a').forEach((link) => link.classList.toggle('on', link.dataset.route === target));
    document.body.dataset.page = target;
    if (window.Caelix.refreshCharts) window.Caelix.refreshCharts();
    if (target === 'telemetry') drawHistory();
    if (target === 'cyber') {
      renderSecurity();
      pingBoard();
      if (window.CaelixWorld) window.CaelixWorld.refreshNet();
    }
    if (target === 'integrations' && window.CaelixWorld) window.CaelixWorld.refreshAll();
    if (target === 'settings') {
      renderWidgetList();
      updateStorageNote();
    }
    if (location.hash !== '#/' + target) {
      try {
        history.replaceState(null, '', '#/' + target);
      } catch (err) { /* file:// */ }
    }
  }

  function updateStorageNote() {
    const el = $('#storageNote');
    if (!el) return;
    let bytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.indexOf('caelix') === 0) bytes += (localStorage.getItem(key) || '').length + key.length;
      }
    } catch (err) { /* blocked */ }
    el.textContent = (bytes / 1024).toFixed(1) + ' KB in localStorage \u00b7 '
      + state.samples.length + ' samples \u00b7 ' + state.activity.length + ' events';
  }

  function updateFooter() {
    const mem = $('#ftrMem');
    if (!mem) return;
    const bytes = JSON.stringify(state.samples).length + JSON.stringify(state.activity).length;
    mem.textContent = (bytes / 1024).toFixed(0) + ' KB state';
  }

  /* ------------------------------------------------------------- settings */

  function wireSettingsExtras() {
    const zoneSave = $('#zoneSave');
    const zoneInput = $('#zoneInput');
    if (zoneSave && zoneInput) {
      zoneSave.addEventListener('click', () => {
        const zones = zoneInput.value.split(',').map((z) => z.trim()).filter(Boolean).slice(0, 6);
        if (!zones.length) {
          zoneInput.value = '';
          return;
        }
        const valid = [];
        zones.forEach((zone) => {
          try {
            new Intl.DateTimeFormat('en-GB', { timeZone: zone });
            valid.push(zone);
          } catch (err) { /* skip unknown zones silently */ }
        });
        if (!valid.length) {
          if (window.Caelix.toast) window.Caelix.toast('no valid time zones');
          return;
        }
        state.zones = valid;
        write(K.zones, valid);
        renderZones();
        emit({ text: 'time zones set to ' + valid.join(', ') });
      });
    }

    const ghSave = $('#ghSave');
    const ghInput = $('#ghInput');
    if (ghSave && ghInput) {
      ghSave.addEventListener('click', () => {
        state.gh = ghInput.value.trim().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 39);
        write(K.gh, state.gh);
        emit({ text: 'github user set to ' + (state.gh || 'none') });
        if (window.CaelixWorld) window.CaelixWorld.refreshGithub();
      });
    }

    const clearHistory = $('#clearHistory');
    if (clearHistory) {
      clearHistory.addEventListener('click', () => {
        state.samples = [];
        write(K.history, []);
        drawHistory();
        updateStorageNote();
        emit({ text: 'history buffer cleared' });
      });
    }

    ['#limitTemp', '#limitCpu', '#limitRam'].forEach((sel) => {
      const input = $(sel);
      if (!input) return;
      input.value = String(state.limits[sel === '#limitTemp' ? 'temp' : sel === '#limitCpu' ? 'cpu' : 'ram']);
      input.addEventListener('change', () => {
        const key = sel === '#limitTemp' ? 'temp' : sel === '#limitCpu' ? 'cpu' : 'ram';
        state.limits[key] = clamp(Number(input.value) || 0, 0, 999);
        write(K.limits, state.limits);
      });
    });

    const csv = $('#csvExport');
    if (csv) csv.addEventListener('click', exportCsv);

    const range = $('#histRange');
    if (range) {
      range.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-range]');
        if (!btn) return;
        $$('#histRange button').forEach((b) => b.classList.toggle('on', b === btn));
        drawHistory();
      });
    }
  }

  /* ------------------------------------------------------------------ boot */

  function bootOverlay() {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const overlay = document.createElement('div');
    overlay.className = 'boot';
    overlay.innerHTML = '<div><span>caelix</span><div class="boot-bar"><i></i></div></div>';
    document.body.appendChild(overlay);
    setTimeout(() => {
      overlay.classList.add('gone');
      setTimeout(() => overlay.remove(), 500);
    }, 950);
  }

  function handleSample(data, mode) {
    state.latest = data;
    if (mode && mode !== state.mode) {
      const previous = state.mode;
      state.mode = mode;
      if (mode === 'live') emit({ text: 'board link up', level: 'good', kind: 'link' });
      else if (mode === 'demo' && previous !== 'boot') emit({ text: 'board unreachable, showing simulation', level: 'warn', kind: 'link' });
      award('first-light');
    }
    recordSample(data);
    updatePet(data);
    checkLimits(data);

    const uptime = num(data.host && data.host.uptime) || 0;
    if (uptime > 3600) award('hour');
    if (uptime > 86400) award('day');
    const temp = num(data.temp && data.temp.cpu);
    const cpu = num(data.cpu && data.cpu.usage) || 0;
    if (temp !== null && temp < 45 && cpu > 5) award('cool');
    if (temp !== null && temp >= 70) award('hot');

    watchers.forEach((fn) => {
      try {
        fn(data, mode);
      } catch (err) {
        console.warn('caelix: watcher failed', err);
      }
    });
  }

  function boot() {
    loadStored();
    window.Caelix.watch = watch;
    window.Caelix.emit = emit;
    window.Caelix.award = award;
    window.Caelix.go = go;
    window.Caelix.shell = state;
    window.Caelix.onSample = handleSample;

    renderFeed();
    renderSecurity();
    renderZones();
    renderAchievements();
    applyWidgets();
    applyLayout();
    reflectLayout();
    wireLayout();
    initDrag();
    wireToggles();
    wireSettingsExtras();
    reflectToggles();
    bootOverlay();

    if (state.toggles.matrixMode) startMatrixBg();
    if (state.gh) {
      const input = $('#ghInput');
      if (input) input.value = state.gh;
    }

    go((location.hash || '').replace('#/', '') || 'overview');
    tickClock();
    setInterval(tickClock, 1000);
    setInterval(updateFooter, 5000);
    setInterval(() => {
      if (!document.hidden && state.route === 'cyber') pingBoard();
    }, 5000);
    updateFooter();

    const konami = ['arrowup', 'arrowup', 'arrowdown', 'arrowdown', 'arrowleft', 'arrowright', 'arrowleft', 'arrowright', 'b', 'a'];
    let keys = [];
    document.addEventListener('keydown', (event) => {
      const tag = event.target && event.target.tagName;
      const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      const key = String(event.key || '').toLowerCase();
      if (!inField) {
        keys.push(key);
        if (keys.length > konami.length) keys.shift();
        if (keys.join(',') === konami.join(',')) {
          keys = [];
          state.toggles.matrixMode = true;
          write(K.toggles, state.toggles);
          reflectToggles();
          startMatrixBg();
          emit({ text: 'konami: matrix backdrop engaged', level: 'good' });
          if (window.Caelix.toast) window.Caelix.toast('matrix mode');
          return;
        }
        if (/^[1-7]$/.test(key)) go(ROUTES[Number(key) - 1]);
      }
    });

    window.addEventListener('hashchange', () => {
      go((location.hash || '').replace('#/', '') || 'overview');
    });
    window.addEventListener('beforeunload', () => {
      write(K.history, state.samples.slice(-MAX_HISTORY_SAVED).map((s) => [s.t, s.cpu, s.ram, s.temp, s.rx, s.tx]));
      write(K.activity, state.activity.slice(0, MAX_ACTIVITY));
    });

    emit({ text: 'console ready', kind: 'boot' });
  }

  if (window.Caelix && Array.isArray(window.Caelix.onReady)) {
    if (window.Caelix.started) boot();
    else window.Caelix.onReady.push(boot);
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
