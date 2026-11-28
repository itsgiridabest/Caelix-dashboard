/* Caelix extras - the outside world (weather, wire, markets) and the settings
 * sheet. Everything here runs in the browser: no keys, no proxy, no server
 * round trip, and every payload is cached so a reload is instant and offline
 * still shows the last known values.
 *
 * Depends on window.Caelix from assets/app.js (toast, setRate, refreshCharts,
 * onReady). */

(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const THEMES = ['paper', 'graphite', 'jade', 'walnut', 'olive'];
  const SETTINGS_KEY = 'caelix.settings';
  const CACHE_KEY = 'caelix.cache';

  const WX_POLL = 10 * 60 * 1000;
  const NEWS_POLL = 5 * 60 * 1000;
  const MKT_POLL = 120 * 1000;

  const DEFAULTS = {
    theme: 'paper',
    accent: 'auto',
    unit: 'c',
    source: 'hn',
    rate: 1500,
    panels: { weather: true, news: true, markets: true },
    place: null,
  };

  /* ------------------------------------------------------------- storage */

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* private mode or full quota: the dashboard simply forgets */
    }
  }

  function loadSettings() {
    const saved = readJson(SETTINGS_KEY, {});
    const merged = Object.assign({}, DEFAULTS, saved);
    merged.panels = Object.assign({}, DEFAULTS.panels, saved.panels || {});
    if (THEMES.indexOf(merged.theme) < 0) merged.theme = DEFAULTS.theme;
    if (merged.unit !== 'f') merged.unit = 'c';
    if (merged.source !== 'arduino') merged.source = 'hn';
    if (!merged.place || typeof merged.place.lat !== 'number' || typeof merged.place.lon !== 'number') merged.place = null;
    return merged;
  }

  const store = loadSettings();
  const cache = readJson(CACHE_KEY, {});

  function save() {
    writeJson(SETTINGS_KEY, store);
  }

  function saveCache() {
    writeJson(CACHE_KEY, cache);
  }

  /* --------------------------------------------------------------- format */

  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  function fmtTemp(celsius) {
    const value = Number(celsius);
    if (!Number.isFinite(value)) return '--';
    const shown = store.unit === 'f' ? (value * 9) / 5 + 32 : value;
    return Math.round(shown) + '\u00b0';
  }

  function clockOf(iso) {
    if (typeof iso !== 'string' || iso.length < 16) return '';
    return iso.slice(11, 16);
  }

  function dayLabel(iso, index) {
    if (index === 0) return 'today';
    if (index === 1) return 'tomorrow';
    const date = new Date(String(iso) + 'T12:00:00');
    if (Number.isNaN(date.getTime())) return '+' + index;
    return DAYS[date.getDay()] + ' ' + (date.getMonth() + 1) + '/' + date.getDate();
  }

  function ago(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return '';
    const delta = Math.max(0, Math.floor(Date.now() / 1000 - value));
    if (delta < 3600) return Math.max(1, Math.round(delta / 60)) + 'm ago';
    if (delta < 86400) return Math.round(delta / 3600) + 'h ago';
    return Math.round(delta / 86400) + 'd ago';
  }

  function nowClock() {
    const date = new Date();
    const two = (n) => String(n).padStart(2, '0');
    return two(date.getHours()) + ':' + two(date.getMinutes()) + ':' + two(date.getSeconds());
  }

  function note(text) {
    const el = $('#cityNote');
    if (el) el.textContent = text;
  }

  function setPanelNote(sel, text) {
    const el = $(sel);
    if (el) el.textContent = text;
  }

  /* -------------------------------------------------------------- weather */

  const WMO = {
    0: ['clear', 'clear'],
    1: ['mostly clear', 'clear'],
    2: ['partly cloudy', 'cloud'],
    3: ['overcast', 'cloud'],
    45: ['fog', 'fog'],
    48: ['rime fog', 'fog'],
    51: ['light drizzle', 'rain'],
    53: ['drizzle', 'rain'],
    55: ['heavy drizzle', 'rain'],
    56: ['freezing drizzle', 'rain'],
    57: ['freezing drizzle', 'rain'],
    61: ['light rain', 'rain'],
    63: ['rain', 'rain'],
    65: ['heavy rain', 'rain'],
    66: ['freezing rain', 'rain'],
    67: ['freezing rain', 'rain'],
    71: ['light snow', 'snow'],
    73: ['snow', 'snow'],
    75: ['heavy snow', 'snow'],
    77: ['snow grains', 'snow'],
    80: ['showers', 'rain'],
    81: ['showers', 'rain'],
    82: ['heavy showers', 'rain'],
    85: ['snow showers', 'snow'],
    86: ['snow showers', 'snow'],
    95: ['thunderstorm', 'storm'],
    96: ['storm with hail', 'storm'],
    99: ['storm with hail', 'storm'],
  };

  const GLYPH = {
    clear: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="24" cy="24" r="8"/><path d="M24 5v6M24 37v6M5 24h6M37 24h6M10.6 10.6l4.2 4.2M33.2 33.2l4.2 4.2M37.4 10.6l-4.2 4.2M14.8 33.2l-4.2 4.2"/></svg>',
    cloud: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M14 33h20a7 7 0 0 0 .7-14A10 10 0 0 0 15.3 22 6 6 0 0 0 14 33Z"/></svg>',
    rain: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 29h20a7 7 0 0 0 .7-14A10 10 0 0 0 15.3 18 6 6 0 0 0 14 29Z"/><path d="M18 34l-2 5M25 34l-2 5M32 34l-2 5"/></svg>',
    snow: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 29h20a7 7 0 0 0 .7-14A10 10 0 0 0 15.3 18 6 6 0 0 0 14 29Z"/><path d="M18 35v4M16.3 36l3.4 2M19.7 36l-3.4 2M31 35v4M29.3 36l3.4 2M32.7 36l-3.4 2"/></svg>',
    storm: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 27h20a7 7 0 0 0 .7-14A10 10 0 0 0 15.3 16 6 6 0 0 0 14 27Z"/><path d="M25 31l-5 8h7l-3 6"/></svg>',
    fog: '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 18h32M12 26h24M8 34h32"/></svg>',
  };

  function wmo(code) {
    const hit = WMO[Number(code)];
    return hit ? { kind: hit[1], text: hit[0] } : { kind: 'cloud', text: 'unknown' };
  }

  function moonPhase(date) {
    const synodic = 29.530588853;
    const known = Date.UTC(2000, 0, 6, 18, 14);
    const days = (date.getTime() - known) / 86400000;
    const phase = (((days % synodic) + synodic) % synodic) / synodic;
    const names = ['new moon', 'waxing crescent', 'first quarter', 'waxing gibbous',
      'full moon', 'waning gibbous', 'last quarter', 'waning crescent'];
    return {
      name: names[Math.round(phase * 8) % 8],
      illum: Math.round(((1 - Math.cos(2 * Math.PI * phase)) / 2) * 100),
    };
  }

  function showWeatherEmpty() {
    const body = $('#wxBody');
    const empty = $('#wxEmpty');
    if (body) body.hidden = true;
    if (empty) empty.hidden = false;
    setPanelNote('#wxPlace', 'no location');
  }

  function renderWeather(data) {
    const current = data.current || {};
    const daily = data.daily || {};
    const condition = wmo(current.weather_code);

    const glyph = $('#wxGlyph');
    if (glyph) glyph.innerHTML = GLYPH[condition.kind] || GLYPH.cloud;
    $('#wxTemp').textContent = fmtTemp(current.temperature_2m);
    $('#wxLabel').textContent = condition.text;
    $('#wxFeels').textContent = fmtTemp(current.apparent_temperature);
    $('#wxWind').textContent = Math.round(Number(current.wind_speed_10m) || 0) + ' km/h';
    $('#wxHum').textContent = Math.round(Number(current.relative_humidity_2m) || 0) + '%';

    const rain = (daily.precipitation_probability_max || [])[0];
    $('#wxRain').textContent = Number.isFinite(Number(rain)) ? Math.round(rain) + '%' : '--';

    const days = $('#wxDays');
    const high = daily.temperature_2m_max || [];
    const low = daily.temperature_2m_min || [];
    const codes = daily.weather_code || [];
    const dates = daily.time || [];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 3; i += 1) {
      if (high[i] === undefined) break;
      const cell = document.createElement('div');
      cell.className = 'wx-day';
      const label = document.createElement('span');
      label.textContent = dayLabel(dates[i], i);
      const range = document.createElement('b');
      range.textContent = fmtTemp(high[i]) + ' / ' + fmtTemp(low[i]);
      const kind = document.createElement('i');
      kind.textContent = wmo(codes[i]).text;
      cell.append(label, range, kind);
      frag.appendChild(cell);
    }
    days.replaceChildren(frag);

    const rise = clockOf((daily.sunrise || [])[0]);
    const set = clockOf((daily.sunset || [])[0]);
    $('#wxSun').textContent = rise && set ? 'sun ' + rise + '\u2013' + set : 'sun --';
    const moon = moonPhase(new Date());
    $('#wxMoon').textContent = moon.name + ' ' + moon.illum + '%';

    if (store.place) setPanelNote('#wxPlace', store.place.name);
    $('#wxBody').hidden = false;
    $('#wxEmpty').hidden = true;
  }

  async function refreshWeather(force) {
    if (!store.panels.weather) return;
    if (!store.place) {
      showWeatherEmpty();
      return;
    }
    if (!force && cache.wx && Date.now() - cache.wx.at < WX_POLL) {
      renderWeather(cache.wx.data);
      return;
    }
    const url = 'https://api.open-meteo.com/v1/forecast'
      + '?latitude=' + store.place.lat
      + '&longitude=' + store.place.lon
      + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m'
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max'
      + '&timezone=auto&forecast_days=4&wind_speed_unit=kmh';
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      cache.wx = { at: Date.now(), data: data };
      saveCache();
      renderWeather(data);
    } catch (err) {
      if (cache.wx) {
        renderWeather(cache.wx.data);
        setPanelNote('#wxPlace', (store.place.name || 'weather') + ' \u00b7 offline');
      } else {
        setPanelNote('#wxPlace', 'offline');
      }
    }
  }

  /* ----------------------------------------------------------------- wire */

  function mapHackerNews(payload) {
    const hits = Array.isArray(payload && payload.hits) ? payload.hits : [];
    return hits.filter((hit) => hit && hit.title).slice(0, 8).map((hit) => ({
      title: hit.title,
      url: hit.url || ('https://news.ycombinator.com/item?id=' + hit.objectID),
      meta: [(hit.points || 0) + ' points', (hit.num_comments || 0) + ' comments', ago(hit.created_at_i)]
        .filter(Boolean).join(' \u00b7 '),
    }));
  }

  function mapArduino(payload) {
    const commits = Array.isArray(payload) ? payload : [];
    return commits.slice(0, 7).map((commit) => {
      const message = String((commit.commit && commit.commit.message) || '').split('\n')[0];
      const author = (commit.commit && commit.commit.author) || {};
      const when = author.date ? Date.parse(author.date) / 1000 : 0;
      return {
        title: message || '(no message)',
        url: commit.html_url || 'https://github.com/arduino/arduino-ide',
        meta: [String(commit.sha || '').slice(0, 7), author.name, ago(when)].filter(Boolean).join(' \u00b7 '),
      };
    });
  }

  function renderNews(items) {
    const list = $('#newsList');
    const frag = document.createDocumentFragment();
    items.forEach((item) => {
      const li = document.createElement('li');
      const link = document.createElement('a');
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = item.title;
      const meta = document.createElement('span');
      meta.className = 'news-meta';
      meta.textContent = item.meta;
      li.append(link, meta);
      frag.appendChild(li);
    });
    if (!items.length) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.className = 'news-meta';
      span.textContent = 'nothing came back';
      li.appendChild(span);
      frag.appendChild(li);
    }
    list.replaceChildren(frag);
    setPanelNote('#newsStamp', items.length ? 'updated ' + nowClock() : '--');
  }

  async function refreshNews(force) {
    if (!store.panels.news) return;
    const source = store.source;
    setPanelNote('#newsSource', source === 'hn' ? 'hacker news' : 'arduino commits');

    if (!force && cache.news && cache.news.source === source && Date.now() - cache.news.at < NEWS_POLL) {
      renderNews(cache.news.data);
      return;
    }
    const url = source === 'hn'
      ? 'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=8'
      : 'https://api.github.com/repos/arduino/arduino-ide/commits?per_page=7';
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const raw = await res.json();
      const items = source === 'hn' ? mapHackerNews(raw) : mapArduino(raw);
      cache.news = { at: Date.now(), source: source, data: items };
      saveCache();
      renderNews(items);
    } catch (err) {
      if (cache.news && cache.news.source === source) {
        renderNews(cache.news.data);
        setPanelNote('#newsStamp', 'offline \u00b7 cached');
      } else {
        setPanelNote('#newsStamp', 'offline');
        setPanelNote('#newsSource', 'unreachable');
      }
    }
  }

  /* -------------------------------------------------------------- markets */

  const COINS = { bitcoin: 'btc', ethereum: 'eth', solana: 'sol' };

  function money(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '--';
    const digits = number >= 1000 ? 0 : 2;
    return '$' + number.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function renderMarkets(payload) {
    const list = $('#mktsList');
    const frag = document.createDocumentFragment();
    Object.keys(COINS).forEach((id) => {
      const row = payload && payload[id];
      if (!row) return;
      const line = document.createElement('div');
      line.className = 'mkt';
      const symbol = document.createElement('span');
      symbol.textContent = COINS[id];
      const price = document.createElement('b');
      price.textContent = money(row.usd);
      const change = document.createElement('i');
      const delta = Number(row.usd_24h_change);
      if (Number.isFinite(delta)) {
        change.textContent = (delta >= 0 ? '+' : '') + delta.toFixed(1) + '%';
        change.className = delta >= 0 ? 'up' : 'down';
      } else {
        change.textContent = '--';
      }
      line.append(symbol, price, change);
      frag.appendChild(line);
    });
    if (!frag.childNodes.length) {
      const line = document.createElement('div');
      line.className = 'mkt';
      const span = document.createElement('span');
      span.textContent = 'no quotes';
      line.appendChild(span);
      frag.appendChild(line);
    }
    list.replaceChildren(frag);
    setPanelNote('#mktsStamp', 'updated ' + nowClock());
  }

  async function refreshMarkets(force) {
    if (!store.panels.markets) return;
    if (!force && cache.mk && Date.now() - cache.mk.at < MKT_POLL) {
      renderMarkets(cache.mk.data);
      return;
    }
    const url = 'https://api.coingecko.com/api/v3/simple/price'
      + '?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true';
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      cache.mk = { at: Date.now(), data: data };
      saveCache();
      renderMarkets(data);
    } catch (err) {
      if (cache.mk) {
        renderMarkets(cache.mk.data);
        setPanelNote('#mktsStamp', 'offline \u00b7 cached');
      } else {
        setPanelNote('#mktsStamp', 'unavailable');
      }
    }
  }

  /* ------------------------------------------------------------- settings */

  function applyTheme() {
    const root = document.documentElement;
    root.setAttribute('data-theme', store.theme);
    if (store.accent && store.accent !== 'auto') {
      root.style.setProperty('--accent', store.accent);
      root.style.setProperty('--on-accent', '#fbf7ec');
    } else {
      root.style.removeProperty('--accent');
      root.style.removeProperty('--on-accent');
    }

    const cs = getComputedStyle(root);
    const bg = (cs.getPropertyValue('--bg') || '').trim();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && bg) meta.setAttribute('content', bg);

    const name = (cs.getPropertyValue('--theme-name') || '').replace(/"/g, '').trim();
    const label = $('#ftrTheme');
    if (label) label.textContent = (name || store.theme).toLowerCase();

    if (window.Caelix && window.Caelix.refreshCharts) window.Caelix.refreshCharts();
  }

  function reflectTheme() {
    $$('#themeGrid [data-theme-opt]').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.themeOpt === store.theme ? 'true' : 'false');
    });
  }

  function reflectAccent() {
    $$('#accentRow [data-accent]').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.accent === store.accent ? 'true' : 'false');
    });
  }

  function reflectChoice(sel, attr, value) {
    $$(sel + ' [data-' + attr + ']').forEach((btn) => {
      const on = btn.dataset[attr] === String(value);
      btn.classList.toggle('on', on);
      if (attr !== 'panel') btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function applyPanels() {
    const map = { weather: '#pWeather', news: '#pNews', markets: '#pMarkets' };
    Object.keys(map).forEach((key) => {
      const panel = $(map[key]);
      if (panel) panel.hidden = !store.panels[key];
    });
  }

  function reflectPanels() {
    $$('[data-panel]').forEach((btn) => {
      btn.setAttribute('aria-checked', store.panels[btn.dataset.panel] ? 'true' : 'false');
    });
  }

  function placeNote() {
    if (!store.place) {
      note('No location set.');
      return;
    }
    const label = store.place.name || 'My location';
    note(label + ' \u00b7 ' + store.place.lat.toFixed(2) + ', ' + store.place.lon.toFixed(2));
  }

  function applyAll() {
    applyTheme();
    reflectTheme();
    reflectAccent();
    reflectChoice('#unitSeg', 'unit', store.unit);
    reflectChoice('#newsSeg', 'source', store.source);
    reflectChoice('#rateSeg', 'rate', store.rate);
    reflectPanels();
    applyPanels();
    if (window.Caelix && window.Caelix.setRate) window.Caelix.setRate(store.rate);
    placeNote();
  }

  function openSheet() {
    const sheet = $('#settingsSheet');
    const backdrop = $('#settingsBackdrop');
    if (!sheet || !backdrop) return;
    backdrop.hidden = false;
    sheet.hidden = false;
    const close = $('#settingsClose');
    if (close) close.focus({ preventScroll: true });
  }

  function closeSheet() {
    const sheet = $('#settingsSheet');
    const backdrop = $('#settingsBackdrop');
    if (sheet) sheet.hidden = true;
    if (backdrop) backdrop.hidden = true;
  }

  function findCity(query) {
    const term = String(query || '').trim();
    if (!term) {
      note('Type a city name first.');
      return;
    }
    note('Looking up ' + term + '\u2026');
    const url = 'https://geocoding-api.open-meteo.com/v1/search?name='
      + encodeURIComponent(term) + '&count=1&language=en&format=json';
    fetch(url, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then((data) => {
        const hit = (data && data.results && data.results[0]) || null;
        if (!hit) {
          note('No match for "' + term + '".');
          return;
        }
        store.place = {
          name: hit.name + (hit.country_code ? ', ' + hit.country_code : ''),
          lat: hit.latitude,
          lon: hit.longitude,
        };
        save();
        placeNote();
        refreshWeather(true);
      })
      .catch((err) => note('Lookup failed: ' + err.message));
  }

  function detectLocation() {
    if (!navigator.geolocation) {
      note('This browser has no geolocation.');
      return;
    }
    note('Asking the browser\u2026');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        store.place = {
          name: 'My location',
          lat: Number(position.coords.latitude.toFixed(4)),
          lon: Number(position.coords.longitude.toFixed(4)),
        };
        save();
        placeNote();
        refreshWeather(true);
      },
      (err) => note('Refused: ' + err.message),
      { timeout: 12000, maximumAge: 600000 }
    );
  }

  function wireSettings() {
    const openBtn = $('#settingsBtn');
    if (openBtn) openBtn.addEventListener('click', openSheet);
    const closeBtn = $('#settingsClose');
    if (closeBtn) closeBtn.addEventListener('click', closeSheet);
    const backdrop = $('#settingsBackdrop');
    if (backdrop) backdrop.addEventListener('click', closeSheet);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeSheet();
    });

    const grid = $('#themeGrid');
    if (grid) {
      grid.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-theme-opt]');
        if (!btn) return;
        store.theme = btn.dataset.themeOpt;
        save();
        applyTheme();
        reflectTheme();
      });
    }

    const accents = $('#accentRow');
    if (accents) {
      accents.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-accent]');
        if (!btn) return;
        store.accent = btn.dataset.accent;
        save();
        applyTheme();
        reflectAccent();
      });
    }

    const units = $('#unitSeg');
    if (units) {
      units.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-unit]');
        if (!btn) return;
        store.unit = btn.dataset.unit;
        save();
        reflectChoice('#unitSeg', 'unit', store.unit);
        if (cache.wx) renderWeather(cache.wx.data);
      });
    }

    $$('[data-panel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.panel;
        store.panels[key] = !store.panels[key];
        save();
        reflectPanels();
        applyPanels();
        if (store.panels.weather) refreshWeather(false);
        if (store.panels.news) refreshNews(false);
        if (store.panels.markets) refreshMarkets(false);
      });
    });

    const newsSeg = $('#newsSeg');
    if (newsSeg) {
      newsSeg.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-source]');
        if (!btn) return;
        store.source = btn.dataset.source;
        save();
        reflectChoice('#newsSeg', 'source', store.source);
        refreshNews(true);
      });
    }

    const rateSeg = $('#rateSeg');
    if (rateSeg) {
      rateSeg.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-rate]');
        if (!btn) return;
        store.rate = Number(btn.dataset.rate) || 1500;
        save();
        reflectChoice('#rateSeg', 'rate', store.rate);
        if (window.Caelix && window.Caelix.setRate) window.Caelix.setRate(store.rate);
      });
    }

    const find = $('#cityFind');
    const input = $('#cityInput');
    if (find) {
      find.addEventListener('click', () => findCity(input ? input.value : ''));
    }
    if (input) {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          findCity(input.value);
        }
      });
    }

    const detect = $('#cityDetect');
    if (detect) detect.addEventListener('click', detectLocation);

    const locate = $('#wxLocate');
    if (locate) {
      locate.addEventListener('click', () => {
        if (location.hash !== '#/settings') location.hash = '#/settings';
        detectLocation();
      });
    }

    const reset = $('#settingsReset');
    if (reset) {
      reset.addEventListener('click', () => {
        if (!window.confirm('Reset themes, units and location on this browser?')) return;
        try {
          localStorage.removeItem(SETTINGS_KEY);
          localStorage.removeItem(CACHE_KEY);
        } catch (err) { /* nothing to do */ }
        window.location.reload();
      });
    }

    const newsRefresh = $('#newsRefresh');
    if (newsRefresh) {
      newsRefresh.addEventListener('click', () => refreshNews(true));
    }
  }

  /* ----------------------------------------------------------------- init */

  function boot() {
    wireSettings();
    applyAll();
    refreshWeather(false);
    refreshNews(false);
    refreshMarkets(false);

    setInterval(() => {
      if (!document.hidden) refreshWeather(false);
    }, WX_POLL);
    setInterval(() => {
      if (!document.hidden) refreshNews(false);
    }, NEWS_POLL);
    setInterval(() => {
      if (!document.hidden) refreshMarkets(false);
    }, MKT_POLL);

    if (window.Caelix) {
      window.Caelix.cycleTheme = () => {
        const at = THEMES.indexOf(store.theme);
        store.theme = THEMES[(at + 1) % THEMES.length];
        save();
        applyTheme();
        reflectTheme();
      };
    }

    if (store.place) {
      note((store.place.name || 'My location') + ' \u00b7 ' + store.place.lat.toFixed(2) + ', ' + store.place.lon.toFixed(2));
    }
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
