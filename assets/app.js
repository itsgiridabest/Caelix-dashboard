/* Caelix Dashboard - vanilla ES2020, no dependencies, ~14 KB.
 * Talks to server.py's JSON API when it is there; otherwise runs a local
 * simulation so the panel is still useful (and clearly says "demo"). */

(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const rand = (a, b) => a + Math.random() * (b - a);

  const COLS = 13;
  const ROWS = 8;
  const PIXELS = COLS * ROWS;
  const POINTS = 120;
  const POLL_MS = 1500;
  const LOG_POLL_MS = 4000;
  const GIB = 1024 * 1024 * 1024;

  const state = {
    mode: 'boot',
    last: null,
    fetchedAt: 0,
    control: false,
    chartTab: 'cpu',
    logLevel: 'all',
    logs: [],
    series: { cpu: [], ram: [], rx: [], tx: [] },
    matrix: new Array(PIXELS).fill(0),
    brightness: 60,
    lastEditAt: 0,
    cells: [],
    failures: 0,
    probeAt: 0,
    rate: POLL_MS,
  };

  /* ---------------------------------------------------------------- format */

  const pad2 = (n) => String(n).padStart(2, '0');

  function fmtBytes(bytes) {
    const v = Number(bytes) || 0;
    if (v < 1024) return v.toFixed(0) + ' B';
    if (v < 1024 ** 2) return (v / 1024).toFixed(0) + ' KB';
    if (v < GIB) return (v / 1024 ** 2).toFixed(1) + ' MB';
    return (v / GIB).toFixed(2) + ' GB';
  }

  function fmtBps(bps) {
    const v = Number(bps) || 0;
    if (v < 1024) return v.toFixed(0) + ' B/s';
    if (v < 1024 ** 2) return (v / 1024).toFixed(1) + ' KB/s';
    return (v / 1024 ** 2).toFixed(1) + ' MB/s';
  }

  function fmtUptime(seconds) {
    let s = Math.max(0, Math.floor(seconds || 0));
    const d = Math.floor(s / 86400);
    s -= d * 86400;
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    return (d ? d + 'd ' : '') + pad2(h) + ':' + pad2(m) + ':' + pad2(s);
  }

  /* ------------------------------------------------------------ simulation */

  const demo = {
    cpu: 33,
    ram: 44,
    rx: 1800,
    tx: 760,
    up: 3 * 86400 + 4 * 3600 + 512,
    rxTotal: 8.4 * GIB,
    txTotal: 2.1 * GIB,
    procs: [
      { pid: 1, name: 'systemd' },
      { pid: 412, name: 'arduino-router' },
      { pid: 508, name: 'python3' },
      { pid: 233, name: 'containerd' },
      { pid: 671, name: 'wpa_supplicant' },
      { pid: 812, name: 'sshd' },
      { pid: 940, name: 'node' },
      { pid: 1180, name: 'caelix-mcu' },
    ],
  };

  const DEMO_LOG_POOL = [
    { level: 'info', msg: 'caelix: poll cycle 41 ms, 0 dropped frames' },
    { level: 'info', msg: 'arduino-router: mcu heartbeat ok (rtt 3 ms)' },
    { level: 'warn', msg: 'kernel: thermal zone0 above trip point, throttling one step' },
    { level: 'info', msg: 'wlan0: associated with Caelix-AP, rssi -54 dBm' },
    { level: 'info', msg: 'systemd: Started Caelix Dashboard.' },
    { level: 'error', msg: 'caelix-mcu: serial frame checksum mismatch, retrying' },
    { level: 'debug', msg: 'caelix: matrix frame flushed (104 px, 60% brightness)' },
    { level: 'info', msg: 'chronyd: system clock synchronized' },
  ];

  function demoPayload() {
    const t = Date.now() / 1000;
    demo.cpu = clamp(demo.cpu + rand(-7, 7) + Math.sin(t / 7) * 2, 4, 92);
    demo.ram = clamp(demo.ram + rand(-1.4, 1.4) + Math.sin(t / 31) * 0.5, 24, 79);
    const temp = clamp(34 + demo.cpu * 0.42 + rand(-1.2, 1.2), 32, 84);
    const burst = Math.random() < 0.1;
    demo.rx = clamp(demo.rx + rand(-1200, 1200) + (burst ? rand(3000, 12000) : 0), 200, 40000);
    demo.tx = clamp(demo.tx + rand(-500, 500), 80, 12000);
    demo.rxTotal += demo.rx * (POLL_MS / 1000);
    demo.txTotal += demo.tx * (POLL_MS / 1000);
    demo.up += POLL_MS / 1000;

    const memTotal = 4 * GIB;
    const memUsed = (memTotal * demo.ram) / 100;
    const cores = [0, 1, 2, 3].map((i) => clamp(demo.cpu + rand(-16, 16) + i * 1.5, 1, 100));
    const procs = demo.procs
      .map((p, i) => ({
        pid: p.pid,
        name: p.name,
        cpu: Math.round(clamp(demo.cpu * (0.28 - i * 0.028) + rand(-1.4, 1.4), 0.1, 42) * 10) / 10,
        mem: Math.round(clamp(demo.ram * (0.22 - i * 0.02) + rand(-0.5, 0.5), 0.1, 30) * 10) / 10,
      }))
      .sort((a, b) => b.cpu - a.cpu);

    return {
      ok: true,
      ts: Math.round(t * 1000) / 1000,
      control: false,
      board: {
        model: 'Arduino UNO Q',
        soc: 'Qualcomm QRB2210',
        mcu: 'STM32U585',
        os: 'Debian GNU/Linux 13 (trixie)',
      },
      host: {
        name: 'caelix-unoq',
        kernel: '6.12.0-unoq',
        arch: 'aarch64',
        uptime: demo.up,
        ip: ['192.168.1.42', '10.0.0.7'],
        procs_total: 128 + Math.round(rand(-3, 3)),
      },
      cpu: {
        usage: Math.round(demo.cpu * 10) / 10,
        cores,
        load: [Math.round(demo.cpu * 0.05 * 100) / 100, Math.round(demo.cpu * 0.045 * 100) / 100, Math.round(demo.cpu * 0.04 * 100) / 100],
        freq_mhz: 2016,
      },
      mem: {
        total: memTotal,
        used: memUsed,
        available: memTotal - memUsed,
        percent: Math.round(demo.ram * 10) / 10,
        swap_total: 512 * 1024 * 1024,
        swap_used: 18 * 1024 * 1024,
      },
      temp: { cpu: Math.round(temp * 10) / 10 },
      disk: { total: 29 * GIB, used: 12.4 * GIB, percent: Math.round((12.4 / 29) * 1000) / 10 },
      net: {
        rx_bps: Math.round(demo.rx),
        tx_bps: Math.round(demo.tx),
        rx_total: Math.round(demo.rxTotal),
        tx_total: Math.round(demo.txTotal),
        iface: 'wlan0',
      },
      procs,
      mcu: {
        connected: false,
        matrix: null,
        brightness: null,
        telemetry: {},
      },
    };
  }

  /* -------------------------------------------------------------- transport */

  async function poll() {
    if (state.mode === 'demo' && state.failures >= 3 && Date.now() < state.probeAt) {
      apply(demoPayload());
      return;
    }
    try {
      const res = await fetch('api/system', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!data || data.ok !== true) throw new Error('unexpected payload');
      state.failures = 0;
      setMode('live');
      apply(data);
    } catch (err) {
      state.failures += 1;
      state.probeAt = Date.now() + 15000;
      if (state.mode !== 'demo') setMode('demo');
      apply(demoPayload());
    }
  }

  function apply(data) {
    state.last = data;
    state.fetchedAt = Date.now();
    state.control = data.control === true;
    pushHistory(data);
    try {
      render(data);
    } catch (err) {
      console.warn('caelix: render failed', err);
    }
    tickUptime();
    if (window.Caelix && typeof window.Caelix.onSample === 'function') {
      try {
        window.Caelix.onSample(data, state.mode);
      } catch (err) {
        console.warn('caelix: sample hook failed', err);
      }
    }
  }

  function pushHistory(d) {
    const s = state.series;
    s.cpu.push(clamp(Number(d.cpu && d.cpu.usage) || 0, 0, 100));
    s.ram.push(clamp(Number(d.mem && d.mem.percent) || 0, 0, 100));
    s.rx.push(Math.max(0, Number(d.net && d.net.rx_bps) || 0));
    s.tx.push(Math.max(0, Number(d.net && d.net.tx_bps) || 0));
    for (const key of Object.keys(s)) {
      while (s[key].length > POINTS) s[key].shift();
    }
  }

  function setMode(mode) {
    state.mode = mode;
    if (window.Caelix) window.Caelix.mode = mode;
    const badge = $('#connBadge');
    badge.dataset.state = mode;
    $('#connText').textContent = mode === 'live' ? 'live' : mode === 'demo' ? 'demo' : 'connecting';
    badge.title = mode === 'live'
      ? 'Reading the board through server.py'
      : 'No server.py reachable - showing simulated data';
    $('#ftrMode').textContent = mode === 'live' ? 'live data' : 'simulated data';
  }

  /* ---------------------------------------------------------------- render */

  function render(d) {
    renderVitals(d);
    renderChart();
    renderInfo(d);
    renderCores(d);
    renderMcu(d);
    renderNet(d);
    renderProcs(d);
  }

  function setGauge(arcSel, valueSel, pct, text, warn) {
    const arc = $(arcSel);
    const val = $(valueSel);
    if (!arc || !val) return;
    arc.setAttribute('stroke-dasharray', clamp(pct, 0, 100).toFixed(1) + ' 100');
    val.textContent = text;
    const gauge = arc.closest('.gauge');
    if (gauge) gauge.classList.toggle('warn', !!warn);
  }

  function renderVitals(d) {
    const cpu = Number(d.cpu && d.cpu.usage) || 0;
    const ram = Number(d.mem && d.mem.percent) || 0;
    const temp = d.temp && typeof d.temp.cpu === 'number' ? d.temp.cpu : null;

    setGauge('#arcCpu', '#vCpu', cpu, Math.round(cpu) + '%', cpu >= 90);
    setGauge('#arcRam', '#vRam', ram, Math.round(ram) + '%', ram >= 90);

    if (temp === null) {
      $('#arcTemp').setAttribute('stroke-dasharray', '0 100');
      $('#vTemp').textContent = '--';
      $('#gaugeTemp').classList.remove('warn');
    } else {
      const pct = clamp(((temp - 25) / 60) * 100, 0, 100);
      setGauge('#arcTemp', '#vTemp', pct, temp.toFixed(1) + '\u00b0', temp >= 75);
    }

    const load = (d.cpu && d.cpu.load) || [];
    $('#vLoad').textContent = load.length
      ? load.map((v) => Number(v).toFixed(2)).join('/')
      : '--';
    $('#vFreq').textContent = d.cpu && d.cpu.freq_mhz ? Math.round(d.cpu.freq_mhz) + ' MHz' : '--';

    const mem = d.mem || {};
    if (mem.swap_total) {
      const pct = Math.round((100 * (mem.swap_used || 0)) / mem.swap_total);
      $('#vSwap').textContent = pct + '%';
    } else {
      $('#vSwap').textContent = 'off';
    }
    $('#vTasks').textContent = d.host && d.host.procs_total ? String(d.host.procs_total) : '--';
    $('#loadNote').textContent = (d.cpu && d.cpu.cores ? d.cpu.cores.length : 0) + ' cores \u00b7 ' +
      fmtBytes(mem.total ? mem.used : 0) + ' used';
  }

  function hexAlpha(hex, alpha) {
    const value = String(hex || '').trim().replace('#', '');
    if (value.length !== 6 || /[^0-9a-f]/i.test(value)) return 'rgba(120,120,120,' + alpha + ')';
    const r = parseInt(value.slice(0, 2), 16);
    const g = parseInt(value.slice(2, 4), 16);
    const b = parseInt(value.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  /* Chart ink comes from the theme in CSS, so a theme swap repaints correctly. */
  function palette() {
    const cs = getComputedStyle(document.documentElement);
    const read = (name, fallback) => {
      const value = (cs.getPropertyValue(name) || '').trim();
      return value || fallback;
    };
    const accent = read('--accent', '#bb6c43');
    const quiet = read('--ink-2', '#4f4d46');
    const rule = read('--line-strong', '#c9c5b1');
    return {
      grid: hexAlpha(rule, 0.7),
      mint: accent,
      blue: quiet,
      mintFill: hexAlpha(accent, 0.20),
      blueFill: hexAlpha(quiet, 0.12),
    };
  }

  function fitCanvas(canvas) {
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

  function drawChart(canvas, series, opts) {
    opts = opts || {};
    if (!canvas) return;
    const fit = fitCanvas(canvas);
    if (!fit) return;
    const { ctx, w, h } = fit;
    const p = palette();
    if (w < 8 || h < 8) return;

    const top = 6;
    const bottom = h - 6;
    ctx.lineWidth = 1;
    ctx.strokeStyle = p.grid;
    for (let i = 0; i <= 3; i += 1) {
      const y = Math.round(top + ((bottom - top) * i) / 3) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    let max = opts.min || 1;
    for (const s of series) {
      for (const v of s.values) if (v > max) max = v;
    }
    max *= 1.12;

    const step = w / (POINTS - 1);
    const yOf = (v) => bottom - (bottom - top) * clamp(v / max, 0, 1);

    for (const s of series) {
      const vals = s.values;
      if (vals.length < 2) continue;
      const x0 = w - step * (vals.length - 1);

      const trace = () => {
        ctx.beginPath();
        for (let i = 0; i < vals.length; i += 1) {
          const x = x0 + step * i;
          const y = yOf(vals[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      };

      if (s.area) {
        trace();
        ctx.lineTo(w, bottom);
        ctx.lineTo(x0, bottom);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, top, 0, bottom);
        grad.addColorStop(0, s.area);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grad;
        ctx.fill();
      }

      trace();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();

      const lastX = x0 + step * (vals.length - 1);
      const lastY = yOf(vals[vals.length - 1]);
      ctx.beginPath();
      ctx.arc(lastX, lastY, 2.6, 0, Math.PI * 2);
      ctx.fillStyle = s.color;
      ctx.fill();
    }
  }

  function renderChart() {
    const p = palette();
    const s = state.series;
    const tab = state.chartTab;
    const canvas = $('#chartMain');
    if (!canvas) return;

    let series;
    let now;
    if (tab === 'cpu') {
      series = [{ values: s.cpu, color: p.mint, area: p.mintFill }];
      now = Math.round(s.cpu[s.cpu.length - 1] || 0) + '%';
    } else if (tab === 'ram') {
      series = [{ values: s.ram, color: p.blue, area: p.blueFill }];
      now = Math.round(s.ram[s.ram.length - 1] || 0) + '%';
    } else {
      series = [
        { values: s.rx, color: p.mint, area: p.mintFill },
        { values: s.tx, color: p.blue },
      ];
      now = fmtBps(s.rx[s.rx.length - 1] || 0) + ' \u2193 / ' + fmtBps(s.tx[s.tx.length - 1] || 0) + ' \u2191';
    }
    drawChart(canvas, series, { min: tab === 'net' ? 4096 : 4 });
    $('#chartNow').textContent = now;
  }

  function drawNetChart() {
    const p = palette();
    const s = state.series;
    drawChart($('#chartNet'), [
      { values: s.rx, color: p.mint, area: p.mintFill },
      { values: s.tx, color: p.blue },
    ], { min: 4096 });
  }

  function renderInfo(d) {
    const board = d.board || {};
    const host = d.host || {};
    const mem = d.mem || {};
    const disk = d.disk || {};

    $('#boardChip').textContent = board.model ? String(board.model).replace(/^Arduino\s+/i, '') : 'UNO Q';
    $('#kHost').textContent = host.name || '--';
    $('#kBoard').textContent = board.model || '--';
    $('#kSoc').textContent = board.soc || '--';
    $('#kMcu').textContent = (board.mcu || '--') + (d.mcu && d.mcu.connected ? ' \u00b7 linked' : (state.mode === 'live' ? ' \u00b7 idle' : ''));
    $('#kOs').textContent = (board.os || '--') + (host.arch ? ' \u00b7 ' + host.arch : '');
    $('#kKernel').textContent = host.kernel || '--';
    $('#kIp').textContent = Array.isArray(host.ip) && host.ip.length ? host.ip.join(', ') : '--';
    $('#modeNote').textContent = 'mem ' + fmtBytes(mem.used) + ' / ' + fmtBytes(mem.total);

    const pct = clamp(Number(disk.percent) || 0, 0, 100);
    $('#diskBar').style.width = pct + '%';
    $('#vDisk').textContent = fmtBytes(disk.used) + ' / ' + fmtBytes(disk.total) + ' \u00b7 ' + Math.round(pct) + '%';

    $$('#actions .btn').forEach((btn) => {
      btn.hidden = !state.control;
    });
  }

  function renderCores(d) {
    const host = $('#cores');
    const cores = (d.cpu && Array.isArray(d.cpu.cores)) ? d.cpu.cores : [];
    if (!host) return;

    if (host.children.length !== cores.length) {
      host.replaceChildren();
      cores.forEach(() => {
        const row = document.createElement('div');
        row.className = 'core';
        const label = document.createElement('span');
        label.className = 'core-i';
        const bar = document.createElement('span');
        bar.className = 'bar';
        bar.appendChild(document.createElement('i'));
        const value = document.createElement('b');
        row.append(label, bar, value);
        host.appendChild(row);
      });
    }

    cores.forEach((v, i) => {
      const row = host.children[i];
      if (!row) return;
      row.querySelector('.core-i').textContent = 'cpu' + i;
      row.querySelector('i').style.width = clamp(Number(v) || 0, 0, 100) + '%';
      row.querySelector('b').textContent = Math.round(Number(v) || 0) + '%';
    });

    const freq = d.cpu && d.cpu.freq_mhz ? Math.round(d.cpu.freq_mhz) + ' MHz' : '';
    $('#coreNote').textContent = cores.length ? cores.length + ' threads' + (freq ? ' \u00b7 ' + freq : '') : '--';
  }

  function renderMcu(d) {
    const mcu = d.mcu || {};
    $('#mcuStatus').textContent = mcu.connected
      ? 'linked'
      : state.mode === 'live' ? 'no mcu link' : 'demo';

    if (typeof mcu.matrix === 'string' && mcu.matrix.length === PIXELS && Date.now() - state.lastEditAt > 2500) {
      let same = true;
      for (let i = 0; i < PIXELS; i += 1) {
        const bit = mcu.matrix.charCodeAt(i) === 49 ? 1 : 0;
        if (state.matrix[i] !== bit) {
          state.matrix[i] = bit;
          same = false;
        }
      }
      if (!same) paintMatrix();
    }

    if (typeof mcu.brightness === 'number' && Date.now() - state.lastEditAt > 2500) {
      state.brightness = mcu.brightness;
      $('#mBright').value = String(mcu.brightness);
      $('#mBrightVal').textContent = String(mcu.brightness);
    }

    const box = $('#mcuTelemetry');
    const tele = mcu.telemetry || {};
    const labels = { a0: 'A0', a1: 'A1', a2: 'A2', temp: 'mcu', t: 'ticks' };
    const keys = Object.keys(labels).filter((k) => Object.prototype.hasOwnProperty.call(tele, k));
    box.replaceChildren();
    if (!keys.length) {
      const empty = document.createElement('span');
      empty.className = 'tl';
      empty.textContent = mcu.connected ? 'waiting for frames' : 'no telemetry';
      box.appendChild(empty);
      return;
    }
    keys.forEach((k) => {
      const chip = document.createElement('span');
      chip.className = 'tl';
      chip.append(labels[k] + ' ');
      const value = document.createElement('b');
      value.textContent = String(tele[k]);
      chip.appendChild(value);
      box.appendChild(chip);
    });
  }

  function renderNet(d) {
    const net = d.net || {};
    $('#netRx').textContent = fmtBps(net.rx_bps);
    $('#netTx').textContent = fmtBps(net.tx_bps);
    $('#netIface').textContent = net.iface || '--';
    $('#netTotals').textContent = '\u2193 ' + fmtBytes(net.rx_total) + '   \u2191 ' + fmtBytes(net.tx_total);
    drawNetChart();
  }

  function renderProcs(d) {
    const body = $('#procBody');
    if (!body) return;
    const procs = Array.isArray(d.procs) ? d.procs : [];
    const frag = document.createDocumentFragment();

    procs.forEach((p) => {
      const tr = document.createElement('tr');

      const pid = document.createElement('td');
      pid.className = 'mono';
      pid.textContent = String(p.pid);

      const name = document.createElement('td');
      name.className = 'name';
      const strong = document.createElement('b');
      strong.textContent = String(p.name || '?');
      name.appendChild(strong);

      const cpu = document.createElement('td');
      cpu.className = 'num mono';
      const cpuSpan = document.createElement('span');
      cpuSpan.className = 'pct';
      cpuSpan.textContent = (Number(p.cpu) || 0).toFixed(1) + '%';
      cpu.appendChild(cpuSpan);

      const mem = document.createElement('td');
      mem.className = 'num mono';
      const memSpan = document.createElement('span');
      memSpan.className = 'pct';
      memSpan.textContent = (Number(p.mem) || 0).toFixed(1) + '%';
      mem.appendChild(memSpan);

      const act = document.createElement('td');
      if (state.control && p.pid > 1) {
        const kill = document.createElement('button');
        kill.type = 'button';
        kill.className = 'kill';
        kill.dataset.kill = String(p.pid);
        kill.title = 'Terminate ' + p.name;
        kill.setAttribute('aria-label', 'Terminate process ' + p.name);
        kill.textContent = '\u00d7';
        act.appendChild(kill);
      }

      tr.append(pid, name, cpu, mem, act);
      frag.appendChild(tr);
    });

    body.replaceChildren(frag);
    $('#procNote').textContent = procs.length
      ? procs.length + ' of ' + ((d.host && d.host.procs_total) || procs.length)
      : '--';
  }

  /* ------------------------------------------------------------- log panel */

  async function pollLogs() {
    if (document.hidden) return;
    if (state.mode === 'demo') {
      if (Math.random() < 0.55) {
        const line = DEMO_LOG_POOL[Math.floor(Math.random() * DEMO_LOG_POOL.length)];
        const d = new Date();
        state.logs.push({ t: pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()), level: line.level, msg: line.msg });
        if (state.logs.length > 160) state.logs.shift();
        renderLogs();
      }
      return;
    }
    try {
      const res = await fetch('api/logs?limit=140', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json();
      if (data && Array.isArray(data.lines)) {
        state.logs = data.lines;
        renderLogs();
      }
    } catch (err) {
      /* the panel simply keeps its last contents */
    }
  }

  function renderLogs() {
    const list = $('#logList');
    if (!list) return;
    const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 28;
    const rows = state.logs.filter((l) => (state.logLevel === 'all' ? true : l.level === 'warn' || l.level === 'error'));
    const frag = document.createDocumentFragment();

    rows.slice(-140).forEach((line) => {
      const row = document.createElement('div');
      row.className = 'log-row lvl-' + (line.level || 'info');
      const t = document.createElement('span');
      t.className = 'log-t';
      t.textContent = line.t || '';
      const m = document.createElement('span');
      m.className = 'log-m';
      m.textContent = line.msg || '';
      row.append(t, m);
      frag.appendChild(row);
    });

    if (!rows.length) {
      const row = document.createElement('div');
      row.className = 'log-row';
      const m = document.createElement('span');
      m.className = 'log-m';
      m.textContent = state.mode === 'live' ? 'no log source (run server.py with --log-file)' : 'waiting for entries...';
      row.appendChild(m);
      frag.appendChild(row);
    }

    list.replaceChildren(frag);
    if (atBottom) list.scrollTop = list.scrollHeight;
  }

  /* ---------------------------------------------------------------- matrix */

  function buildMatrix() {
    const host = $('#matrix');
    if (!host) return;
    state.cells = [];
    for (let i = 0; i < PIXELS; i += 1) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'px';
      cell.dataset.i = String(i);
      cell.setAttribute('role', 'gridcell');
      cell.setAttribute('aria-label', 'pixel ' + Math.floor(i / COLS) + ',' + (i % COLS));
      host.appendChild(cell);
      state.cells.push(cell);
    }
    paintMatrix();
  }

  function paintMatrix() {
    for (let i = 0; i < state.cells.length; i += 1) {
      state.cells[i].classList.toggle('on', state.matrix[i] === 1);
    }
  }

  let pushTimer = 0;

  function queuePush() {
    state.lastEditAt = Date.now();
    paintMatrix();
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushMatrix, 130);
  }

  async function pushMatrix() {
    try {
      await fetch('api/mcu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matrix: state.matrix.join(''), brightness: state.brightness }),
      });
    } catch (err) {
      /* offline or preview: the frame just stays local */
    }
  }

  function applyMatrixPattern(kind) {
    if (kind === 'clear') state.matrix.fill(0);
    else if (kind === 'fill') state.matrix.fill(1);
    else if (kind === 'invert') state.matrix = state.matrix.map((v) => (v ? 0 : 1));
    else if (kind === 'wave') {
      state.matrix = state.matrix.map((_, i) => {
        const r = Math.floor(i / COLS);
        const c = i % COLS;
        return (r + c) % 3 === 0 ? 1 : 0;
      });
    }
    queuePush();
    if (kind !== '') toast('matrix: ' + kind);
  }

  /* ------------------------------------------------------------------ misc */

  function toast(message) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove('show'), 1900);
  }

  function tickUptime() {
    const chip = $('#uptimeChip');
    const d = state.last;
    if (!chip) return;
    if (!d || !d.host) {
      chip.textContent = '--:--:--';
      return;
    }
    chip.textContent = fmtUptime((Number(d.host.uptime) || 0) + (Date.now() - state.fetchedAt) / 1000);
  }

  async function sendControl(action, extra) {
    const body = Object.assign({ action: action }, extra || {});
    try {
      const res = await fetch('api/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status);
      toast(action + ': ok');
    } catch (err) {
      toast(action + ' failed: ' + err.message);
    }
  }

  /* Theme, accent and panel visibility live in assets/extras.js, which owns
     the settings sheet and publishes window.Caelix. */

  function bindUI() {
    $('#chartTabs').addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-series]');
      if (!btn) return;
      state.chartTab = btn.dataset.series;
      $$('#chartTabs button').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderChart();
    });

    $('#logFilter').addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-lvl]');
      if (!btn) return;
      state.logLevel = btn.dataset.lvl;
      $$('#logFilter button').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderLogs();
    });

    $('#matrix').addEventListener('click', (event) => {
      const cell = event.target.closest('.px');
      if (!cell) return;
      const i = Number(cell.dataset.i);
      if (!Number.isInteger(i) || i < 0 || i >= PIXELS) return;
      state.matrix[i] = state.matrix[i] ? 0 : 1;
      queuePush();
    });

    $$('[data-matrix]').forEach((btn) => {
      btn.addEventListener('click', () => applyMatrixPattern(btn.dataset.matrix));
    });

    $('#mBright').addEventListener('input', (event) => {
      state.brightness = clamp(Number(event.target.value) || 0, 0, 100);
      $('#mBrightVal').textContent = String(state.brightness);
      state.lastEditAt = Date.now();
      clearTimeout(pushTimer);
      pushTimer = setTimeout(pushMatrix, 200);
    });

    $('#procBody').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-kill]');
      if (!btn) return;
      const pid = Number(btn.dataset.kill);
      if (!Number.isInteger(pid)) return;
      const row = btn.closest('tr');
      const name = row ? row.querySelector('.name').textContent : String(pid);
      if (!window.confirm('Send SIGTERM to ' + name + ' (pid ' + pid + ')?')) return;
      sendControl('kill', { pid: pid });
    });

    $$('#actions .btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.dataset.action;
        if (!window.confirm('Run "' + action + '" on the board?')) return;
        sendControl(action);
      });
    });

    $('#btnFull').addEventListener('click', () => {
      const root = document.documentElement;
      if (!document.fullscreenElement) {
        (root.requestFullscreen ? root.requestFullscreen() : Promise.reject()).catch(() => toast('fullscreen blocked'));
      } else if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const tag = event.target && event.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const key = event.key.toLowerCase();
      if (key === 't') {
        if (window.Caelix && window.Caelix.cycleTheme) window.Caelix.cycleTheme();
      } else if (key === 'f') {
        $('#btnFull').click();
      }
    });

    let resizeTick = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTick);
      resizeTick = setTimeout(() => {
        renderChart();
        drawNetChart();
      }, 120);
    });
  }

  async function loop() {
    if (!document.hidden) await poll();
    setTimeout(loop, state.rate);
  }

  function init() {
    buildMatrix();
    bindUI();
    renderLogs();
    tickUptime();
    loop();
    setInterval(tickUptime, 1000);
    setInterval(pollLogs, LOG_POLL_MS);
    pollLogs();
    window.Caelix.onReady.forEach((hook) => {
      try {
        hook();
      } catch (err) {
        console.warn('caelix: ready hook failed', err);
      }
    });
    window.Caelix.started = true;
  }

  /* Small public surface used by assets/extras.js. */
  window.Caelix = {
    toast: toast,
    onReady: [],
    started: false,
    mode: 'boot',
    onSample: null,
    refreshCharts() {
      renderChart();
      drawNetChart();
    },
    setRate(ms) {
      const value = clamp(Number(ms) || POLL_MS, 500, 20000);
      state.rate = value;
      const el = $('#ftrRate');
      if (el) el.textContent = 'polling every ' + (value / 1000).toFixed(value % 1000 === 0 ? 0 : 1) + ' s';
    },
    cycleTheme: null,
  };

  /* Deferred scripts run before DOMContentLoaded, so waiting for it lets
     extras.js register its ready hook first. */
  if (document.readyState === 'complete') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
})();
