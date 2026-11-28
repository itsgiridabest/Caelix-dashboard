/* Caelix world - the board's surroundings: neighbours, radio, sockets, DNS,
 * NASA's picture of the day, the ISS, GitHub activity, a radio, an almanac and
 * the WebAudio soundboard.
 *
 * Public data only, no keys (NASA's DEMO_KEY is the documented public key), and
 * every panel folds down to "offline" instead of breaking the page. */

(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const two = (n) => String(n).padStart(2, '0');

  const state = {
    net: null,
    knownDevices: {},
    iss: null,
    apodDay: '',
    audio: null,
    factIndex: 0,
  };

  const C = () => window.Caelix || {};
  const shell = () => (window.Caelix && window.Caelix.shell) || null;

  function emit(text, level) {
    if (C().emit) C().emit({ text: text, level: level || 'info', kind: 'world' });
  }

  function toast(text) {
    if (C().toast) C().toast(text);
  }

  function setNote(sel, text) {
    const el = $(sel);
    if (el) el.textContent = text;
  }

  function ago(iso) {
    const when = new Date(iso).getTime();
    if (!Number.isFinite(when)) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - when) / 1000));
    if (seconds < 3600) return Math.max(1, Math.round(seconds / 60)) + 'm ago';
    if (seconds < 86400) return Math.round(seconds / 3600) + 'h ago';
    return Math.round(seconds / 86400) + 'd ago';
  }

  /* -------------------------------------------------------------- sound */

  function audioContext() {
    if (!state.audio) {
      const Klass = window.AudioContext || window.webkitAudioContext;
      if (!Klass) return null;
      state.audio = new Klass();
    }
    return state.audio;
  }

  function playTone(name) {
    const audio = audioContext();
    if (!audio) return;
    if (audio.state === 'suspended') audio.resume();
    const table = {
      tick: { type: 'square', from: 1200, to: 900, dur: 0.05, gain: 0.05 },
      chime: { type: 'sine', from: 880, to: 1320, dur: 0.42, gain: 0.13 },
      chirp: { type: 'triangle', from: 600, to: 1800, dur: 0.18, gain: 0.08 },
      buzz: { type: 'sawtooth', from: 150, to: 100, dur: 0.30, gain: 0.10 },
    };
    const spec = table[name] || table.tick;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = spec.type;
    osc.frequency.setValueAtTime(spec.from, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, spec.to), now + spec.dur);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(spec.gain, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + spec.dur);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(now);
    osc.stop(now + spec.dur + 0.03);
  }

  /* --------------------------------------------------------------- cyber */

  function renderNet(data) {
    const body = $('#devBody');
    const devices = Array.isArray(data.devices) ? data.devices : [];
    if (body) {
      const frag = document.createDocumentFragment();
      if (!devices.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4;
        td.textContent = 'arp table empty';
        td.style.color = 'var(--muted)';
        tr.appendChild(td);
        frag.appendChild(tr);
      }
      devices.forEach((device) => {
        const tr = document.createElement('tr');
        const ip = document.createElement('td');
        ip.className = 'mono';
        ip.textContent = device.ip;
        const mac = document.createElement('td');
        mac.className = 'mono';
        mac.textContent = device.mac;
        const iface = document.createElement('td');
        iface.className = 'mono';
        iface.textContent = device.iface;
        const fresh = document.createElement('td');
        fresh.className = 'mono';
        fresh.textContent = state.knownDevices[device.mac] ? 'known' : 'new';
        tr.append(ip, mac, iface, fresh);
        frag.appendChild(tr);
      });
      body.replaceChildren(frag);
    }

    devices.forEach((device) => {
      if (state.knownDevices[device.mac]) return;
      state.knownDevices[device.mac] = true;
      if (Object.keys(state.knownDevices).length > 1) {
        emit('neighbour appeared: ' + device.ip + ' (' + device.mac + ')', 'warn');
      }
    });

    setNote('#devNote', devices.length + ' in arp');

    const radio = Array.isArray(data.wireless) && data.wireless.length ? data.wireless[0] : null;
    if (radio) {
      setNote('#wifiIface', radio.iface);
      setNote('#wifiSignal', Math.round(radio.level) + ' dBm');
      const quality = Math.max(0, Math.min(100, Math.round((radio.quality / 70) * 100)));
      setNote('#wifiQuality', quality + '%');
      const bar = $('#wifiBar');
      if (bar) bar.style.width = quality + '%';
      if (quality < 40) emit('wifi quality dropped to ' + quality + '%', 'warn');
    } else {
      setNote('#wifiIface', 'no wireless iface');
      setNote('#wifiSignal', '\u2014');
      setNote('#wifiQuality', '\u2014');
    }

    const sockets = data.sockets || {};
    setNote('#sockListen', String(sockets.listen || 0));
    setNote('#sockEstab', String(sockets.established || 0));
    setNote('#sockWait', String(sockets.time_wait || 0));
    setNote('#sockArp', devices.length + ' entries');
    setNote('#sockNote', 'live');

    const tcp = data.tcp || {};
    if (tcp.out) {
      const pct = (100 * (tcp.retrans || 0)) / tcp.out;
      setNote('#wifiRetrans', pct.toFixed(2) + '%');
      if (pct > 2) emit('tcp retransmission rate at ' + pct.toFixed(2) + '%', 'warn');
    } else {
      setNote('#wifiRetrans', '\u2014');
    }
  }

  async function refreshNet() {
    try {
      const res = await fetch('api/net', { cache: 'no-store' });
      if (!res.ok) throw new Error('http ' + res.status);
      const data = await res.json();
      state.net = data;
      renderNet(data);
    } catch (err) {
      setNote('#devNote', 'no board server');
      setNote('#sockNote', 'offline');
    }
  }

  function wireDns() {
    const form = $('#dnsForm');
    const input = $('#dnsInput');
    if (!form || !input) return;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      setNote('#dnsStamp', 'resolving\u2026');
      fetch('api/dns?name=' + encodeURIComponent(name))
        .then((res) => res.json())
        .then((data) => {
          const out = $('#dnsOut');
          const frag = document.createDocumentFragment();
          const add = (key, value) => {
            const row = document.createElement('div');
            const dt = document.createElement('dt');
            dt.textContent = key;
            const dd = document.createElement('dd');
            dd.textContent = value;
            row.append(dt, dd);
            frag.appendChild(row);
          };
          if (data.ok) {
            add('host', data.name);
            add('time', data.ms + ' ms');
            (data.records || []).forEach((record) => add(record.family, record.addr));
            setNote('#dnsStamp', 'ok');
            if (C().award) C().award('resolver');
            emit('dns lookup: ' + data.name + ' \u2192 ' + ((data.records || [])[0] || {}).addr, 'info');
          } else {
            add('error', data.error || 'no answer');
            setNote('#dnsStamp', 'failed');
          }
          if (out) out.replaceChildren(frag);
        })
        .catch(() => {
          setNote('#dnsStamp', 'offline');
          toast('dns needs the board server');
        });
    });
  }

  /* ----------------------------------------------------------- telescope */

  async function refreshApod() {
    const box = $('#apodBox');
    if (!box) return;
    const today = new Date().toISOString().slice(0, 10);
    if (state.apodDay === today) return;

    try {
      const res = await fetch('https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY&thumbs=true');
      if (!res.ok) throw new Error('http ' + res.status);
      const data = await res.json();
      state.apodDay = today;
      const frag = document.createDocumentFragment();
      const title = document.createElement('a');
      title.className = 'news-title';
      title.href = 'https://apod.nasa.gov/apod/astropix.html';
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
      title.textContent = data.title || 'Astronomy picture of the day';
      const media = data.media_type === 'video'
        ? (data.thumbnail_url || '')
        : data.url;
      if (media) {
        const img = document.createElement('img');
        img.src = media;
        img.alt = data.title || 'Astronomy picture of the day';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        frag.appendChild(img);
      }
      const caption = document.createElement('p');
      caption.className = 'apod-text';
      caption.textContent = String(data.explanation || '').slice(0, 260) + '\u2026';
      const link = document.createElement('p');
      link.className = 'set-note';
      link.textContent = data.copyright ? '\u00a9 ' + data.copyright : 'public domain';
      frag.append(title, caption, link);
      box.replaceChildren(frag);
      setNote('#apodDate', data.date || today);
    } catch (err) {
      box.replaceChildren(Object.assign(document.createElement('p'), {
        className: 'set-note',
        textContent: 'NASA did not answer (DEMO_KEY is rate limited). Try again later.',
      }));
      setNote('#apodDate', 'offline');
    }
  }

  /* ----------------------------------------------------------------- iss */

  function drawIss() {
    const canvas = $('#issMap');
    if (!canvas || !state.iss) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const rule = getComputedStyle(document.documentElement).getPropertyValue('--line-strong').trim() || '#c9c5b1';
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#bb6c43';

    ctx.strokeStyle = rule;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1;
    for (let lon = 0; lon <= 360; lon += 30) {
      const x = Math.round((lon / 360) * w) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let lat = 0; lat <= 180; lat += 30) {
      const y = Math.round((lat / 180) * h) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.moveTo(0, Math.round((90 / 180) * h) + 0.5);
    ctx.lineTo(w, Math.round((90 / 180) * h) + 0.5);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const x = ((state.iss.longitude + 180) / 360) * w;
    const y = ((90 - state.iss.latitude) / 180) * h;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.3;
    ctx.beginPath();
    ctx.arc(x, y, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  async function refreshIss() {
    try {
      const res = await fetch('https://api.wheretheiss.at/v1/satellites/25544');
      if (!res.ok) throw new Error('http ' + res.status);
      const data = await res.json();
      state.iss = data;
      setNote('#issLat', Number(data.latitude).toFixed(2));
      setNote('#issLon', Number(data.longitude).toFixed(2));
      setNote('#issAlt', Math.round(Number(data.altitude)) + ' km');
      setNote('#issVel', Math.round(Number(data.velocity)).toLocaleString('en-US') + ' km/h');
      setNote('#issStamp', data.visibility || 'tracking');
      drawIss();
    } catch (err) {
      setNote('#issStamp', 'offline');
    }
  }

  /* -------------------------------------------------------------- github */

  async function refreshGithub() {
    const user = shell() ? shell().gh : '';
    const list = $('#ghList');
    if (!list) return;
    if (!user) {
      setNote('#ghNote', 'set a user in settings');
      const li = document.createElement('li');
      li.className = 'empty-feed';
      li.textContent = 'No GitHub user yet.';
      list.replaceChildren(li);
      return;
    }
    setNote('#ghNote', user);
    try {
      const res = await fetch('https://api.github.com/users/' + encodeURIComponent(user) + '/events/public?per_page=12', {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) throw new Error('http ' + res.status);
      const events = await res.json();
      const frag = document.createDocumentFragment();
      if (!Array.isArray(events) || !events.length) {
        const li = document.createElement('li');
        li.className = 'empty-feed';
        li.textContent = 'No public activity.';
        frag.appendChild(li);
      }
      (events || []).slice(0, 12).forEach((event) => {
        const li = document.createElement('li');
        const time = document.createElement('time');
        time.textContent = two(new Date(event.created_at).getHours()) + ':' + two(new Date(event.created_at).getMinutes());
        const text = document.createElement('span');
        text.className = 'ev';
        const kind = String(event.type || '').replace(/Event$/, '');
        text.textContent = kind + ' \u00b7 ' + (event.repo ? event.repo.name : '') + ' \u00b7 ' + ago(event.created_at);
        li.append(time, text);
        frag.appendChild(li);
      });
      list.replaceChildren(frag);
    } catch (err) {
      setNote('#ghNote', 'github unreachable');
    }
  }

  /* ---------------------------------------------------------------- radio */

  function wireRadio() {
    const audio = $('#radioAudio');
    if (!audio) return;
    $$('[data-stream]').forEach((btn) => {
      btn.addEventListener('click', () => {
        audio.src = btn.dataset.stream;
        audio.play()
          .then(() => setNote('#radioNote', 'playing'))
          .catch(() => {
            setNote('#radioNote', 'blocked');
            toast('tap play again to allow audio');
          });
      });
    });
    const stop = $('#radioStop');
    if (stop) {
      stop.addEventListener('click', () => {
        audio.pause();
        audio.removeAttribute('src');
        setNote('#radioNote', 'stopped');
      });
    }
    audio.addEventListener('error', () => setNote('#radioNote', 'stream error'));
  }

  /* -------------------------------------------------------------- almanac */

  const FACTS = [
    'The UNO Q pairs a quad-core Cortex-A53 with an STM32U585, wired together over a serial bridge.',
    'A 13x8 matrix holds 104 pixels; one byte per pixel is 104 bytes per frame.',
    'I2C was created by Philips in 1982 so chips inside a television could share two wires.',
    'The first Arduino board in 2005 used an ATmega8 and was built in Ivrea, Italy.',
    'At 115200 baud each byte costs a start and a stop bit, so real throughput is about 11.5 kB/s.',
    'The ISS orbits every 92 minutes at 7.66 km/s - roughly sixteen sunrises a day.',
    'ARM SoCs usually begin thermal throttling between 80 and 85 degrees at the junction.',
    '/proc is not a disk: the kernel fabricates those files each time you read them.',
    '/proc/net/arp is the neighbour table, which makes it a free network inventory.',
    'The Apollo Guidance Computer had about 4 kB of RAM. This dashboard keeps more samples than that.',
    'Wi-Fi RSSI below -70 dBm is where video calls start to stutter.',
    'Li-ion cells typically lose around 20 percent of capacity after 500 full cycles.',
    'Four gigabytes holds roughly half an hour of 1080p video, or a year of one-per-minute sensor readings.',
    'A Cortex-A53 at 2 GHz retires up to two instructions per cycle, strictly in order.',
  ];

  function showFact() {
    const el = $('#factText');
    if (!el) return;
    el.textContent = FACTS[state.factIndex % FACTS.length];
    state.factIndex += 1;
  }

  /* ---------------------------------------------------------------- wire */

  function refreshAll() {
    refreshApod();
    refreshIss();
    refreshGithub();
    refreshNet();
    showFact();
  }

  function boot() {
    window.CaelixWorld = {
      refreshNet: refreshNet,
      refreshAll: refreshAll,
      refreshGithub: refreshGithub,
      redraw: () => {
        if (state.iss) drawIss();
      },
    };
    if (C().playTone === undefined) C().playTone = playTone;
    else window.Caelix.playTone = playTone;

    wireDns();
    wireRadio();

    $$('[data-tone]').forEach((btn) => {
      btn.addEventListener('click', () => playTone(btn.dataset.tone));
    });

    const factNext = $('#factNext');
    if (factNext) factNext.addEventListener('click', showFact);
    showFact();

    setInterval(() => {
      if (document.hidden) return;
      if (document.body.dataset.page === 'integrations') {
        refreshIss();
        showFact();
      }
      if (document.body.dataset.page === 'cyber') refreshNet();
    }, 30000);

    setInterval(() => {
      if (!document.hidden && document.body.dataset.page === 'cyber') drawIss();
    }, 1000);

    window.addEventListener('resize', () => {
      if (state.iss) drawIss();
    });

    if (document.body.dataset.page === 'integrations') refreshAll();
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
