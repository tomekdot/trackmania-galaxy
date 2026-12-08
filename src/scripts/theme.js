/* ── Time-of-day theme engine ─────────────────────────────────────────────
   Hand-synced with the portfolio (tomekdot.github.io). Both sites read and
   write the same localStorage key, so the choice carries over between them.

   Four themes blend smoothly through the day:
     Night 21:30-05:00 · Morning 06:30-10:30 · Day 12:00-16:00
     Evening 18:30-20:30, with the gaps used as blend windows.

   Preview params: ?theme=morning|day|evening|night and ?hour=HH[:MM]
   Public API (window.GalaxyTheme): mode, theme, label, set(mode), onChange(fn)
   ────────────────────────────────────────────────────────────────────────── */
(function () {
  'use strict';

  var KEY = 'theme-mode';
  var MODES = ['auto', 'morning', 'day', 'evening', 'night'];

  var THEMES = {
    night:   { bg: [223, 44, 10], ac: [216, 92, 64], gl: [242, 78, 62], text: 96, dim: 78 },
    morning: { bg: [207, 56, 25], ac: [199, 95, 68], gl: [32, 94, 62],  text: 98, dim: 86 },
    day:     { bg: [209, 64, 28], ac: [197, 98, 66], gl: [195, 92, 62], text: 99, dim: 89 },
    evening: { bg: [229, 40, 17], ac: [220, 90, 70], gl: [338, 86, 64], text: 97, dim: 82 }
  };

  /* [hour, theme] breakpoints; a pair of different themes is a blend window. */
  var SCHEDULE = [
    [0, 'night'], [5, 'night'],
    [6.5, 'morning'], [10.5, 'morning'],
    [12, 'day'], [16, 'day'],
    [18.5, 'evening'], [20.5, 'evening'],
    [21.5, 'night'], [24, 'night']
  ];

  var listeners = [];
  var mode = 'auto';
  var current = null;

  function param(key) {
    try { return new URLSearchParams(location.search).get(key); } catch (e) { return null; }
  }

  function cap(value) {
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
  }

  function lerp(a, b, t) { return a + (b - a) * t; }

  /* Shortest path around the hue circle, so 350° -> 10° does not sweep back. */
  function lerpHue(a, b, t) {
    var d = ((b - a + 540) % 360) - 180;
    return (a + d * t + 360) % 360;
  }

  function mix(a, b, t) {
    return [lerpHue(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  }

  function smoothstep(x) { return x * x * (3 - 2 * x); }

  function readHour() {
    var raw = param('hour');
    if (raw) {
      var parts = String(raw).split(':');
      var h = Number(parts[0]);
      var m = Number(parts[1] || 0);
      if (!isNaN(h)) {
        h = ((Math.floor(h) % 24) + 24) % 24;
        m = isNaN(m) ? 0 : Math.max(0, Math.min(59, m));
        return h + m / 60;
      }
    }
    var now = new Date();
    return now.getHours() + now.getMinutes() / 60;
  }

  function readMode() {
    var fromUrl = (param('theme') || '').toLowerCase();
    if (MODES.indexOf(fromUrl) !== -1) return fromUrl;
    try {
      var stored = (localStorage.getItem(KEY) || '').toLowerCase();
      /* Older builds wrote "" for Auto — keep reading it. */
      if (!stored) return 'auto';
      if (MODES.indexOf(stored) !== -1) return stored;
    } catch (e) { /* private mode */ }
    return 'auto';
  }

  function resolve(wanted) {
    if (wanted !== 'auto' && THEMES[wanted]) {
      var fixed = THEMES[wanted];
      return { bg: fixed.bg, ac: fixed.ac, gl: fixed.gl, text: fixed.text, dim: fixed.dim, name: wanted };
    }

    var t = readHour();
    var i = 0;
    for (var k = 0; k < SCHEDULE.length - 1; k++) {
      if (t >= SCHEDULE[k][0] && t < SCHEDULE[k + 1][0]) { i = k; break; }
    }
    var a = THEMES[SCHEDULE[i][1]];
    var b = THEMES[SCHEDULE[i + 1][1]];
    var h0 = SCHEDULE[i][0];
    var h1 = SCHEDULE[i + 1][0];
    var same = SCHEDULE[i][1] === SCHEDULE[i + 1][1] || h1 === h0;
    var p = same ? 0 : smoothstep((t - h0) / (h1 - h0));

    return {
      bg: mix(a.bg, b.bg, p),
      ac: mix(a.ac, b.ac, p),
      gl: mix(a.gl, b.gl, p),
      text: lerp(a.text, b.text, p),
      dim: lerp(a.dim, b.dim, p),
      name: p < 0.5 ? SCHEDULE[i][1] : SCHEDULE[i + 1][1]
    };
  }

  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    var k = function (n) { return (n + h / 30) % 12; };
    var a = s * Math.min(l, 1 - l);
    var f = function (n) { return l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))); };
    var hex = function (x) { return Math.round(x * 255).toString(16).padStart(2, '0'); };
    return '#' + hex(f(0)) + hex(f(8)) + hex(f(4));
  }

  function iconFor(name) {
    if (name === 'night') return 'moon';
    if (name === 'evening') return 'sunset';
    return 'sun';
  }

  function snapshot() {
    return {
      mode: mode,
      theme: current.name,
      label: mode === 'auto' ? 'Auto · ' + cap(current.name) : cap(mode),
      short: cap(mode),
      icon: iconFor(current.name)
    };
  }

  function notify() {
    var detail = snapshot();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](detail); } catch (e) { /* a listener must not break theming */ }
    }
    try {
      document.dispatchEvent(new CustomEvent('galaxytheme', { detail: detail }));
    } catch (e) { /* very old browsers */ }
  }

  function paint() {
    var th = resolve(mode);
    current = th;
    var root = document.documentElement.style;

    var triple = function (prefix, value) {
      root.setProperty('--' + prefix + '-h', value[0].toFixed(1));
      root.setProperty('--' + prefix + '-s', value[1].toFixed(1) + '%');
      root.setProperty('--' + prefix + '-l', value[2].toFixed(1) + '%');
    };
    triple('bg', th.bg);
    triple('ac', th.ac);
    triple('gl', th.gl);
    root.setProperty('--text-l', th.text.toFixed(1) + '%');
    root.setProperty('--dim-l', th.dim.toFixed(1) + '%');

    root.setProperty('--theme-color', hslToHex(th.bg[0], th.bg[1], th.bg[2]));

    var html = document.documentElement;
    html.setAttribute('data-time-theme', th.name);
    html.setAttribute('data-time-mode', mode);

    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', hslToHex(th.bg[0], th.bg[1], th.bg[2]));
    return th;
  }

  function setMode(next, persist) {
    if (MODES.indexOf(next) === -1) return;
    mode = next;
    paint();
    if (persist !== false) {
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode */ }
      /* A manual choice cancels the preview params, otherwise a reload would
         snap back to whatever ?theme= said. */
      try {
        var url = new URL(location.href);
        if (url.searchParams.has('theme') || url.searchParams.has('hour')) {
          url.searchParams.delete('theme');
          url.searchParams.delete('hour');
          history.replaceState(history.state, '', url.pathname + url.search + url.hash);
        }
      } catch (e) { /* ignore */ }
    }
    notify();
  }

  mode = readMode();
  paint();

  /* Re-evaluate every minute, and when the tab becomes visible again — a
     backgrounded tab misses its timer. */
  setInterval(function () {
    if (mode === 'auto') { paint(); notify(); }
  }, 60000);

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && mode === 'auto') {
      paint();
      notify();
    }
  });

  window.GalaxyTheme = {
    modes: MODES.slice(),
    get mode() { return mode; },
    get theme() { return current ? current.name : null; },
    get label() { return current ? snapshot().label : ''; },
    set: function (next) { setMode(next); },
    onChange: function (fn) {
      if (typeof fn !== 'function') return;
      listeners.push(fn);
      if (current) fn(snapshot());
    }
  };

  notify();
})();
