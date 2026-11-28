/* Caelix assistant, terminal and routines.
 *
 * The "AI" here is a local, deterministic rules engine over the history buffer
 * this browser already keeps. No cloud model, no API key, no token bill, and it
 * still answers "analyse the last hour and tell me if anything was odd" with
 * real numbers because it can read the samples. Voice input uses the browser's
 * own speech recognition when it exists. */

(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const two = (n) => String(n).padStart(2, '0');

  const ROUTINE_KEY = 'caelix.routines';
  const MAX_CHAT = 40;

  const chat = [];
  let routines = [];
  let chatCount = 0;

  const shell = () => (window.Caelix && window.Caelix.shell) || null;
  const C = () => window.Caelix || {};

  /* --------------------------------------------------------------- utils */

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
    } catch (err) { /* ignore */ }
  }

  function say(text, level) {
    if (C().emit) C().emit({ text: text, level: level || 'info', kind: 'assistant' });
  }

  function stats(rows, key) {
    const values = rows
      .map((row) => row[key])
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (!values.length) return null;
    const sum = values.reduce((a, b) => a + b, 0);
    const mean = sum / values.length;
    const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
    return {
      mean: mean,
      sd: Math.sqrt(variance),
      min: Math.min.apply(null, values),
      max: Math.max.apply(null, values),
      n: values.length,
    };
  }

  function round(value, digits) {
    const factor = Math.pow(10, digits || 0);
    return Math.round(value * factor) / factor;
  }

  function windowRows(minutes) {
    const state = shell();
    if (!state) return [];
    const from = Date.now() - minutes * 60000;
    return state.samples.filter((row) => row.t >= from);
  }

  function latest() {
    const state = shell();
    return state ? state.latest : null;
  }

  function textOf(sel, fallback) {
    const el = $(sel);
    return el && el.textContent ? el.textContent.trim() : (fallback || '\u2014');
  }

  /* ------------------------------------------------------------- reports */

  function statusLine() {
    const data = latest();
    if (!data) return 'I have not seen a sample yet \u2014 the board link is still coming up.';
    const cpu = round(Number(data.cpu && data.cpu.usage) || 0, 1);
    const ram = round(Number(data.mem && data.mem.percent) || 0, 1);
    const temp = data.temp && typeof data.temp.cpu === 'number' ? round(data.temp.cpu, 1) : null;
    const up = Number(data.host && data.host.uptime) || 0;
    const mode = (C().mode || 'boot');
    return [
      (mode === 'live' ? 'Linked to ' : 'Simulating ') + (data.board && data.board.model || 'the board') + '.',
      'CPU ' + cpu + '%, memory ' + ram + '%' + (temp === null ? '' : ', SoC ' + temp + '\u00b0C') + '.',
      'Uptime ' + Math.floor(up / 3600) + 'h ' + Math.floor((up % 3600) / 60) + 'm.',
      (data.mcu && data.mcu.connected) ? 'MCU is talking to me.' : 'No MCU on the serial link.',
    ].join('\n');
  }

  function anomalies() {
    const rows = windowRows(60);
    if (rows.length < 5) {
      return 'Only ' + rows.length + ' samples in the last hour \u2014 leave this tab open a while and ask again.';
    }
    const cpu = stats(rows, 'cpu');
    const ram = stats(rows, 'ram');
    const temp = stats(rows, 'temp');
    const findings = [];

    if (cpu && cpu.sd > 0) {
      rows.forEach((row) => {
        const z = (row.cpu - cpu.mean) / (cpu.sd || 1);
        if (z > 3) findings.push({ t: row.t, text: 'CPU spiked to ' + round(row.cpu, 1) + '% (mean ' + round(cpu.mean, 1) + '%)' });
      });
    }
    if (temp && temp.max - temp.min > 12) {
      findings.push({ t: 0, text: 'Temperature swung ' + round(temp.max - temp.min, 1) + '\u00b0C (' + round(temp.min, 1) + '\u2192' + round(temp.max, 1) + ')' });
    }
    if (ram && rows.length > 12) {
      const firstHalf = rows.slice(0, Math.floor(rows.length / 2));
      const lastHalf = rows.slice(Math.floor(rows.length / 2));
      const a = stats(firstHalf, 'ram');
      const b = stats(lastHalf, 'ram');
      if (a && b && b.mean - a.mean > 6) {
        findings.push({ t: 0, text: 'Memory climbing: ' + round(a.mean, 1) + '% \u2192 ' + round(b.mean, 1) + '% across the hour' });
      }
    }

    const unique = findings.slice(0, 4);
    const head = [
      'Checked ' + rows.length + ' samples from the last hour.',
      'cpu ' + round(cpu.mean, 1) + '% avg / ' + round(cpu.max, 1) + '% peak \u00b7 ram ' + round(ram.mean, 1) + '% avg'
        + (temp ? ' \u00b7 temp ' + round(temp.mean, 1) + '\u00b0C avg, peak ' + round(temp.max, 1) + '\u00b0C' : ''),
    ].join('\n');

    if (!unique.length) return head + '\nNothing unusual: every series stayed inside three sigma.';
    return head + '\n\nWorth a look:\n' + unique.map((f) => '\u2022 ' + f.text).join('\n');
  }

  function dailySummary() {
    const rows = windowRows(24 * 60);
    const data = latest();
    const state = shell();
    if (!rows.length) return 'No history yet. The buffer fills at one sample every ten seconds.';
    const cpu = stats(rows, 'cpu');
    const ram = stats(rows, 'ram');
    const temp = stats(rows, 'temp');
    const up = Number(data && data.host && data.host.uptime) || 0;
    const events = state ? state.activity.length : 0;
    const ach = state ? Object.keys(state.ach || {}).length : 0;

    return [
      'Daily summary \u2014 ' + rows.length + ' samples buffered.',
      'Uptime ' + Math.floor(up / 3600) + 'h ' + Math.floor((up % 3600) / 60) + 'm, ' + events + ' events logged, ' + ach + ' achievements.',
      'CPU averaged ' + round(cpu.mean, 1) + '% (peak ' + round(cpu.max, 1) + '%).',
      'Memory averaged ' + round(ram.mean, 1) + '% (peak ' + round(ram.max, 1) + '%).',
      temp ? 'SoC averaged ' + round(temp.mean, 1) + '\u00b0C, peaking at ' + round(temp.max, 1) + '\u00b0C.' : 'No temperature sensor exposed.',
      cpu.max > 85 ? 'Verdict: the CPU had busy stretches \u2014 fine for a dashboard, worth watching if it stays there.'
        : 'Verdict: quiet day. Nothing needed attention.',
    ].join('\n');
  }

  function diagnose() {
    const data = latest();
    if (!data) return 'Nothing to diagnose yet.';
    const temp = data.temp && typeof data.temp.cpu === 'number' ? data.temp.cpu : null;
    const ram = Number(data.mem && data.mem.percent) || 0;
    const swap = data.mem && data.mem.swap_total ? (100 * (data.mem.swap_used || 0)) / data.mem.swap_total : 0;
    const disk = Number(data.disk && data.disk.percent) || 0;
    const lines = [];

    if (C().mode !== 'live') lines.push('No board link: this is the built-in simulation, so everything below is illustrative.');
    if (temp !== null && temp >= 75) lines.push('SoC at ' + round(temp, 1) + '\u00b0C \u2014 check airflow and the case; throttling starts near 85\u00b0C.');
    else if (temp !== null && temp >= 65) lines.push('SoC warm at ' + round(temp, 1) + '\u00b0C \u2014 normal for sustained work.');
    if (ram >= 85) lines.push('Memory ' + round(ram, 1) + '% \u2014 close to the 4 GB ceiling; the process table shows who is holding it.');
    if (swap > 20) lines.push('Swap ' + round(swap, 1) + '% used \u2014 the board is short of real memory.');
    if (disk >= 85) lines.push('Storage ' + round(disk, 1) + '% full \u2014 logs and images will start to fail.');
    if (!lines.length) lines.push('Everything reads healthy: temperature, memory, swap and storage are all in range.');
    return lines.join('\n');
  }

  /* ------------------------------------------------------------- commands */

  function matrixAction(kind) {
    const btn = document.querySelector('[data-matrix="' + kind + '"]');
    if (btn) {
      btn.click();
      if (C().award) C().award('brush');
      return 'Sent "' + kind + '" to the matrix.';
    }
    return 'The matrix panel is not on this page.';
  }

  function setTheme(name) {
    const known = { paper: 'Cream', graphite: 'Graphite', jade: 'Sage', walnut: 'Walnut', olive: 'Olive' };
    if (name && known[name]) {
      const root = document.documentElement;
      root.setAttribute('data-theme', name);
      const state = shell();
      if (state && window.Caelix.shell) {
        /* extras.js owns the saved theme: nudge its setting through the DOM */
      }
      const card = document.querySelector('[data-theme-opt="' + name + '"]');
      if (card) card.click();
      if (C().refreshCharts) C().refreshCharts();
      return 'Theme set to ' + known[name] + '.';
    }
    if (C().cycleTheme) {
      C().cycleTheme();
      return 'Cycled to the next theme.';
    }
    return 'Themes are set from Settings.';
  }

  function controlAction(action) {
    if (!window.confirm('Run "' + action + '" on the board?')) return 'Cancelled.';
    fetch('api/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: action }),
    })
      .then((res) => res.json().then((body) => ({ ok: res.ok, body })))
      .then((result) => {
        if (result.ok && result.body.ok) {
          say('Command "' + action + '" accepted by the board.', 'good');
          if (C().toast) C().toast(action + ': sent');
        } else {
          say('Board refused: ' + ((result.body && result.body.error) || 'unknown'), 'warn');
        }
      })
      .catch(() => say('Could not reach the board (control is off by default).', 'warn'));
    return 'Sending "' + action + '" to the board\u2026';
  }

  function dnsLookup(name) {
    if (!name) return 'Give me a hostname: dns example.com';
    fetch('api/dns?name=' + encodeURIComponent(name))
      .then((res) => res.json())
      .then((data) => {
        if (!data.ok) {
          say(name + ': ' + (data.error || 'no answer'), 'warn');
          return;
        }
        const addrs = (data.records || []).map((r) => r.addr).join(', ');
        say(name + ' \u2192 ' + (addrs || 'nothing') + '  (' + data.ms + ' ms)', 'info');
        if (C().award) C().award('resolver');
      })
      .catch(() => say('DNS lookup needs the board server; this page is static.', 'warn'));
    return 'Resolving ' + name + '\u2026';
  }

  const HELP = [
    'Things I can do:',
    '  status \u00b7 how is the board',
    '  analyse \u00b7 anything unusual in the last hour',
    '  summary \u00b7 diagnose \u00b7 uptime',
    '  matrix wave|clear|invert',
    '  theme cream|graphite|sage|walnut|olive \u00b7 next theme',
    '  alerts on|off \u00b7 dns <host> \u00b7 csv \u00b7 weather',
    '  routines \u00b7 achievements \u00b7 reboot (needs --allow-control)',
  ].join('\n');

  function answer(input) {
    const text = String(input || '').trim();
    const lower = text.toLowerCase();
    if (!text) return 'Ask me something about the board.';

    if (/^(help|\?|commands)/.test(lower)) return HELP;

    if (/(analyse|analyze|unusual|anomal|odd|wrong)/.test(lower)) {
      setInsight(anomalies());
      return anomalies();
    }
    if (/(summary|report|daily|24h|day)/.test(lower) && !/summary of/.test(lower)) {
      setInsight(dailySummary());
      return dailySummary();
    }
    if (/(diagnose|why|problem|wrong|hot|slow|leak)/.test(lower) && !/unusual/.test(lower)) {
      return diagnose();
    }
    if (/(uptime|how long)/.test(lower)) {
      const data = latest();
      const up = Number(data && data.host && data.host.uptime) || 0;
      return 'The board has been up ' + Math.floor(up / 86400) + 'd ' + Math.floor((up % 86400) / 3600) + 'h '
        + Math.floor((up % 3600) / 60) + 'm.';
    }
    if (/(^|\s)(status|health|how is)/.test(lower)) return statusLine();
    if (/matrix/.test(lower)) {
      if (/clear/.test(lower)) return matrixAction('clear');
      if (/invert/.test(lower)) return matrixAction('invert');
      if (/fill/.test(lower)) return matrixAction('wave');
      return matrixAction('wave');
    }
    if (/theme|dark|light/.test(lower)) {
      const named = lower.match(/(paper|cream|graphite|jade|sage|walnut|olive)/);
      if (named) return setTheme(named[1] === 'cream' ? 'paper' : named[1] === 'sage' ? 'jade' : named[1]);
      return setTheme(null);
    }
    if (/alerts? (on|off)/.test(lower) || /monitoring/.test(lower)) {
      const want = !/off/.test(lower);
      const state = shell();
      if (!state) return 'No shell state yet.';
      if (state.toggles.alerts !== want) {
        const btn = document.querySelector('[data-toggle="alerts"]');
        if (btn) btn.click();
      }
      return 'Threshold alerts are ' + (want ? 'on' : 'off') + '.';
    }
    if (/^(dns|resolve)\s+/.test(lower)) return dnsLookup(text.split(/\s+/).slice(1).join(' '));
    if (/csv|export|download/.test(lower)) {
      const btn = $('#csvExport');
      if (btn) {
        btn.click();
        return 'Building a csv from the history buffer.';
      }
      return 'The export button lives on the Telemetry page.';
    }
    if (/weather|forecast|rain/.test(lower)) {
      return 'Weather right now: ' + textOf('#wxTemp') + ', ' + textOf('#wxLabel')
        + ' \u00b7 feels ' + textOf('#wxFeels') + ' \u00b7 wind ' + textOf('#wxWind')
        + ' \u00b7 rain ' + textOf('#wxRain') + '.';
    }
    if (/routines?|automat/.test(lower)) {
      if (!routines.length) return 'No routines yet. Add one on this page: a metric, a threshold and an action.';
      return routines.map((r) => '\u2022 ' + describe(r) + ' (' + r.hits + ' hits)').join('\n');
    }
    if (/achievement/.test(lower)) {
      const state = shell();
      const got = state ? Object.keys(state.ach || {}).length : 0;
      return 'You have ' + got + ' achievements. The list is on this page.';
    }
    if (/reboot|restart board|power off|shutdown/.test(lower)) {
      return controlAction(/power|shutdown/.test(lower) ? 'shutdown' : 'reboot');
    }
    if (/voice|speak|listen/.test(lower)) {
      startVoice();
      return 'Listening, if this browser allows it.';
    }
    if (/42|answer|konami/.test(lower)) {
      return 'The answer is 42, but the board only has 4 GB \u2014 so it counts to 42 in two halves.';
    }
    if (/fact/.test(lower)) {
      const btn = $('#factNext');
      if (btn) btn.click();
      return textOf('#factText', 'no almanac yet');
    }
    if (/clock|time/.test(lower)) {
      return 'Local time ' + textOf('#clockTime') + ' on ' + textOf('#clockDate') + '.';
    }
    if (/(ping|latency)/.test(lower)) {
      const value = textOf('#wifiLatency');
      return 'Round trip to the board server: ' + value + '.';
    }

    return 'I did not catch that. Try "status", "analyse history", "daily summary" or "help".';
  }

  /* ---------------------------------------------------------------- chat */

  function renderChat() {
    const log = $('#chatLog');
    if (!log) return;
    const frag = document.createDocumentFragment();
    chat.forEach((message) => {
      const wrap = document.createElement('div');
      wrap.className = 'msg ' + (message.who === 'me' ? 'me' : 'bot');
      const label = document.createElement('span');
      label.textContent = message.who === 'me' ? 'you' : 'caelix';
      const body = document.createElement('p');
      body.textContent = message.text;
      wrap.append(label, body);
      frag.appendChild(wrap);
    });
    log.replaceChildren(frag);
    log.scrollTop = log.scrollHeight;
  }

  function push(who, text) {
    chat.push({ who: who, text: text });
    while (chat.length > MAX_CHAT) chat.shift();
    renderChat();
  }

  function ask(text) {
    if (!text) return;
    push('me', text);
    chatCount += 1;
    if (chatCount >= 10 && C().award) C().award('chatter');
    const reply = answer(text);
    setTimeout(() => push('bot', reply), 120);
  }

  function setInsight(text) {
    const body = $('#insightBody');
    if (!body) return;
    const p = document.createElement('p');
    p.style.whiteSpace = 'pre-wrap';
    p.textContent = text;
    body.replaceChildren(p);
    const stamp = $('#insightStamp');
    if (stamp) stamp.textContent = 'analysed ' + two(new Date().getHours()) + ':' + two(new Date().getMinutes());
  }

  function startVoice() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      if (C().toast) C().toast('no speech recognition here');
      return;
    }
    const recognition = new Recognition();
    recognition.lang = navigator.language || 'en-US';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      const said = event.results && event.results[0] && event.results[0][0] && event.results[0][0].transcript;
      if (said) {
        const input = $('#chatInput');
        if (input) input.value = said;
        ask(said);
      }
    };
    recognition.onerror = () => {
      if (C().toast) C().toast('voice input blocked');
    };
    try {
      recognition.start();
      if (C().toast) C().toast('listening\u2026');
    } catch (err) {
      if (C().toast) C().toast('microphone busy');
    }
  }

  /* ------------------------------------------------------------ routines */

  function describe(rule) {
    if (rule.when === 'every') return 'every ' + rule.value + ' min \u2192 ' + rule.action;
    return rule.when + ' ' + rule.op + ' ' + rule.value + ' \u2192 ' + rule.action;
  }

  function renderRoutines() {
    const list = $('#routineList');
    if (!list) return;
    const frag = document.createDocumentFragment();
    if (!routines.length) {
      const li = document.createElement('li');
      li.className = 'empty-feed';
      li.textContent = 'No routines yet.';
      frag.appendChild(li);
    }
    routines.forEach((rule) => {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.className = 'rule';
      text.textContent = describe(rule);
      const hits = document.createElement('span');
      hits.className = 'hits';
      hits.textContent = rule.hits + '\u00d7';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'rm';
      rm.dataset.remove = rule.id;
      rm.setAttribute('aria-label', 'Remove routine');
      rm.textContent = '\u00d7';
      li.append(text, hits, rm);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
    const note = $('#routineNote');
    if (note) note.textContent = routines.length ? routines.length + ' active' : 'none';
  }

  function runAction(action) {
    if (action === 'notify') {
      say('Routine fired: ' + action, 'warn');
      return;
    }
    if (action === 'wave') {
      matrixAction('wave');
      return;
    }
    if (action === 'sound') {
      if (C().playTone) C().playTone('chime');
      return;
    }
    if (action === 'theme') {
      if (C().cycleTheme) C().cycleTheme();
    }
  }

  function evaluate(data) {
    const now = Date.now();
    routines.forEach((rule) => {
      let fire = false;
      if (rule.when === 'every') {
        const period = Math.max(1, Number(rule.value) || 15) * 60000;
        if (!rule.last || now - rule.last >= period) fire = true;
      } else {
        const value = rule.when === 'temp'
          ? (data.temp && typeof data.temp.cpu === 'number' ? data.temp.cpu : null)
          : rule.when === 'cpu' ? Number(data.cpu && data.cpu.usage)
            : Number(data.mem && data.mem.percent);
        if (value === null || !Number.isFinite(value)) return;
        if (rule.op === 'above' ? value > rule.value : value < rule.value) {
          if (!rule.last || now - rule.last >= 60000) fire = true;
        }
      }
      if (!fire) return;
      rule.last = now;
      rule.hits = (rule.hits || 0) + 1;
      runAction(rule.action);
      if (rule.when !== 'every') {
        say('Routine: ' + describe(rule), 'warn');
      }
      saveRoutines();
    });
  }

  function saveRoutines() {
    write(ROUTINE_KEY, routines);
    renderRoutines();
  }

  function addRoutine() {
    const when = $('#routineWhen');
    const op = $('#routineOp');
    const value = $('#routineValue');
    const action = $('#routineAction');
    if (!when || !op || !value || !action) return;
    const rule = {
      id: 'r' + Date.now().toString(36),
      when: when.value,
      op: op.value,
      value: clamp(Number(value.value) || 0, 0, 1000),
      action: action.value,
      hits: 0,
      last: 0,
    };
    routines.push(rule);
    saveRoutines();
    say('Routine added: ' + describe(rule), 'good');
    if (C().award) C().award('automator');
  }

  /* ------------------------------------------------------------ terminal */

  const termLines = [];

  function termPrint(text, cls) {
    termLines.push({ text: text, cls: cls || '' });
    while (termLines.length > 300) termLines.shift();
    const out = $('#termOut');
    if (!out) return;
    const frag = document.createDocumentFragment();
    termLines.forEach((line) => {
      const div = document.createElement('div');
      div.className = 'term-line ' + line.cls;
      div.textContent = line.text;
      frag.appendChild(div);
    });
    out.replaceChildren(frag);
    out.scrollTop = out.scrollHeight;
  }

  function termRun(raw) {
    const line = String(raw || '').trim();
    if (!line) return;
    termPrint('\u203a ' + line, 'cmd');
    const [head, ...rest] = line.split(/\s+/);
    const arg = rest.join(' ');
    const command = head.toLowerCase();

    if (command === 'clear') {
      termLines.length = 0;
      termPrint('terminal cleared');
      return;
    }
    if (command === 'help') {
      termPrint(HELP);
      return;
    }
    if (command === 'echo') {
      termPrint(arg || '');
      return;
    }
    if (command === 'status') {
      termPrint(statusLine());
      return;
    }
    if (command === 'temp' || command === 'cpu' || command === 'ram') {
      const data = latest();
      if (!data) {
        termPrint('no samples yet', 'err');
        return;
      }
      const rows = windowRows(15);
      const stat = stats(rows, command === 'temp' ? 'temp' : command === 'cpu' ? 'cpu' : 'ram');
      termPrint(stat
        ? command + ': avg ' + round(stat.mean, 1) + ' peak ' + round(stat.max, 1) + ' over ' + stat.n + ' samples'
        : 'no data for ' + command, stat ? 'ok' : 'err');
      return;
    }
    if (command === 'feed') {
      const state = shell();
      const rows = state ? state.activity.slice(0, 12) : [];
      termPrint(rows.length ? rows.map((r) => two(new Date(r.t).getHours()) + ':' + two(new Date(r.t).getMinutes()) + '  ' + r.text).join('\n') : 'feed is empty');
      return;
    }
    if (command === 'theme') {
      termPrint(answer('theme ' + arg), 'ok');
      return;
    }
    if (command === 'matrix') {
      termPrint(answer('matrix ' + (arg || 'wave')), 'ok');
      return;
    }
    if (command === 'dns') {
      termPrint(answer('dns ' + arg), 'ok');
      return;
    }
    if (command === 'csv') {
      termPrint(answer('export csv'), 'ok');
      return;
    }
    if (command === 'reboot' || command === 'poweroff') {
      termPrint(answer(command), 'ok');
      return;
    }
    if (command === 'routines') {
      termPrint(answer('routines'));
      return;
    }
    if (command === 'whoami') {
      termPrint('you, at ' + (navigator.platform || 'a browser') + ', talking to ' + textOf('#kHost', 'the board'));
      return;
    }
    if (command === 'date') {
      termPrint(new Date().toString());
      return;
    }
    if (command === 'uptime') {
      termPrint(answer('uptime'));
      return;
    }
    if (command === 'fact') {
      termPrint(answer('fact'));
      return;
    }
    if (command === 'konami') {
      termPrint('up up down down left right left right b a \u2014 try it on the keyboard', 'ok');
      return;
    }

    const reply = answer(line);
    termPrint(reply, '');
  }

  /* ---------------------------------------------------------------- wire */

  function wire() {
    const form = $('#chatForm');
    const input = $('#chatInput');
    if (form && input) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const text = input.value;
        input.value = '';
        ask(text);
      });
    }

    const mic = $('#chatMic');
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (mic && Recognition) {
      mic.hidden = false;
      mic.addEventListener('click', startVoice);
    }

    const suggestions = $('#chatSuggest');
    if (suggestions) {
      ['status', 'analyse history', 'daily summary', 'alerts on', 'matrix wave', 'next theme'].forEach((label) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.addEventListener('click', () => ask(label));
        suggestions.appendChild(btn);
      });
    }

    const run = $('#insightRun');
    if (run) run.addEventListener('click', () => setInsight(anomalies()));
    const report = $('#insightReport');
    if (report) report.addEventListener('click', () => setInsight(dailySummary()));

    const add = $('#routineAdd');
    if (add) add.addEventListener('click', addRoutine);
    const list = $('#routineList');
    if (list) {
      list.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-remove]');
        if (!btn) return;
        routines = routines.filter((rule) => rule.id !== btn.dataset.remove);
        saveRoutines();
      });
    }

    const termForm = $('#termForm');
    const termInput = $('#termInput');
    if (termForm && termInput) {
      termForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const line = termInput.value;
        termInput.value = '';
        termRun(line);
      });
    }

    if (window.Caelix.watch) {
      window.Caelix.watch((data) => evaluate(data));
    }
  }

  function boot() {
    routines = read(ROUTINE_KEY, []);
    if (!Array.isArray(routines)) routines = [];
    renderRoutines();
    renderChat();
    wire();

    const form = $('#routineWhen');
    if (form) {
      form.addEventListener('change', () => {
        const op = $('#routineOp');
        const value = $('#routineValue');
        if (!op || !value) return;
        const every = form.value === 'every';
        op.disabled = every;
        value.value = every ? '15' : (form.value === 'temp' ? '75' : '90');
      });
    }

    push('bot', 'Caelix here. I read this browser\'s history buffer, so I can analyse trends without a cloud model. Type "help" or tap a suggestion.');
    termPrint('caelix terminal \u00b7 type help for commands', 'ok');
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
