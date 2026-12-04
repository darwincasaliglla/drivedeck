/* DriveDeck — an in-car head unit that runs in the browser.
 *
 * Everything here is plain browser JavaScript (no build step):
 *   gps      – Geolocation, with derived speed/heading and a trip meter
 *   sim      – fake GPS that drives along the active route (desk testing)
 *   nav      – place search (Nominatim), routing (OSRM), turn-by-turn + rerouting
 *   mapView  – Leaflet map with follow mode
 *   media    – local files + internet radio, wired to Media Session (steering-wheel keys)
 *   phone    – favorites, dial pad, tel:/sms: hand-off to the phone
 *   voice    – speech recognition + a small command parser, spoken replies
 *   safety   – locks typing (and the Gridlock game) while the car is moving
 *   gridlock – the falling-block game screen; the game itself lives in game.js
 */
(() => {
  'use strict';

  const APP_BUILD = 16;
  const APP_VERSION = `Versión ${APP_BUILD} · 4 dic 2026`;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const uid = () => Math.random().toString(36).slice(2, 10);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lowerFirst = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
  const icon = (name) => `<svg class="ic"><use href="#i-${name}"/></svg>`;

  // ------------------------------------------------------------------ storage
  const STORE_KEY = 'drivedeck:v1';
  const guessUnits = () => 'metric'; // Ecuador: kilómetros
  const CAR_FIELDS = ['model', 'year', 'plate', 'mileage', 'tyres', 'service', 'inspection', 'insurance', 'notes'];
  const DEFAULTS = {
    car: Object.fromEntries(CAR_FIELDS.map((k) => [k, ''])),
    settings: { units: guessUnits(), theme: 'night', voiceGuidance: true, wakeLock: true, passenger: false, simulate: false, speechRate: 1, badgeTitle: '', badgeSub: '' },
    favorites: [],
    stations: [],
    youtube: [],
    spotify: [],
    places: { home: null, work: null },
    recents: [],
    game: { best: 0 },
  };

  function load() {
    const s = JSON.parse(JSON.stringify(DEFAULTS));
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (e) { raw = null; }
    if (raw && typeof raw === 'object') {
      Object.assign(s.settings, raw.settings || {});
      for (const k of ['favorites', 'stations', 'recents', 'youtube', 'spotify']) if (Array.isArray(raw[k])) s[k] = raw[k];
      if (raw.places && typeof raw.places === 'object') Object.assign(s.places, raw.places);
      if (raw.car && typeof raw.car === 'object') CAR_FIELDS.forEach((k) => { if (typeof raw.car[k] === 'string') s.car[k] = raw.car[k]; });
      if (raw.game && Number.isFinite(raw.game.best)) s.game.best = raw.game.best;
      if (!raw.v && s.settings.theme === 'auto') s.settings.theme = 'night'; // v2 look defaults to night
    }
    s.v = 2;
    s.settings.simulate = false; // never resume a simulated drive on reload
    return s;
  }
  const state = load();
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* private mode etc. */ }
  }

  // ------------------------------------------------------------------ events
  const bus = {
    h: {},
    on(e, f) { (this.h[e] = this.h[e] || []).push(f); },
    emit(e, d) { (this.h[e] || []).forEach((f) => { try { f(d); } catch (err) { console.error(err); } }); },
  };

  // ------------------------------------------------------------------ geometry
  const R = 6371008.8;
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  function haversine(a, b) {
    const dLat = toRad(b[0] - a[0]);
    const dLon = toRad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const p1 = toRad(a[0]);
    const p2 = toRad(b[0]);
    const dl = toRad(b[1] - a[1]);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }
  // Project point p onto segment a–b (local flat-earth approximation, fine at street scale).
  function projectOnSegment(p, a, b) {
    const kx = Math.cos(toRad(p[0])) * R * (Math.PI / 180);
    const ky = R * (Math.PI / 180);
    const ax = (a[1] - p[1]) * kx; const ay = (a[0] - p[0]) * ky;
    const bx = (b[1] - p[1]) * kx; const by = (b[0] - p[0]) * ky;
    const dx = bx - ax; const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(-(ax * dx + ay * dy) / len2, 0, 1) : 0;
    return { t, d: Math.hypot(ax + t * dx, ay + t * dy) };
  }
  const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  const compass = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  const COMPASS_WORDS = { N: 'el norte', NE: 'el noreste', E: 'el este', SE: 'el sureste', S: 'el sur', SO: 'el suroeste', O: 'el oeste', NO: 'el noroeste' };

  // ------------------------------------------------------------------ formatting
  const imperial = () => state.settings.units === 'imperial';
  const fmt = {
    speed(ms) {
      if (ms == null || !Number.isFinite(ms)) return '0';
      return String(Math.round(Math.max(0, ms) * (imperial() ? 2.23694 : 3.6)));
    },
    speedUnit: () => (imperial() ? 'mph' : 'km/h'),
    dist(m, spoken = false) {
      if (m == null || !Number.isFinite(m)) return '–';
      m = Math.max(0, m);
      if (imperial()) {
        const mi = m / 1609.344;
        if (mi < 0.1) {
          const ft = Math.max(50, Math.round((m * 3.28084) / 50) * 50);
          return spoken ? `${ft} pies` : `${ft} ft`;
        }
        const v = mi < 10 ? Math.round(mi * 10) / 10 : Math.round(mi);
        return spoken ? `${v} ${v === 1 ? 'milla' : 'millas'}` : `${v} mi`;
      }
      if (m < 950) {
        const r = m < 300 ? Math.max(10, Math.round(m / 10) * 10) : Math.round(m / 50) * 50;
        return spoken ? `${r} metros` : `${r} m`;
      }
      const km = m / 1000;
      const v = km < 10 ? Math.round(km * 10) / 10 : Math.round(km);
      return spoken ? `${String(v).replace('.', ',')} ${v === 1 ? 'kilómetro' : 'kilómetros'}` : `${String(v).replace('.', ',')} km`;
    },
    time: (d) => d.toLocaleTimeString('es-EC', { hour: 'numeric', minute: '2-digit' }),
    duration(sec) {
      const m = Math.max(1, Math.round(sec / 60));
      if (m < 60) return `${m} min`;
      return `${Math.floor(m / 60)} h ${m % 60} min`;
    },
    durationSpoken(sec) {
      const m = Math.max(1, Math.round(sec / 60));
      if (m < 60) return `${m} ${m === 1 ? 'minuto' : 'minutos'}`;
      const h = Math.floor(m / 60); const r = m % 60;
      return `${h} ${h === 1 ? 'hora' : 'horas'}${r ? ` y ${r} minutos` : ''}`;
    },
    accuracy(m) {
      if (m == null || !Number.isFinite(m)) return '–';
      return imperial() ? `${Math.max(1, Math.round(m * 3.28084))} ft` : `${Math.max(1, Math.round(m))} m`;
    },
    clock: (sec) => {
      if (!Number.isFinite(sec)) return '0:00';
      const s = Math.max(0, Math.floor(sec));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    },
  };

  // ------------------------------------------------------------------ UI basics
  const ui = {
    view: 'home',
    show(name) {
      if (!$(`#view-${name}`)) return;
      this.view = name;
      $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${name}`));
      $$('.rail-btn[data-view]').forEach((b) => {
        const on = b.dataset.view === name;
        b.classList.toggle('is-active', on);
        if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      });
      $('#stage').dataset.view = name;
      if (name !== 'home' && photoFrame.adjusting) photoFrame.exit();
      bus.emit('view', name);
    },
    toast(msg, ms = 3000) {
      const t = $('#toast');
      t.textContent = msg;
      t.classList.add('is-on');
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => t.classList.remove('is-on'), ms);
    },
    applyTheme() {
      let theme = state.settings.theme;
      if (theme === 'auto') {
        const hour = new Date().getHours();
        const isDay = weather.isDay != null ? weather.isDay : hour >= 7 && hour < 19;
        theme = isDay ? 'day' : 'night';
      }
      const changed = document.documentElement.dataset.theme !== theme;
      document.documentElement.dataset.theme = theme;
      if (changed) { mapView.onTheme(); homeMap.onTheme(); skyline.draw(); if (gridlock) gridlock.retheme(); }
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      const meta = $('meta[name="theme-color"]');
      if (meta && bg) meta.content = bg;
    },
  };

  function openLink(href) {
    const a = document.createElement('a');
    a.href = href;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // ------------------------------------------------------------------ speech output
  const speech = {
    _v: undefined,
    voice() {
      if (this._v !== undefined && this._v) return this._v;
      const vs = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
      this._v = vs.find((x) => /^es[-_](EC|CO|MX|US|419)/i.test(x.lang)) || vs.find((x) => /^es/i.test(x.lang)) || null;
      return this._v;
    },
    supported: 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined',
    say(text, { interrupt = false } = {}) {
      if (!this.supported || !text) return;
      if (interrupt) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = Number(state.settings.speechRate) || 1;
      u.lang = 'es-EC';
      const v = speech.voice(); if (v) u.voice = v;
      u.onstart = () => media.duck(true);
      u.onend = u.onerror = () => setTimeout(() => {
        if (!speechSynthesis.speaking && !speechSynthesis.pending) media.duck(false);
      }, 80);
      speechSynthesis.speak(u);
    },
  };

  // ------------------------------------------------------------------ GPS
  const gps = {
    pos: null,
    status: 'idle',
    watchId: null,
    trip: 0,
    start() {
      if (!('geolocation' in navigator)) { this.setStatus('unsupported'); return; }
      if (!window.isSecureContext) ui.toast('La ubicación necesita HTTPS. Abre la app con https:// para usar el GPS.', 6000);
      this.setStatus('searching');
      this.watchId = navigator.geolocation.watchPosition(
        (p) => this.onFix(p),
        (err) => this.onErr(err),
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
      );
    },
    onFix(p) {
      if (sim.active) return;
      const c = p.coords;
      this.ingest({
        lat: c.latitude, lon: c.longitude, speed: c.speed, heading: c.heading,
        accuracy: c.accuracy, ts: p.timestamp || Date.now(), simulated: false,
      });
    },
    ingest(fix) {
      const prev = this.pos;
      const bad = (v) => v == null || !Number.isFinite(v);
      if (prev) {
        const d = haversine([prev.lat, prev.lon], [fix.lat, fix.lon]);
        const dt = (fix.ts - prev.ts) / 1000;
        if (bad(fix.speed) && dt > 0 && dt < 10) fix.speed = d / dt;
        if (bad(fix.heading) || (fix.speed ?? 0) < 1) {
          fix.heading = d > 4 && (fix.speed ?? 0) >= 1 ? bearing([prev.lat, prev.lon], [fix.lat, fix.lon]) : prev.heading;
        }
        if (d > 2 && d < 500 && (fix.accuracy ?? 99) < 50 && (fix.speed ?? 0) > 0.8) this.trip += d;
      }
      if (bad(fix.speed)) fix.speed = 0;
      if (bad(fix.heading)) fix.heading = null;
      this.pos = fix;
      this.setStatus(fix.simulated ? 'sim' : 'ok');
      bus.emit('position', fix);
    },
    onErr(err) {
      if (err.code === 1) {
        this.setStatus('denied');
        ui.toast('La ubicación está bloqueada. Permítela en Ajustes > Safari para ver la velocidad y el mapa.', 5000);
      } else if (this.status !== 'ok') {
        this.setStatus('searching');
      }
    },
    setStatus(s) {
      if (s === this.status) return;
      this.status = s;
      bus.emit('gps-status', s);
    },
  };

  // ------------------------------------------------------------------ simulated drive
  const sim = {
    active: false,
    timer: null,
    along: 0,
    base: null,
    start() {
      if (this.active) return;
      this.active = true;
      this.along = 0;
      this.base = gps.pos ? [gps.pos.lat, gps.pos.lon] : [51.5074, -0.1278];
      gps.setStatus('sim');
      this.timer = setInterval(() => this.tick(), 1000);
      this.tick();
      ui.toast('Viaje simulado activado. Elige un destino y toca Iniciar.');
    },
    stop() {
      if (!this.active) return;
      this.active = false;
      clearInterval(this.timer);
      this.timer = null;
      if (gps.pos) gps.pos = { ...gps.pos, speed: 0, simulated: false };
      gps.setStatus(gps.watchId != null ? 'searching' : 'idle');
      bus.emit('position', gps.pos || { speed: 0 });
    },
    pointAt(route, along) {
      const { coords, cum } = route;
      if (coords.length < 2) return { pt: coords[0], heading: 0 };
      let lo = 0; let hi = cum.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= along) lo = mid; else hi = mid; }
      const segLen = cum[hi] - cum[lo] || 1;
      const t = clamp((along - cum[lo]) / segLen, 0, 1);
      const a = coords[lo]; const b = coords[hi];
      return { pt: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], heading: bearing(a, b) };
    },
    tick() {
      const r = nav.route;
      const now = Date.now();
      if (!r || !nav.active) {
        const p = gps.pos ? [gps.pos.lat, gps.pos.lon] : this.base;
        gps.ingest({ lat: p[0], lon: p[1], speed: 0, heading: gps.pos?.heading ?? 0, accuracy: 5, ts: now, simulated: true });
        return;
      }
      const next = nav.nextStep();
      const toTurn = next ? next.at - this.along : Infinity;
      const speed = toTurn < 70 ? 8 : 15; // ease off for turns, ~54 km/h otherwise
      this.along = Math.min(r.total, this.along + speed);
      const { pt, heading } = this.pointAt(r, this.along);
      const atEnd = this.along >= r.total;
      gps.ingest({ lat: pt[0], lon: pt[1], speed: atEnd ? 0 : speed, heading, accuracy: 5, ts: now, simulated: true });
    },
  };

  // ------------------------------------------------------------------ weather
  const WMO = {
    0: 'Despejado', 1: 'Mayormente despejado', 2: 'Parcialmente nublado', 3: 'Nublado', 45: 'Neblina', 48: 'Neblina helada',
    51: 'Llovizna leve', 53: 'Llovizna', 55: 'Llovizna intensa', 56: 'Llovizna helada', 57: 'Llovizna helada',
    61: 'Lluvia leve', 63: 'Lluvia', 65: 'Lluvia fuerte', 66: 'Lluvia helada', 67: 'Lluvia helada',
    71: 'Nieve leve', 73: 'Nieve', 75: 'Nieve fuerte', 77: 'Granizo fino',
    80: 'Chubascos', 81: 'Chubascos', 82: 'Chubascos fuertes', 85: 'Nevadas', 86: 'Nevadas',
    95: 'Tormenta', 96: 'Tormenta con granizo', 99: 'Tormenta con granizo',
  };
  const weather = {
    data: null,
    isDay: null,
    lastAt: 0,
    lastPos: null,
    loading: false,
    maybeRefresh(p) {
      if (!p || p.lat == null) return;
      const moved = this.lastPos ? haversine(this.lastPos, [p.lat, p.lon]) : Infinity;
      if (this.loading || (Date.now() - this.lastAt < 10 * 60e3 && moved < 10000)) return;
      this.fetch(p.lat, p.lon);
    },
    async fetch(lat, lon) {
      this.loading = true;
      const imp = imperial();
      const url = 'https://api.open-meteo.com/v1/forecast'
        + `?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}`
        + '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day'
        + '&timezone=auto&forecast_days=1'
        + (imp ? '&temperature_unit=fahrenheit&wind_speed_unit=mph' : '');
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const c = (await res.json()).current || {};
        this.data = {
          temp: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code, wind: c.wind_speed_10m,
          tempUnit: imp ? '°F' : '°C', windUnit: imp ? 'mph' : 'km/h',
        };
        this.isDay = c.is_day == null ? null : c.is_day === 1;
        this.lastAt = Date.now();
        this.lastPos = [lat, lon];
        this.lookupPlace(lat, lon);
        bus.emit('weather');
        ui.applyTheme();
      } catch (e) {
        this.lastAt = Date.now() - 8 * 60e3; // retry in ~2 minutes
      } finally {
        this.loading = false;
      }
    },
    placeName: '',
    async lookupPlace(lat, lon) {
      try {
        const params = new URLSearchParams({ format: 'jsonv2', zoom: '10', lat: lat.toFixed(3), lon: lon.toFixed(3), 'accept-language': navigator.language || 'en' });
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params}`);
        if (!res.ok) return;
        const a = (await res.json()).address || {};
        this.placeName = a.city || a.town || a.village || a.suburb || a.municipality || a.county || a.state || '';
        bus.emit('weather');
      } catch (e) { /* keep showing the condition instead */ }
    },
    describe: (code) => WMO[code] || 'Weather',
    sentence() {
      const d = this.data;
      if (!d) return gps.pos ? 'Todavía no tengo el clima.' : 'Necesito tu ubicación para ver el clima.';
      return `Hace ${Math.round(d.temp)} grados, ${this.describe(d.code).toLowerCase()}, con sensación térmica de ${Math.round(d.feels)}.`;
    },
  };

  // ------------------------------------------------------------------ turn instructions
  const ORD = ['', 'primera', 'segunda', 'tercera', 'cuarta', 'quinta', 'sexta', 'séptima', 'octava', 'novena'];
  function modWord(mod) {
    switch (mod) {
      case 'slight left': return 'levemente a la izquierda';
      case 'slight right': return 'levemente a la derecha';
      case 'sharp left': return 'cerrado a la izquierda';
      case 'sharp right': return 'cerrado a la derecha';
      case 'left': return 'a la izquierda';
      case 'right': return 'a la derecha';
      case 'uturn': return 'en U';
      default: return 'recto';
    }
  }
  function instruction(s) {
    const m = s.maneuver || {};
    const type = m.type;
    const mod = m.modifier;
    const road = s.name || s.ref || '';
    const onto = road ? ` por ${road}` : '';
    const side = mod && mod.includes('left') ? 'a la izquierda' : mod && mod.includes('right') ? 'a la derecha' : '';
    switch (type) {
      case 'depart': {
        const dir = m.bearing_after != null ? COMPASS_WORDS[compass(m.bearing_after)] : '';
        return `Sal${dir ? ` hacia ${dir}` : ''}${road ? ` por ${road}` : ''}`;
      }
      case 'arrive':
        return side ? `Llegas a tu destino, ${side}` : 'Llegas a tu destino';
      case 'roundabout':
      case 'rotary':
        return m.exit ? `En la redondela, toma la ${ORD[m.exit] || `salida número ${m.exit}`}${ORD[m.exit] ? ' salida' : ''}${onto}` : `Entra a la redondela${onto}`;
      case 'exit roundabout':
      case 'exit rotary':
        return `Sal de la redondela${onto}`;
      case 'merge':
        return `Incorpórate${side ? ` ${side}` : ''}${onto}`;
      case 'on ramp':
        return `Toma la rampa${side ? ` ${side}` : ''}${onto}`;
      case 'off ramp':
        return `Toma la salida${side ? ` ${side}` : ''}${onto}`;
      case 'fork':
        return `En la bifurcación, mantente ${side || 'recto'}${onto}`;
      case 'end of road':
        return `Al final de la vía, gira ${side || modWord(mod)}${onto}`;
      case 'new name':
      case 'notification':
        return `Continúa${onto}`;
      case 'continue':
        if (!mod || mod === 'straight') return `Sigue recto${onto}`;
        if (mod === 'uturn') return `Da la vuelta en U${onto}`;
        return `Mantente ${modWord(mod)}${onto}`;
      default: // 'turn' and anything new
        if (mod === 'uturn') return `Da la vuelta en U${onto}`;
        if (!mod || mod === 'straight') return `Sigue recto${onto}`;
        if (mod.startsWith('slight')) return `Gira levemente ${side}${onto}`;
        return `Gira ${modWord(mod)}${onto}`;
    }
  }
  const MOD_ANGLE = { straight: 0, 'slight right': 45, right: 90, 'sharp right': 135, uturn: 180, 'sharp left': -135, left: -90, 'slight left': -45 };
  function stepIcon(step) {
    if (!step) return { name: 'arrow', rot: 0 };
    if (step.type === 'arrive') return { name: 'flag', rot: 0 };
    if (step.type === 'roundabout' || step.type === 'rotary') return { name: 'round', rot: 0 };
    if (step.modifier === 'uturn') return { name: 'uturn', rot: 0 };
    return { name: 'arrow', rot: MOD_ANGLE[step.modifier] ?? 0 };
  }

  function buildRoute(r) {
    const coords = r.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
    const total = cum[cum.length - 1];
    const steps = [];
    let seg = 0;
    for (const leg of r.legs || []) {
      for (const s of leg.steps || []) {
        const loc = [s.maneuver.location[1], s.maneuver.location[0]];
        let best = { d: Infinity, at: cum[seg] || 0, seg };
        for (let i = seg; i < coords.length - 1; i++) {
          const pr = projectOnSegment(loc, coords[i], coords[i + 1]);
          if (pr.d < best.d) best = { d: pr.d, at: cum[i] + pr.t * (cum[i + 1] - cum[i]), seg: i };
          if (pr.d < 0.5 || (best.d < 5 && cum[i] - best.at > 300)) break;
        }
        seg = best.seg;
        steps.push({
          at: best.at, loc, type: s.maneuver.type, modifier: s.maneuver.modifier,
          name: s.name || s.ref || '', text: instruction(s),
        });
      }
    }
    return { coords, cum, total, duration: r.duration, distance: r.distance, steps };
  }

  // ------------------------------------------------------------------ navigation
  const nav = {
    dest: null,
    route: null,
    active: false,
    routing: false,
    progress: 0,
    seg: 0,
    offCount: 0,
    lastRouteAt: 0,
    announced: new Set(),
    lastUpdate: null,

    async search(q) {
      q = (q || '').trim();
      if (!q) return [];
      const ll = q.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
      if (ll) return [{ name: `${ll[1]}, ${ll[2]}`, detail: 'Coordinates', lat: +ll[1], lon: +ll[2] }];
      const params = new URLSearchParams({ q, format: 'jsonv2', limit: '6', 'accept-language': navigator.language || 'en' });
      if (gps.pos) {
        const { lat, lon } = gps.pos;
        params.set('viewbox', [lon - 0.6, lat + 0.4, lon + 0.6, lat - 0.4].map((n) => n.toFixed(4)).join(','));
      }
      const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`);
      if (!res.ok) throw new Error(`la búsqueda falló (${res.status})`);
      const list = await res.json();
      return list.map((x) => {
        const parts = String(x.display_name || '').split(', ');
        const name = x.name || parts[0];
        const rest = parts[0] === name ? parts.slice(1) : parts;
        return { name, detail: rest.slice(0, 3).join(', '), lat: +x.lat, lon: +x.lon };
      });
    },

    async plan(dest, { start = false, reroute = false } = {}) {
      if (!gps.pos || gps.pos.lat == null) {
        ui.toast('Esperando tu ubicación. Permite el acceso a la ubicación o activa Simular un viaje.', 4500);
        return false;
      }
      if (this.routing) return false;
      this.routing = true;
      if (!reroute) bus.emit('routing', dest);
      try {
        const from = [gps.pos.lat, gps.pos.lon];
        const url = 'https://router.project-osrm.org/route/v1/driving/'
          + `${from[1].toFixed(6)},${from[0].toFixed(6)};${dest.lon.toFixed(6)},${dest.lat.toFixed(6)}`
          + '?overview=full&geometries=geojson&steps=true';
        const res = await fetch(url);
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error(j.message || 'no se encontró una ruta');
        this.dest = { name: dest.name, detail: dest.detail || '', lat: dest.lat, lon: dest.lon };
        this.route = buildRoute(j.routes[0]);
        this.progress = 0;
        this.seg = 0;
        this.offCount = 0;
        this.lastRouteAt = Date.now();
        this.announced = new Set();
        sim.along = 0;
        if (!reroute) addRecent(this.dest);
        bus.emit('route', this.route);
        if (start || reroute) this.start({ quiet: reroute });
        return true;
      } catch (e) {
        ui.toast(`No se pudo calcular la ruta: ${e.message}`, 4500);
        if (!reroute) bus.emit('route', this.route);
        return false;
      } finally {
        this.routing = false;
      }
    },

    start({ quiet = false } = {}) {
      if (!this.route) return;
      this.active = true;
      if (!quiet && state.settings.voiceGuidance) {
        const r = this.route;
        speech.say(`Iniciando ruta a ${this.dest.name}. ${fmt.durationSpoken(r.duration)}, ${fmt.dist(r.total, true)}. ${r.steps[0] ? `${r.steps[0].text}.` : ''}`);
      }
      wake.sync();
      bus.emit('nav');
      if (gps.pos) this.onPosition(gps.pos);
    },

    stop({ arrived = false } = {}) {
      const wasActive = this.active;
      this.active = false;
      this.route = null;
      this.dest = null;
      this.lastUpdate = null;
      if (!arrived && wasActive && speech.supported) window.speechSynthesis.cancel();
      bus.emit('route', null);
      bus.emit('nav');
    },

    nextStep() {
      if (!this.route) return null;
      return this.route.steps.find((s) => s.at > this.progress + 8) || null;
    },

    nearest(pt, lo, hi) {
      const { coords, cum } = this.route;
      let best = { d: Infinity, at: 0, seg: lo };
      for (let i = lo; i <= hi && i < coords.length - 1; i++) {
        const pr = projectOnSegment(pt, coords[i], coords[i + 1]);
        if (pr.d < best.d) best = { d: pr.d, at: cum[i] + pr.t * (cum[i + 1] - cum[i]), seg: i };
      }
      return best;
    },

    onPosition(p) {
      const r = this.route;
      if (!r || p.lat == null) return;
      const pt = [p.lat, p.lon];
      const last = r.coords.length - 2;
      let best = this.nearest(pt, Math.max(0, this.seg - 3), Math.min(last, this.seg + 300));
      if (best.d > 40) {
        const g = this.nearest(pt, 0, last);
        if (g.d < best.d - 10) best = g;
      }
      const tol = clamp((p.accuracy || 0) * 1.5, 45, 150);
      if (best.d > tol) {
        this.offCount++;
      } else {
        this.offCount = 0;
        this.seg = best.seg;
        this.progress = best.at;
      }

      if (this.active && this.offCount >= 3 && !this.routing && Date.now() - this.lastRouteAt > 12000) {
        ui.toast('Recalculando ruta…');
        if (state.settings.voiceGuidance) speech.say('Recalculando ruta.', { interrupt: true });
        this.plan(this.dest, { reroute: true });
        return;
      }

      const remaining = Math.max(0, r.total - this.progress);
      const idx = r.steps.findIndex((s) => s.at > this.progress + 8);
      const step = idx >= 0 ? r.steps[idx] : null;
      const dist = step ? step.at - this.progress : remaining;
      const remainingSec = r.total > 0 ? r.duration * (remaining / r.total) : 0;
      const stepStart = idx > 0 ? r.steps[idx - 1].at : 0;
      const span = step ? step.at - stepStart : 0;
      this.lastUpdate = {
        step, then: idx >= 0 ? r.steps[idx + 1] || null : null, dist, remaining, remainingSec,
        arrival: new Date(Date.now() + remainingSec * 1000),
        frac: span > 0 ? clamp((this.progress - stepStart) / span, 0, 1) : 0,
      };

      if (this.active && (remaining < 25 || (!step && remaining < 60))) {
        const name = this.dest?.name;
        if (state.settings.voiceGuidance) speech.say(`Has llegado${name ? ` a ${name}` : ' a tu destino'}.`, { interrupt: true });
        ui.toast(`Llegaste${name ? ` a ${name}` : ''}`);
        this.stop({ arrived: true });
        return;
      }

      if (this.active && step && state.settings.voiceGuidance) this.prompt(idx, step, dist, p.speed || 0);
      bus.emit('nav-update', this.lastUpdate);
    },

    prompt(idx, step, dist, speed) {
      const v = Math.max(speed, 6);
      const nowD = clamp(v * 6, 30, 150);
      const nearD = clamp(v * 20, 200, 800);
      const farD = clamp(v * 60, 800, 2500);
      let stage = null;
      if (dist <= nowD) stage = 'now';
      else if (dist <= nearD) stage = 'near';
      else if (dist <= farD && dist > nearD + 150) stage = 'far';
      if (!stage) return;
      const key = (s) => `${idx}:${s}`;
      if (this.announced.has(key(stage))) return;
      for (const s of ['far', 'near', 'now']) { this.announced.add(key(s)); if (s === stage) break; }

      let text = stage === 'now' ? step.text : `En ${fmt.dist(dist, true)}, ${lowerFirst(step.text)}`;
      const then = this.route.steps[idx + 1];
      if (stage === 'now' && then && then.at - step.at < 150) text += `, y luego ${lowerFirst(then.text)}`;
      speech.say(`${text}.`, { interrupt: stage === 'now' });
    },

    etaSentence() {
      const u = this.lastUpdate;
      if (!this.active || !u) return 'No estás navegando en este momento.';
      return `Llegarás a las ${fmt.time(u.arrival)}, en ${fmt.durationSpoken(u.remainingSec)}. Faltan ${fmt.dist(u.remaining, true)}.`;
    },
  };

  function addRecent(dest) {
    const key = (d) => `${d.lat.toFixed(4)},${d.lon.toFixed(4)}`;
    state.recents = [dest, ...state.recents.filter((d) => key(d) !== key(dest))].slice(0, 6);
    save();
    bus.emit('places');
  }

  // ------------------------------------------------------------------ map
  // Map images come straight from OpenStreetMap: free, no API key or sign-up.
  // (Night mode darkens them with a CSS filter; see .leaflet-tile-pane in drive.css.)
  const TILE_SOURCES = [
    { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxZoom: 19, subdomains: 'abc' },
    // Backup: OpenStreetMap France's "Humanitarian" style, used only if the main server can't be reached.
    { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', maxZoom: 19, subdomains: 'abc' },
  ];
  const TILE_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
  const themeName = () => (document.documentElement.dataset.theme === 'day' ? 'day' : 'night');

  function addBaseTiles(map) {
    const first = TILE_SOURCES[0];
    const layer = L.tileLayer(first.url, { maxZoom: first.maxZoom, subdomains: first.subdomains, attribution: TILE_ATTR }).addTo(map);
    layer.dd = { source: 0, loaded: 0, failed: 0, warned: false };
    layer.on('tileload', () => {
      layer.dd.loaded++;
      map.getContainer().classList.remove('tiles-failed');
    });
    layer.on('tileerror', () => {
      const d = layer.dd;
      d.failed++;
      if (d.loaded > 0 || d.failed < 4) return;
      if (d.source + 1 < TILE_SOURCES.length) {
        d.source++;
        d.failed = 0;
        const next = TILE_SOURCES[d.source];
        layer.options.subdomains = next.subdomains;
        layer.options.maxZoom = next.maxZoom;
        layer.setUrl(next.url);
      } else if (!d.warned) {
        d.warned = true;
        map.getContainer().classList.add('tiles-failed');
        ui.toast('El mapa no carga. Revisa tu conexión a internet o desactiva los bloqueadores de contenido.', 7000);
      }
    });
    return layer;
  }
  function rethemeTiles() { /* tiles are the same by day and night; CSS handles the dark look */ }
  const CAR_HTML = '<div class="car"><svg viewBox="0 0 24 24"><path d="M12 2.5l7.5 18.5-7.5-4.2-7.5 4.2z"/></svg></div>';

  function carMarker(ll) {
    return L.marker(ll, {
      icon: L.divIcon({ className: 'car-icon', html: CAR_HTML, iconSize: [52, 52], iconAnchor: [26, 26] }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
    });
  }
  function rotateCar(marker, heading) {
    const el = marker && marker.getElement();
    const car = el && el.querySelector('.car');
    if (car) car.style.transform = `rotate(${heading || 0}deg)`;
  }
  // Blue route with a dark casing, red destination pin. Returns the layers so callers can remove them.
  function paintRoute(map, route, dest) {
    const layers = [];
    if (!route) return { layers, core: null };
    const css = getComputedStyle(document.documentElement);
    const blue = css.getPropertyValue('--blue').trim() || '#2f7bff';
    const red = css.getPropertyValue('--red-2').trim() || '#ff2b3e';
    const opts = { interactive: false, lineCap: 'round', lineJoin: 'round' };
    const add = (layer) => { layer.addTo(map); layers.push(layer); return layer; };
    add(L.polyline(route.coords, { ...opts, color: '#0a2766', weight: 12, opacity: 0.9 }));
    const core = add(L.polyline(route.coords, { ...opts, color: blue, weight: 7, opacity: 1 }));
    if (dest) add(L.circleMarker([dest.lat, dest.lon], { interactive: false, radius: 9, color: '#ffffff', weight: 3, fillColor: red, fillOpacity: 1 }));
    return { layers, core };
  }

  const mapView = {
    map: null,
    tiles: null,
    car: null,
    line: null,
    routeLayers: [],
    follow: true,
    init() {
      if (this.map) return true;
      if (!window.L) { $('#mapFallback').hidden = false; return false; }
      const p = gps.pos && gps.pos.lat != null ? gps.pos : null;
      this.map = L.map('map', {
        zoomControl: false,
        center: p ? [p.lat, p.lon] : [39.5, -98.35],
        zoom: p ? 16 : 4,
      });
      this.tiles = addBaseTiles(this.map);
      this.map.on('dragstart', () => this.setFollow(false));
      if (p) this.updateCar(p);
      if (nav.route) this.drawRoute(nav.route, nav.dest);
      return true;
    },
    onShow() {
      if (!this.init()) return;
      this.map.invalidateSize();
      if (this.follow && gps.pos && gps.pos.lat != null) this.map.setView([gps.pos.lat, gps.pos.lon], Math.max(this.map.getZoom(), 15), { animate: false });
    },
    setFollow(on) {
      this.follow = on;
      $('#recenterBtn').classList.toggle('is-on', !on);
      if (on && this.map && gps.pos && gps.pos.lat != null) this.map.setView([gps.pos.lat, gps.pos.lon], Math.max(this.map.getZoom(), 16));
    },
    updateCar(p) {
      if (!this.map || p.lat == null) return;
      const ll = [p.lat, p.lon];
      if (!this.car) {
        this.car = carMarker(ll).addTo(this.map);
        if (this.follow && ui.view === 'map') this.map.setView(ll, 16);
      } else {
        this.car.setLatLng(ll);
      }
      rotateCar(this.car, p.heading);
      if (this.follow && ui.view === 'map') this.map.panTo(ll, { animate: true, duration: 0.8 });
    },
    onTheme() {
      if (!this.map) return;
      rethemeTiles(this.tiles);
      if (nav.route) this.drawRoute(nav.route, nav.dest, { fit: false });
    },
    drawRoute(route, dest, { fit = true } = {}) {
      if (!this.map) return;
      this.routeLayers.forEach((l) => l.remove());
      this.routeLayers = [];
      this.line = null;
      if (!route) return;
      const painted = paintRoute(this.map, route, dest);
      this.routeLayers = painted.layers;
      this.line = painted.core;
      if (fit && ui.view === 'map' && !nav.active) {
        this.setFollow(false);
        this.map.fitBounds(this.line.getBounds(), { padding: [60, 60], paddingBottomRight: [60, 220] });
      }
    },
  };

  // Dashboard mini-map: follows you, shows the active route, tap to open Maps.
  const homeMap = {
    map: null,
    tiles: null,
    car: null,
    layers: [],
    init() {
      if (this.map) return true;
      const el = $('#homeMap');
      if (!el || !window.L) return false;
      const p = gps.pos && gps.pos.lat != null ? gps.pos : null;
      this.map = L.map(el, {
        zoomControl: false, dragging: false, touchZoom: false, scrollWheelZoom: false,
        doubleClickZoom: false, boxZoom: false, keyboard: false,
        center: p ? [p.lat, p.lon] : [39.5, -98.35],
        zoom: p ? 15 : 3,
      });
      this.tiles = addBaseTiles(this.map);
      this.map.on('click', () => ui.show('map'));
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') ui.show('map'); });
      if (p) this.update(p);
      if (nav.route) this.drawRoute(nav.route, nav.dest);
      return true;
    },
    onShow() {
      if (!this.init()) return;
      this.map.invalidateSize();
      if (gps.pos && gps.pos.lat != null) this.map.setView([gps.pos.lat, gps.pos.lon], Math.max(this.map.getZoom(), 15), { animate: false });
    },
    update(p) {
      if (!this.map || p.lat == null) return;
      const ll = [p.lat, p.lon];
      if (!this.car) {
        this.car = carMarker(ll).addTo(this.map);
        this.map.setView(ll, 15, { animate: false });
      } else {
        this.car.setLatLng(ll);
      }
      rotateCar(this.car, p.heading);
      if (ui.view === 'home') this.map.panTo(ll, { animate: true, duration: 0.8 });
    },
    drawRoute(route, dest) {
      if (!this.map) return;
      this.layers.forEach((l) => l.remove());
      this.layers = paintRoute(this.map, route, dest).layers;
    },
    onTheme() {
      if (!this.map) return;
      rethemeTiles(this.tiles);
      if (nav.route) this.drawRoute(nav.route, nav.dest);
    },
  };

  // ------------------------------------------------------------------ media
  const media = {
    audio: new Audio(),
    library: [],
    list: 'library',
    shownList: 'tunein',
    index: -1,
    current: null,
    ducked: false,
    init() {
      const a = this.audio;
      a.preload = 'metadata';
      ['play', 'pause', 'loadedmetadata'].forEach((ev) => a.addEventListener(ev, () => bus.emit('media')));
      a.addEventListener('timeupdate', () => bus.emit('media-time'));
      a.addEventListener('ended', () => { if (this.current?.kind === 'file') this.next(); });
      a.addEventListener('error', () => { if (this.current) ui.toast(`No se pudo reproducir “${this.current.title}”.`); });
      if ('mediaSession' in navigator) {
        const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) { /* unsupported */ } };
        set('play', () => this.play());
        set('pause', () => this.pause());
        set('stop', () => this.pause());
        set('previoustrack', () => this.prev());
        set('nexttrack', () => this.next());
      }
    },
    items(list = this.list) {
      if (list === 'spotify') return spotify.items();
      if (list === 'tunein') return tunein.items;
      if (list === 'radio') return state.stations.map((s) => ({ id: s.id, title: s.name, artist: 'Radio', src: s.url, kind: 'radio' }));
      if (list === 'youtube') {
        return state.youtube.map((y) => ({
          id: y.id, title: y.name, kind: 'youtube', yt: y,
          artist: y.kind === 'playlist' ? 'Playlist de YouTube Music' : 'YouTube Music',
        }));
      }
      return this.library;
    },
    isYouTube() { return this.current?.kind === 'youtube'; },
    isPlaying() { if (this.current?.kind === 'spotify') return !spotify.paused; return this.isYouTube() ? yt.isPlaying() : (!!this.current && !this.audio.paused); },
    playItem(list, i) {
      const items = this.items(list);
      const it = items[i];
      if (!it) return;
      this.list = list;
      this.index = i;
      this.current = it;
      if (it.kind === 'spotify') {
        this.audio.pause(); yt.hide();
        spotify.play(it);
        bus.emit('media');
        return;
      }
      spotify.stop();
      if (it.kind === 'youtube') {
        this.audio.pause();
        yt.load(it);
        bus.emit('media');
        return;
      }
      yt.hide();
      this.audio.src = it.src;
      this.audio.play().catch((e) => { if (e.name !== 'AbortError') ui.toast('Toca reproducir para empezar.'); });
      if ('mediaSession' in navigator && 'MediaMetadata' in window) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: it.title, artist: it.artist, album: 'G01', artwork: it.cover ? [{ src: it.cover, sizes: '250x250', type: 'image/jpeg' }] : [] });
      }
      bus.emit('media');
    },
    play() {
      if (!this.current) {
        for (const list of [this.shownList, 'radio', 'tunein', 'library', 'youtube']) {
          if (this.items(list).length) { this.playItem(list, 0); return; }
        }
        ui.toast('Primero elige una emisora en TuneIn.');
        return;
      }
      if (this.current.kind === 'spotify') { spotify.resume(); return; }
      if (this.isYouTube()) { yt.play(); return; }
      this.audio.play().catch(() => ui.toast('Toca reproducir para empezar.'));
    },
    pause() { if (this.current?.kind === 'spotify') spotify.pause(); else if (this.isYouTube()) yt.pause(); else this.audio.pause(); },
    toggle() { if (this.isPlaying()) this.pause(); else this.play(); },
    next() {
      if (this.isYouTube() && this.current.yt.kind === 'playlist') { yt.next(); return; }
      const items = this.items();
      if (!items.length) return this.play();
      this.playItem(this.list, (this.index + 1) % items.length);
    },
    prev() {
      if (this.isYouTube() && this.current.yt.kind === 'playlist') { yt.prev(); return; }
      if (this.current?.kind === 'file' && this.audio.currentTime > 4) { this.audio.currentTime = 0; return; }
      const items = this.items();
      if (!items.length) return this.play();
      this.playItem(this.list, (this.index - 1 + items.length) % items.length);
    },
    addFiles(files) {
      let added = 0;
      for (const f of files) {
        if (!(f.type || '').startsWith('audio/') && !/\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i.test(f.name)) continue;
        this.library.push({ id: uid(), title: f.name.replace(/\.[^.]+$/, ''), artist: 'En este dispositivo', src: URL.createObjectURL(f), kind: 'file' });
        added++;
      }
      ui.toast(added ? `Se ${added === 1 ? 'agregó' : 'agregaron'} ${added} ${added === 1 ? 'canción' : 'canciones'}.` : 'No hay archivos de audio en esa selección.');
      bus.emit('media');
    },
    removeItem(list, id) {
      if (list === 'spotify') {
        state.spotify = state.spotify.filter((x) => x.id !== id);
        save();
        if (this.current && this.current.id === id) spotify.stop();
      } else if (list === 'radio') {
        state.stations = state.stations.filter((s) => s.id !== id);
        save();
      } else if (list === 'youtube') {
        state.youtube = state.youtube.filter((y) => y.id !== id);
        save();
        if (this.current && this.current.id === id) yt.hide();
      } else {
        const it = this.library.find((x) => x.id === id);
        if (it) URL.revokeObjectURL(it.src);
        this.library = this.library.filter((x) => x.id !== id);
      }
      if (this.current && this.current.id === id) { this.audio.pause(); this.audio.removeAttribute('src'); this.current = null; this.index = -1; }
      else if (this.current && this.list === list) this.index = this.items(list).findIndex((x) => x.id === this.current.id);
      bus.emit('media');
    },
    playByVoice(q, reply) {
      const needle = q.toLowerCase().replace(/^(?:the|some|my|la|el|mi|una|un)\s+/, '').replace(/\s+(?:station|radio|emisora)$/, '');
      for (const list of ['radio', 'library', 'youtube']) {
        const i = this.items(list).findIndex((x) => x.title.toLowerCase().includes(needle));
        if (i >= 0) { this.playItem(list, i); return; }
      }
      tunein.search(q).then((n) => {
        if (n) { const it = tunein.items[0]; tunein.play(0).then((ok) => reply(ok ? `Poniendo ${it.title}.` : `No pude abrir ${it.title}.`)); }
        else reply(`No encontré la emisora ${q}.`);
      }).catch(() => reply(`No pude buscar ${q}. Revisa la conexión a internet.`));
    },
    duck(on) {
      if (on === this.ducked) return;
      this.ducked = on;
      this.audio.volume = on ? 0.25 : 1;
      yt.setVolume(on ? 25 : 100);
    },
  };

  // ------------------------------------------------------------------ Spotify (sin Premium)
  // Usa el reproductor oficial insertado de Spotify (iFrame API) y enlaces que abren la app.
  // Sin Premium el reproductor insertado suele dar vistas previas de 30 s; la app de Spotify reproduce completo.
  const SP_TYPES = { playlist: 'Playlist', album: 'Álbum', artist: 'Artista', track: 'Canción', show: 'Podcast', episode: 'Episodio' };
  function parseSpotify(text) {
    const t = String(text || '').trim();
    let m = t.match(/spotify:(playlist|album|artist|track|show|episode):([A-Za-z0-9]{10,40})/);
    if (m) return { type: m[1], sid: m[2] };
    // El enlace puede venir dentro de un texto ("Escucha … en Spotify: https://…")
    m = t.match(/https?:\/\/(?:open\.)?spotify\.com\/(?:intl-[a-z]{2}\/)?(?:embed\/)?(playlist|album|artist|track|show|episode)\/([A-Za-z0-9]{10,40})/i);
    if (m) return { type: m[1].toLowerCase(), sid: m[2] };
    m = t.match(/https?:\/\/spotify\.link\/[A-Za-z0-9]+/i);
    if (m) return { type: 'link', sid: '', url: m[0] };
    return null;
  }
  const spotify = {
    api: null, ctl: null, loading: false, pending: null, paused: true, pos: 0, dur: 0,
    items() {
      return state.spotify.map((x) => ({ id: x.id, title: x.title || SP_TYPES[x.type] || 'Enlace de Spotify', artist: SP_TYPES[x.type] || 'Se abre en la app de Spotify',
        kind: 'spotify', uri: x.type === 'link' ? x.url : `spotify:${x.type}:${x.sid}`, cover: x.thumb || '', web: x.type === 'link' ? x.url : `https://open.spotify.com/${x.type}/${x.sid}`, linkOnly: x.type === 'link' }));
    },
    loadApi() {
      if (this.api || this.loading) return;
      this.loading = true;
      window.onSpotifyIframeApiReady = (api) => { this.api = api; this.loading = false; if (this.pending) { const p = this.pending; this.pending = null; this.play(p); } };
      const sc = document.createElement('script');
      sc.src = 'https://open.spotify.com/embed/iframe-api/v1';
      sc.async = true;
      sc.onerror = () => { this.loading = false; ui.toast('No se pudo cargar el reproductor de Spotify. Revisa tu conexión.'); };
      document.head.appendChild(sc);
    },
    play(item) {
      const slot = $('#spSlot');
      slot.hidden = false;
      if (!this.api) { this.pending = item; this.loadApi(); return; }
      if (!this.ctl) {
        const el = document.createElement('div');
        slot.innerHTML = ''; slot.appendChild(el);
        this.api.createController(el, { uri: item.uri, width: '100%', height: 352 }, (c) => {
          this.ctl = c;
          c.addListener('playback_update', (e) => {
            this.paused = !!e.data.isPaused; this.pos = e.data.position || 0; this.dur = e.data.duration || 0;
            bus.emit('media'); bus.emit('media-time');
          });
          c.addListener('ready', () => { try { c.play(); } catch (err) { /* el usuario toca ▶ en el reproductor */ } });
        });
      } else {
        this.ctl.loadUri(item.uri);
        try { this.ctl.play(); } catch (err) { /* noop */ }
      }
      ui.toast('Si no empieza solo, toca ▶ en el reproductor de Spotify.', 4000);
    },
    resume() { if (this.ctl) this.ctl.resume(); },
    pause() { if (this.ctl) this.ctl.pause(); },
    stop() { if (this.ctl) { try { this.ctl.pause(); } catch (e) { /* noop */ } } this.paused = true; const s = $('#spSlot'); if (s) s.hidden = true; },
    async fetchInfo(entry) {
      try {
        const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(entry.type === 'link' ? entry.url : `https://open.spotify.com/${entry.type}/${entry.sid}`)}`);
        if (!r.ok) return;
        const j = await r.json();
        if (j.title) entry.title = j.title;
        if (j.thumbnail_url) entry.thumb = j.thumbnail_url;
        const em = entry.type === 'link' && String(j.iframe_url || j.html || '').match(/embed\/(playlist|album|artist|track|show|episode)\/([A-Za-z0-9]{10,40})/);
        if (em) { entry.type = em[1]; entry.sid = em[2]; delete entry.url; }
        save(); this.render(); bus.emit('media');
      } catch (e) { /* sin portada: queda el ícono */ }
    },
    add(text) {
      const p = parseSpotify(text);
      if (!p) { ui.toast('Ese no parece un enlace de Spotify. En Spotify usa ••• › Compartir › Copiar enlace.', 6000); return false; }
      if (state.spotify.some((x) => (p.url ? x.url === p.url : x.type === p.type && x.sid === p.sid))) { ui.toast('Ya está en tu lista.'); return false; }
      const entry = { id: uid(), type: p.type, sid: p.sid, title: '', thumb: '' };
      if (p.url) entry.url = p.url;
      state.spotify.unshift(entry); save();
      this.render(); this.fetchInfo(entry);
      ui.toast(`Se agregó a tu lista de Spotify.`);
      return true;
    },
    render() {
      const ul = $('#spList'); if (!ul) return;
      const items = this.items(); const cur = media.current;
      if (!items.length) { ul.innerHTML = '<li class="dz-msg">Aún no agregas nada. Pega abajo el enlace de una playlist, álbum o artista de Spotify.</li>'; return; }
      ul.innerHTML = items.map((t, i) => `<li class="dz-row${cur && cur.id === t.id ? ' is-current' : ''}">
        ${t.cover ? `<img class="dz-cover" src="${esc(t.cover)}" alt="" loading="lazy">` : `<span class="dz-cover" style="display:grid;place-items:center;background:#1db954;color:#000">${icon('music')}</span>`}
        <button class="dz-text" data-sp-play="${i}"><b>${esc(t.title)}</b><span>${esc(t.artist)}</span></button>
        ${t.linkOnly ? '' : `<button class="dz-btn" data-sp-play="${i}" aria-label="Escuchar ${esc(t.title)} aquí">▶ Aquí</button>`}
        <a class="dz-btn sp-go" href="${esc(t.uri)}" aria-label="Abrir ${esc(t.title)} en Spotify">Spotify ↗</a>
        <button class="icon-btn row-del" style="display:grid" data-sp-del="${esc(t.id)}" aria-label="Quitar ${esc(t.title)}">${icon('x')}</button></li>`).join('');
    },
    bind() {
      $('#spSearch').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#spQuery').value.trim(); if (q) window.location.href = `spotify:search:${encodeURIComponent(q)}`; });
      $('#spForm').addEventListener('submit', (e) => { e.preventDefault(); if (this.add($('#spUrl').value)) $('#spUrl').value = ''; });
      $('#spPaste').addEventListener('click', async () => {
        try { const t = await navigator.clipboard.readText(); if (!t) { ui.toast('El portapapeles está vacío. Copia primero el enlace en Spotify.'); return; } if (this.add(t)) $('#spUrl').value = ''; else $('#spUrl').value = t; }
        catch (e) { ui.toast('Mantén presionado el campo del enlace y toca Pegar.', 5000); $('#spUrl').focus(); }
      });
      $('#spList').addEventListener('click', (e) => {
        const p = e.target.closest('[data-sp-play]');
        if (p) { const it = this.items()[Number(p.dataset.spPlay)]; if (it && it.linkOnly) { window.location.href = it.uri; return; } media.shownList = 'spotify'; media.playItem('spotify', Number(p.dataset.spPlay)); return; }
        const d = e.target.closest('[data-sp-del]'); if (d) media.removeItem('spotify', d.dataset.spDel);
      });
      $('#homeExplore').addEventListener('click', () => { media.shownList = 'spotify'; ui.show('music'); renderMedia(); });
      bus.on('media', () => { if (media.shownList === 'spotify') this.render(); });
      state.spotify.filter((x) => !x.thumb).forEach((x) => this.fetchInfo(x));
    },
  };

  // ------------------------------------------------------------------ TuneIn (radio en vivo)
  // Usa el directorio público de TuneIn (opml.radiotime.com). Si el iPad lo bloquea,
  // usa Radio Browser (directorio abierto) como respaldo, para que siempre haya emisoras.
  const RB_HOSTS = ['https://de1.api.radio-browser.info', 'https://fi1.api.radio-browser.info', 'https://de2.api.radio-browser.info'];
  const tunein = {
    items: [], view: 'local', title: '', msg: '', loading: false, loaded: false, seq: 0, tiOk: null,
    async tiGet(path) {
      const r = await fetch(`https://opml.radiotime.com/${path}${path.includes('?') ? '&' : '?'}render=json&formats=mp3,aac,hls`);
      if (!r.ok) throw new Error(`TuneIn ${r.status}`);
      const j = await r.json();
      this.tiOk = true;
      return j.body || [];
    },
    flatten(body) {
      const out = [];
      const walk = (arr) => arr.forEach((o) => { if (o.children) walk(o.children); else if (o.type === 'audio' && (o.item === 'station' || !o.item)) out.push(o); });
      walk(body);
      return out.map((o) => ({ id: `ti-${o.guide_id || o.preset_id || o.URL}`, title: o.text, artist: o.subtext || o.genre_id || 'Radio en vivo',
        cover: (o.image || '').replace(/^http:/, 'https:'), kind: 'radio', station: true, tune: o.URL, src: '' }));
    },
    async rbGet(path) {
      let last;
      for (const h of RB_HOSTS) {
        try { const r = await fetch(`${h}/json/${path}`); if (r.ok) return await r.json(); last = new Error(String(r.status)); } catch (e) { last = e; }
      }
      throw last || new Error('Radio Browser');
    },
    fromRb(list) {
      return list.filter((x) => /^https:/.test(x.url_resolved || '') && x.lastcheckok !== 0)
        .map((x) => ({ id: `rb-${x.stationuuid}`, title: x.name.trim(), artist: [x.state, (x.tags || '').split(',').slice(0, 2).join(', ')].filter(Boolean).join(' · ') || 'Radio en vivo',
          cover: /^https:/.test(x.favicon || '') ? x.favicon : '', kind: 'radio', station: true, src: x.url_resolved }));
    },
    async fetchView(view, q) {
      const pos = gps.pos;
      // 1) TuneIn
      if (this.tiOk !== false) {
        try {
          let body;
          if (view === 'search') body = await this.tiGet(`Search.ashx?query=${encodeURIComponent(q)}&types=station`);
          else if (view === 'local') body = await this.tiGet(`Browse.ashx?c=local${pos ? `&latlon=${pos.lat.toFixed(3)},${pos.lon.toFixed(3)}` : ''}`);
          else if (view === 'EC' || view === 'CO') body = await this.tiGet(`Search.ashx?query=${view === 'EC' ? 'Ecuador' : 'Colombia'}&types=station`);
          else body = await this.tiGet(`Browse.ashx?c=${view}`);
          const list = this.flatten(body);
          if (list.length) return { list, src: 'TuneIn' };
        } catch (e) { this.tiOk = false; }
      }
      // 2) Respaldo: Radio Browser
      const base = 'hidebroken=true&order=votes&reverse=true&limit=60';
      let list;
      if (view === 'search') list = await this.rbGet(`stations/search?name=${encodeURIComponent(q)}&${base}`);
      else if (view === 'CO') list = await this.rbGet(`stations/bycountrycodeexact/CO?${base}`);
      else if (view === 'news') list = await this.rbGet(`stations/search?tag=news&countrycode=EC&${base}`).then((l) => (l.length ? l : this.rbGet(`stations/search?tag=noticias&${base}`)));
      else if (view === 'music') list = await this.rbGet(`stations/search?tag=music&countrycode=EC&${base}`).then((l) => (l.length ? l : this.rbGet(`stations/search?tag=pop&countrycode=EC&${base}`)));
      else list = await this.rbGet(`stations/bycountrycodeexact/EC?${base}`);
      return { list: this.fromRb(list), src: 'Radio Browser' };
    },
    TITLES: { local: 'Emisoras cerca de ti', EC: 'Emisoras de Ecuador', CO: 'Emisoras de Colombia', news: 'Noticias y deportes', music: 'Música' },
    async show(view, q) {
      this.view = view; this.msg = ''; this.loading = true; const my = ++this.seq;
      $$('#tiChips [data-ti-view]').forEach((b) => b.classList.toggle('is-on', b.dataset.tiView === view));
      this.render();
      try {
        const { list, src } = await this.fetchView(view, q);
        if (my !== this.seq) return;
        this.items = list; this.loaded = true;
        this.title = `${view === 'search' ? `Resultados para “${q}”` : this.TITLES[view]} · ${src}`;
        if (!list.length) this.msg = 'No encontré emisoras. Prueba con otro nombre.';
      } catch (e) {
        if (my !== this.seq) return;
        this.msg = navigator.onLine ? 'No se pudo cargar la lista de emisoras. Intenta otra vez en un momento.' : 'Sin conexión a internet. La radio en vivo necesita internet.';
      }
      this.loading = false; this.render();
    },
    async search(q) { await this.show('search', q); return this.items.length; },
    async resolve(it) {
      if (it.src) return it.src;
      const tune = String(it.tune || '').replace(/^http:/, 'https:');
      const r = await fetch(`${tune}${tune.includes('?') ? '&' : '?'}render=json&formats=mp3,aac,hls`);
      const j = await r.json();
      const urls = (j.body || []).map((b) => b.url).filter(Boolean);
      const pick = urls.find((u) => /^https:/.test(u)) || (urls[0] || '').replace(/^http:/, 'https:');
      if (!pick) throw new Error('sin transmisión');
      it.src = pick; return pick;
    },
    async play(i) {
      const it = this.items[i]; if (!it) return false;
      try { await this.resolve(it); } catch (e) { ui.toast(`No se pudo abrir ${it.title}. Prueba otra emisora o ábrela en la app de TuneIn.`, 5000); return false; }
      media.shownList = 'tunein';
      media.playItem('tunein', i);
      return true;
    },
    isFav(it) { return state.stations.some((s) => s.url === it.src || s.name === it.title); },
    async toggleFav(i) {
      const it = this.items[i]; if (!it) return;
      if (this.isFav(it)) { state.stations = state.stations.filter((s) => !(s.url === it.src || s.name === it.title)); save(); this.render(); ui.toast('Quitada de Favoritas.'); return; }
      try { await this.resolve(it); } catch (e) { ui.toast('No se pudo guardar esa emisora.'); return; }
      state.stations.push({ id: uid(), name: it.title, url: it.src }); save(); this.render();
      ui.toast(`${it.title} se guardó en Favoritas.`);
    },
    render() {
      const ul = $('#tiList'); if (!ul) return;
      $('#tiTitle').textContent = this.loading ? 'Cargando emisoras…' : this.title;
      if (this.loading) { ul.innerHTML = ''; return; }
      if (this.msg) { ul.innerHTML = `<li class="dz-msg">${esc(this.msg)}</li>`; return; }
      const cur = media.current;
      ul.innerHTML = this.items.map((t, i) => `<li class="dz-row${cur && cur.id === t.id ? ' is-current' : ''}">
        ${t.cover ? `<img class="ti-logo" src="${esc(t.cover)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : `<span class="ti-logo" style="display:grid;place-items:center;background:#14d8cc;color:#002b2a">${icon('radio')}</span>`}
        <button class="dz-text" data-ti-play="${i}"><b>${esc(t.title)}</b><span>${esc(t.artist)}</span></button>
        <button class="dz-btn" data-ti-play="${i}" aria-label="Escuchar ${esc(t.title)}">▶</button>
        <button class="dz-btn ti-fav${this.isFav(t) ? ' is-on' : ''}" data-ti-fav="${i}" aria-label="Guardar ${esc(t.title)} en Favoritas">${this.isFav(t) ? '★' : '☆'}</button></li>`).join('');
    },
    bind() {
      $('#tiChips').addEventListener('click', (e) => { const b = e.target.closest('[data-ti-view]'); if (b) this.show(b.dataset.tiView); });
      $('#tiSearch').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#tiQuery').value.trim(); if (q) { $('#tiQuery').blur(); this.show('search', q); } });
      $('#tiList').addEventListener('click', (e) => {
        const f = e.target.closest('[data-ti-fav]'); if (f) { this.toggleFav(Number(f.dataset.tiFav)); return; }
        const p = e.target.closest('[data-ti-play]'); if (p) this.play(Number(p.dataset.tiPlay));
      });
      $('#homeExplore').addEventListener('click', () => { media.shownList = 'tunein'; ui.show('music'); renderMedia(); });
      bus.on('media', () => { if (media.shownList === 'tunein' && !this.loading) this.render(); });
    },
  };

  // ------------------------------------------------------------------ YouTube Music
  // Uses YouTube's official IFrame Player. There is no public YouTube Music API for
  // signing in or controlling the app, so playlists/songs are added by pasting their link.
  function parseYouTube(text) {
    let u;
    try { u = new URL(String(text || '').trim()); } catch (e) { return null; }
    const host = u.hostname.replace(/^(www|m)\./, '');
    if (!['youtube.com', 'music.youtube.com', 'youtu.be', 'youtube-nocookie.com'].includes(host)) return null;
    const ok = (s) => !!s && /^[A-Za-z0-9_-]{6,64}$/.test(s);
    const list = u.searchParams.get('list');
    let v = u.searchParams.get('v');
    if (host === 'youtu.be') v = u.pathname.slice(1).split('/')[0];
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
    if (m) v = m[1];
    if (ok(list)) return { kind: 'playlist', list, v: ok(v) ? v : '' };
    if (ok(v)) return { kind: 'video', v };
    return null;
  }
  function youTubeMusicUrl(y) {
    return y.kind === 'playlist'
      ? `https://music.youtube.com/playlist?list=${encodeURIComponent(y.list)}`
      : `https://music.youtube.com/watch?v=${encodeURIComponent(y.v)}`;
  }

  const yt = {
    player: null,
    apiPromise: null,
    ready: false,
    fallback: false,     // plain embedded video (no remote control) when the player API won't start
    pending: null,
    state: -1,
    title: '',
    watchdog: null,
    nudged: false,
    loadApi() {
      if (window.YT && window.YT.Player) return Promise.resolve();
      if (this.apiPromise) return this.apiPromise;
      this.apiPromise = new Promise((resolve, reject) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => { if (typeof prev === 'function') prev(); resolve(); };
        const s2 = document.createElement('script');
        s2.src = 'https://www.youtube.com/iframe_api';
        s2.async = true;
        s2.onerror = () => { this.apiPromise = null; reject(new Error('blocked')); };
        document.head.appendChild(s2);
        setTimeout(() => reject(new Error('timeout')), 10000);
      });
      return this.apiPromise;
    },
    async load(item) {
      this.title = '';
      this.nudged = false;
      $('#ytDock').hidden = false;
      requestAnimationFrame(() => ytDock.place());
      if (this.fallback) { this.embed(item); return; }
      try {
        await this.loadApi();
      } catch (e) {
        this.embed(item); // the player API is blocked or slow: show a plain YouTube video instead
        return;
      }
      if (media.current !== item) return; // switched to something else meanwhile
      if (this.player && this.ready) { this.cue(item); this.nudgeIfStuck(); return; }
      if (this.player) { this.pending = item; return; }
      // Create the player already holding this playlist/song, so it shows even before the API answers.
      const y = item.yt;
      const vars = { playsinline: 1, rel: 0, origin: location.origin };
      if (y.kind === 'playlist') { vars.listType = 'playlist'; vars.list = y.list; }
      const opts = {
        width: '100%',
        height: '100%',
        playerVars: vars,
        events: {
          onReady: () => {
            clearTimeout(this.watchdog);
            this.ready = true;
            if (this.pending && this.pending !== item) this.cue(this.pending);
            else this.player.playVideo(); // may be blocked until you tap the video (iPad/iPhone rule)
            this.pending = null;
            this.nudgeIfStuck();
          },
          onStateChange: (e) => { this.state = e.data; this.refreshTitle(); bus.emit('media'); },
          onError: () => ui.toast('Ese contenido de YouTube no se puede reproducir aquí. Puede ser privado o su dueño solo lo permite en YouTube.', 6000),
        },
      };
      if (y.kind === 'video') opts.videoId = y.v;
      try {
        this.player = new window.YT.Player('ytPlayer', opts);
      } catch (e) {
        this.embed(item);
        return;
      }
      clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => { if (!this.ready) this.embed(media.isYouTube() ? media.current : item); }, 7000);
    },
    // Plain YouTube embed: always plays when tapped, but DriveDeck's buttons can't control it.
    embed(item) {
      clearTimeout(this.watchdog);
      this.fallback = true;
      this.ready = false;
      this.player = null;
      this.state = -1;
      const y = item.yt;
      const params = new URLSearchParams({ playsinline: '1', rel: '0' });
      let src;
      if (y.kind === 'playlist') { params.set('list', y.list); src = `https://www.youtube.com/embed/videoseries?${params}`; }
      else src = `https://www.youtube.com/embed/${encodeURIComponent(y.v)}?${params}`;
      const dock = $('#ytDock');
      dock.innerHTML = '';
      const f = document.createElement('iframe');
      f.id = 'ytEmbed';
      f.title = 'YouTube player';
      f.src = src;
      f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      f.setAttribute('allowfullscreen', '');
      dock.appendChild(f);
      requestAnimationFrame(() => ytDock.place());
      bus.emit('media');
      ui.toast('Toca ▶ en el video para reproducir. Usa los botones del video para pausar o saltar.', 6000);
    },
    // iPad/iPhone only start sound after a tap on the video itself the first time.
    nudgeIfStuck() {
      setTimeout(() => {
        if (!this.nudged && media.isYouTube() && !this.isPlaying()) {
          this.nudged = true;
          ui.toast('Toca ▶ en el video para empezar. Después también funcionan los botones de la app.', 6000);
        }
      }, 2500);
    },
    cue(item) {
      const y = item.yt;
      if (y.kind === 'playlist') this.player.loadPlaylist({ list: y.list, listType: 'playlist', index: 0 });
      else this.player.loadVideoById(y.v);
    },
    refreshTitle() {
      try {
        const d = this.player.getVideoData();
        if (d && d.title) this.title = d.title;
      } catch (e) { /* not ready */ }
    },
    isPlaying() { return !this.fallback && (this.state === 1 || this.state === 3); }, // playing or buffering
    control(fn) {
      if (this.fallback) { ui.toast('Para este usa los botones del video.'); return; }
      if (this.ready) fn(this.player);
      else ui.toast('YouTube todavía está cargando…');
    },
    play() { this.control((p) => p.playVideo()); },
    pause() { this.control((p) => p.pauseVideo()); },
    next() { this.control((p) => p.nextVideo()); },
    prev() { this.control((p) => p.previousVideo()); },
    setVolume(v) { if (this.ready && this.player.setVolume) this.player.setVolume(v); },
    hide() {
      if (this.ready) this.player.pauseVideo();
      if (this.fallback) { const f = $('#ytEmbed'); if (f) f.src = 'about:blank'; } // stop the plain embed
      this.pending = null;
      $('#ytDock').hidden = true;
    },
  };

  // Keeps the (never re-parented) player positioned over the Now Playing card of the
  // current screen, or floating in the corner on screens without one.
  const ytDock = {
    place() {
      const el = $('#ytDock');
      if (el.hidden) return;
      const slot = ui.view === 'home' ? $('#ytSlotHome') : (ui.view === 'music' ? $('#ytSlotAudio') : null);
      const r = slot && slot.offsetParent ? slot.getBoundingClientRect() : null;
      if (r && r.width >= 200 && r.height >= 120) {
        el.classList.remove('is-floating');
        Object.assign(el.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      } else {
        el.classList.add('is-floating');
        el.style.left = el.style.top = el.style.width = el.style.height = '';
      }
    },
  };

  // ------------------------------------------------------------------ phone
  const phone = {
    dial: '',
    editing: false,
    call(number, name) {
      const n = String(number).replace(/[^\d+*#]/g, '');
      if (!n) return;
      ui.toast(`Calling ${name || n}…`);
      openLink(`tel:${n}`);
    },
    text(number) {
      const n = String(number).replace(/[^\d+]/g, '');
      if (n) openLink(`sms:${n}`);
    },
    find(q) {
      const needle = q.toLowerCase().replace(/^(?:my|the|mi|a|al|la|el)\s+/, '').trim();
      return state.favorites.find((f) => f.name.toLowerCase() === needle)
        || state.favorites.find((f) => f.name.toLowerCase().includes(needle) || needle.includes(f.name.toLowerCase()));
    },
    callByVoice(q, reply) {
      const digits = q.replace(/[^\d+]/g, '');
      if (digits.length >= 3) { reply(`Llamando al ${digits.split('').join(' ')}.`); this.call(digits); return; }
      const f = this.find(q);
      if (!f) { reply(`No encontré a ${q} en tus favoritos.`); return; }
      reply(`Llamando a ${f.name}.`);
      setTimeout(() => this.call(f.number, f.name), 900);
    },
    textByVoice(q, reply) {
      const f = this.find(q);
      if (!f) { reply(`No encontré a ${q} en tus favoritos.`); return; }
      reply(`Abriendo un mensaje para ${f.name}.`);
      this.text(f.number);
    },
  };

  // ------------------------------------------------------------------ driving lock
  const safety = {
    moving: false,
    since: 0,
    update(p) {
      const kmh = (p.speed || 0) * 3.6;
      const now = Date.now();
      if (kmh > 10) {
        this.since = now;
        if (!this.moving) { this.moving = true; this.apply(); }
      } else if (this.moving && kmh < 3 && now - this.since > 5000) {
        this.moving = false;
        this.apply();
      }
    },
    locked() { return this.moving && !state.settings.passenger; },
    apply() {
      const l = this.locked();
      document.body.classList.toggle('is-locked', l);
      $$('[data-lock]').forEach((el) => { el.disabled = l; });
      if (l && document.activeElement && document.activeElement.matches('input, textarea')) document.activeElement.blur();
      bus.emit('lock', l);
    },
  };

  // ------------------------------------------------------------------ Gridlock (game)
  // Created in boot() from game.js. It pauses when you leave the screen and stays paused
  // while the driving lock is on (Passenger mode lets a passenger play).
  let gridlock = null;
  function initGridlock() {
    const root = $('#gridlock');
    if (!root || !window.Gridlock) return;
    gridlock = window.Gridlock.create(root, {
      isActive: () => ui.view === 'game' && $('#voice').hidden,
      best: state.game.best,
      onBest: (score) => { state.game.best = score; save(); },
    });
    gridlock.setLocked(safety.locked());
  }

  // ------------------------------------------------------------------ screen wake lock
  const wake = {
    sentinel: null,
    async sync() {
      if (!('wakeLock' in navigator)) return;
      const want = state.settings.wakeLock && document.visibilityState === 'visible';
      try {
        if (want && !this.sentinel) {
          this.sentinel = await navigator.wakeLock.request('screen');
          this.sentinel.addEventListener('release', () => { this.sentinel = null; });
        } else if (!want && this.sentinel) {
          await this.sentinel.release();
          this.sentinel = null;
        }
      } catch (e) { /* needs a user gesture on some browsers; retried on next tap */ }
    },
  };

  // ------------------------------------------------------------------ voice commands
  const VIEW_ALIASES = { auto: 'car', carro: 'car', vehiculo: 'car', inicio: 'home', mapa: 'map', mapas: 'map', navegacion: 'map', musica: 'music', spotify: 'music', telefono: 'phone', ajustes: 'settings', configuracion: 'settings', juego: 'game', juegos: 'game', car: 'car', vehicle: 'car', home: 'home', map: 'map', maps: 'map', navigation: 'map', music: 'music', audio: 'music', radio: 'music', phone: 'phone', settings: 'settings', setup: 'settings', game: 'game', games: 'game', gridlock: 'game' };

  const commands = {
    reply(msg) {
      ui.toast(msg, 4500);
      speech.say(msg, { interrupt: true });
    },
    async run(raw) {
      const reply = (m) => this.reply(m);
      // minúsculas y sin tildes para comparar más fácil
      const text = raw.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[.!?,¡¿]+/g, '').replace(/\s+/g, ' ').trim();
      const orig = raw.replace(/[.!?¡¿]+$/g, '').trim();
      let m;
      if (!text) return;
      const tail = (re) => { const r = orig.match(re); return r ? r[r.length - 1].trim() : ''; };

      if ((m = text.match(/^(?:abre|abrir|muestra|mostrar|ve a|ir a|cambia a)(?: el| la| los| las| mi| mis)? (auto|carro|vehiculo|inicio|mapa|mapas|navegacion|musica|audio|radio|spotify|telefono|ajustes|configuracion|juego|juegos)$/))) {
        ui.show(VIEW_ALIASES[m[1]] || 'home');
        if (m[1] === 'spotify') { media.shownList = 'spotify'; renderMedia(); }
        return;
      }
      if (/^(?:abre|abrir|juega|jugar|quiero jugar)(?: un| el)? juego$/.test(text)) {
        ui.show('game');
        if (safety.locked()) reply('El juego espera a que te detengas. Un pasajero puede jugar con el Modo pasajero.');
        return;
      }
      if (/^(?:termina|terminar|cancela|cancelar|deten|detener|para|parar|finaliza|finalizar|sal de)(?: la| el)? (?:navegacion|ruta|guia|indicaciones)$/.test(text)) {
        if (nav.route) { nav.stop(); reply('Navegación terminada.'); } else reply('No estás navegando en este momento.');
        return;
      }
      if (/(cuanto falta|cuanto me falta|a que hora llego|a que hora llegamos|cuando llego|cuando llegamos|tiempo de llegada|cuanto tiempo falta)/.test(text)) { reply(nav.etaSentence()); return; }
      if (/^(?:llevame|llevanos|navega|navegar|vamos|ir|ve|guiame|como llego|ruta)(?: hacia| a| al| hasta)? /.test(text)) {
        const t = tail(/^(?:ll[eé]vame|ll[eé]vanos|navega|navegar|vamos|ir|ve|gu[ií]ame|c[oó]mo llego|ruta)(?:\s+(?:hacia|a|al|hasta))?\s+(.+)$/i);
        if (t) { await this.navigateTo(t); return; }
      }
      if (/^(?:llama|llamar|marca|marcar|telefonea)(?: a)? /.test(text)) { phone.callByVoice(tail(/^(?:llama|llamar|marca|marcar|telefonea)(?:\s+a)?\s+(.+)$/i), reply); return; }
      if (/^(?:(?:envia|enviar|manda|mandar|escribe|escribir)(?:le)?(?: un)? (?:mensaje|texto)? ?a) /.test(text)) { phone.textByVoice(tail(/\s+a\s+(.+)$/i), reply); return; }
      if (/^(?:pausa|pausar|deten|detener|para|parar|silencio|calla|apaga)(?: la| el)?(?: musica| audio| radio| cancion)?$/.test(text)) { media.pause(); return; }
      if (/^(?:siguiente|salta|saltar|otra|proxima|cambia)(?: cancion| tema| emisora)?$/.test(text)) { media.next(); return; }
      if (/^(?:anterior|atras|regresa|vuelve)(?: cancion| tema| emisora)?$/.test(text)) { media.prev(); return; }
      if (/^(?:reproduce|reproducir|play|continua|continuar|sigue|seguir|pon musica|pon algo|dale)(?: la| el)?(?: musica| audio| radio| cancion)?$/.test(text)) { media.play(); return; }
      if (/^(?:pon|ponme|reproduce|reproducir|toca|busca|escuchar|quiero escuchar) /.test(text)) {
        media.playByVoice(tail(/^(?:pon|ponme|reproduce|reproducir|toca|busca|escuchar|quiero escuchar)\s+(?:la |el |a |una |un )?(.+)$/i), reply); return;
      }
      if (/(mi auto|mi carro|mantenimiento|revision|rtv|seguro|soat|kilometraje|llantas|matricula)/.test(text)) { reply(carSentence()); return; }
      if (/(clima|tiempo hace|temperatura|afuera|llueve|lluvia|lloviendo|frio|calor)/.test(text)) { reply(weather.sentence()); return; }
      if (/(que hora|la hora)/.test(text)) { reply(`Son las ${fmt.time(new Date())}`.replace(/\.?$/, '.')); return; }
      if (/(que velocidad|a cuanto voy|mi velocidad|que tan rapido)/.test(text)) { reply(`Vas a ${fmt.speed(gps.pos?.speed)} ${imperial() ? 'millas por hora' : 'kilómetros por hora'}.`); return; }
      if (/modo (?:noche|nocturno|oscuro)/.test(text)) { setSetting('theme', 'night'); reply('Modo noche activado.'); return; }
      if (/modo (?:dia|claro)/.test(text)) { setSetting('theme', 'day'); reply('Modo día activado.'); return; }
      reply(`No entendí “${raw}”. Prueba “llévame a…”, “pon…”, “llamar a…” o “¿cómo está el clima?”.`);
    },
    async navigateTo(target) {
      const t = target.replace(/^(?:the|a|la|el|al)\s+/i, '').trim();
      const tn = t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const placeKey = /^(?:home|casa|mi casa|la casa|hogar|mi hogar)$/.test(tn) ? 'home' : /^(?:work|trabajo|mi trabajo|el trabajo|oficina|la oficina|mi oficina)$/.test(tn) ? 'work' : null;
      if (placeKey) {
        const place = state.places[placeKey];
        if (!place) { this.reply(`Aún no guardaste la dirección de tu ${placeKey === 'home' ? 'casa' : 'trabajo'}. Búscala en el mapa y toca Guardar como ${placeKey === 'home' ? 'Casa' : 'Trabajo'}.`); return; }
        await nav.plan(place, { start: true });
        return;
      }
      const recent = state.recents.find((d) => d.name.toLowerCase() === t);
      if (recent) { await nav.plan(recent, { start: true }); return; }
      try {
        const results = await nav.search(t);
        if (!results.length) { this.reply(`No encontré ${target}.`); return; }
        await nav.plan(results[0], { start: true });
      } catch (e) {
        this.reply(`La búsqueda no funciona ahora: ${e.message}.`);
      }
    },
  };

  const voice = {
    SR: window.SpeechRecognition || window.webkitSpeechRecognition,
    rec: null,
    listening: false,
    open() {
      $('#voice').hidden = false;
      $('#voiceInput').value = '';
      if (this.SR) this.listen();
      else this.setText(speech.supported ? 'Aquí no se puede usar la voz. Escribe un comando abajo.' : 'Escribe un comando abajo.');
    },
    close() {
      const rec = this.rec;
      this.rec = null; // detach first so a late onend can't run a half-heard command
      if (rec) { try { rec.abort(); } catch (e) { /* noop */ } }
      this.listening = false;
      this.setListening(false);
      $('#voice').hidden = true;
    },
    setText(t) { $('#voiceText').textContent = t; },
    setListening(on) {
      $('#voiceOrb').classList.toggle('is-listening', on);
      $('#micBtn').classList.toggle('is-listening', on);
    },
    listen() {
      if (speech.supported) speechSynthesis.cancel();
      const rec = new this.SR();
      this.rec = rec;
      rec.lang = 'es-EC';
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      let finalText = '';
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
        }
        this.setText(finalText || interim || 'Escuchando…');
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') this.setText('El micrófono está bloqueado. Escribe el comando.');
        else if (e.error === 'no-speech') this.setText('No escuché nada. Toca el micrófono para intentar de nuevo.');
        else if (e.error !== 'aborted') this.setText(`Error de voz: ${e.error}`);
      };
      rec.onend = () => {
        if (this.rec !== rec) return;
        this.listening = false;
        this.setListening(false);
        const said = finalText.trim();
        if (said) {
          $('#voice').hidden = true;
          commands.run(said);
        }
      };
      try {
        rec.start();
        this.listening = true;
        this.setListening(true);
        this.setText('Escuchando…');
      } catch (e) {
        this.setText('No se pudo iniciar el micrófono. Escribe un comando abajo.');
      }
    },
  };

  // ------------------------------------------------------------------ settings
  function setSetting(key, value) {
    state.settings[key] = value;
    save();
    switch (key) {
      case 'units':
        renderCar();
        weather.lastAt = 0;
        if (gps.pos) weather.maybeRefresh(gps.pos);
        break;
      case 'theme':
        ui.applyTheme();
        break;
      case 'wakeLock':
        wake.sync();
        break;
      case 'passenger':
        safety.apply();
        break;
      case 'badgeTitle':
      case 'badgeSub':
        renderBadge();
        break;
      case 'simulate':
        if (value) sim.start(); else sim.stop();
        break;
      default:
        break;
    }
    bus.emit('settings');
  }

  // ================================================================== RENDERING
  const clockFmt = new Intl.DateTimeFormat('es-EC', { hour: 'numeric', minute: '2-digit' });
  function renderClock() {
    const parts = clockFmt.formatToParts(new Date());
    const period = parts.filter((x) => x.type === 'dayPeriod').map((x) => x.value).join('');
    const main = parts.filter((x) => x.type !== 'dayPeriod').map((x) => x.value).join('').trim();
    $('#railClock').innerHTML = `${esc(main)}${period ? `<small>${esc(period)}</small>` : ''}`;
    $('#heroClock').innerHTML = `${esc(main)}${period ? `<small>${esc(period)}</small>` : ''}`;
    $('#heroDate').textContent = (d => d.charAt(0).toUpperCase() + d.slice(1))(new Date().toLocaleDateString('es-EC', { weekday: 'long', day: 'numeric', month: 'long' }));
  }

  const GPS_LABEL = { idle: 'GPS apagado', searching: 'GPS…', ok: 'GPS', denied: 'Sin GPS', unsupported: 'Sin GPS', sim: 'GPS simulado' };
  function renderGpsStatus() {
    const chip = $('#gpsChip');
    chip.dataset.state = gps.status;
    let label = GPS_LABEL[gps.status] || 'GPS';
    chip.querySelector('span').textContent = label;
    chip.title = gps.status === 'ok' && gps.pos?.accuracy != null ? `Accuracy ±${fmt.accuracy(gps.pos.accuracy)}` : label;
  }

  function renderNet() {
    const on = navigator.onLine !== false;
    const chip = $('#netChip');
    chip.dataset.state = on ? 'ok' : 'offline';
    chip.querySelector('span').textContent = on ? 'En línea' : 'Sin conexión';
  }

  function renderSpeed() {
    const p = gps.pos;
    $('#speedVal').textContent = fmt.speed(p?.speed);
    $('#speedUnit').textContent = fmt.speedUnit();
    $('#headingVal').textContent = p?.heading != null ? `${compass(p.heading)} · ` : '';
    let acc = 'Esperando GPS…';
    if (gps.status === 'denied') acc = 'Ubicación bloqueada';
    else if (gps.status === 'unsupported') acc = 'Este dispositivo no tiene GPS';
    else if (gps.status === 'sim') acc = 'Posición simulada';
    else if (p?.accuracy != null) acc = `Accuracy ±${fmt.accuracy(p.accuracy)}`;
    $('#gpsAccuracy').textContent = acc;
    const trip = imperial() ? gps.trip / 1609.344 : gps.trip / 1000;
    $('#tripVal').textContent = `${trip.toFixed(1)} ${imperial() ? 'mi' : 'km'}`;
  }

  function destButton(kind, place, iconName, title) {
    const sub = place ? (place.detail || place.name) : 'Toca para definir';
    return `<button class="dest" data-dest="${kind}">${icon(iconName)}<span class="dest-text"><span class="dest-name">${esc(title)}</span><span class="dest-sub">${esc(sub)}</span></span></button>`;
  }

  function renderHomeNav() {
    const box = $('#homeNav');
    if (nav.active && nav.route) {
      const u = nav.lastUpdate;
      const ic = stepIcon(u?.step);
      box.innerHTML = `
        <div class="nav-live">
          <span class="nav-live-icon"><svg class="ic" style="transform:rotate(${ic.rot}deg)"><use href="#i-${ic.name}"/></svg></span>
          <div class="nav-live-body">
            <div class="nav-live-dist">${u ? fmt.dist(u.dist) : '–'}</div>
            <div class="nav-live-text">${esc(u?.step?.text || 'Starting…')}</div>
          </div>
        </div>`;
    } else {
      box.innerHTML = '<div class="nav-title">Navegar</div><div class="nav-sub">¿A dónde vamos?</div>';
    }
    renderQuick();
  }

  // Home / Work / recent places under the Maps search box.
  function renderQuick() {
    const box = $('#quickDests');
    if (!box) return;
    const hide = !!nav.route || !$('#results').hidden;
    box.hidden = hide;
    if (hide) return;
    const parts = [
      destButton('home', state.places.home, 'home', 'Casa'),
      destButton('work', state.places.work, 'work', 'Trabajo'),
    ];
    state.recents.slice(0, 4).forEach((d, i) => {
      parts.push(`<button class="dest" data-dest="recent:${i}">${icon('clock')}<span class="dest-text"><span class="dest-name">${esc(d.name)}</span><span class="dest-sub">${esc(d.detail || '')}</span></span></button>`);
    });
    box.innerHTML = parts.join('');
  }

  function renderGuide() {
    const g = $('#guide');
    const u = nav.lastUpdate;
    if (!nav.active || !nav.route) { g.hidden = true; return; }
    g.hidden = false;
    const ic = stepIcon(u?.step);
    const use = $('#guideIcon use');
    use.setAttribute('href', `#i-${ic.name}`);
    $('#guideIcon').style.transform = `rotate(${ic.rot}deg)`;
    $('#guideDist').textContent = u ? fmt.dist(u.dist) : '–';
    $('#guideText').textContent = u?.step?.text || 'Iniciando ruta…';
    const then = $('#guideThen');
    if (u?.then && u.step && u.then.at - u.step.at < 400) {
      then.hidden = false;
      then.textContent = `Luego ${lowerFirst(u.then.text)}`;
    } else {
      then.hidden = true;
    }
    $('#guideArrive').textContent = u ? fmt.time(u.arrival) : '--:--';
    $('#guideLeft').textContent = u ? `${fmt.dist(u.remaining)} · ${fmt.duration(u.remainingSec)}` : '';
    $('#guideBar').style.transform = `scaleX(${u ? u.frac.toFixed(3) : 0})`;
  }

  function renderRouteCard() {
    const card = $('#routeCard');
    const r = nav.route;
    // While guiding, the banner carries ETA + End, so keep the map clear.
    if (!r || !nav.dest || nav.active) { card.hidden = true; return; }
    card.hidden = false;
    $('#routeName').textContent = nav.dest.name;
    const arrive = new Date(Date.now() + (nav.lastUpdate?.remainingSec ?? r.duration) * 1000);
    $('#routeMeta').textContent = `${fmt.duration(nav.lastUpdate?.remainingSec ?? r.duration)} · ${fmt.dist(nav.lastUpdate?.remaining ?? r.total)} · llegada ${fmt.time(arrive)}`;
    const start = $('#routeStart');
    start.textContent = nav.active ? 'Terminar ruta' : 'Iniciar';
    start.classList.toggle('btn-go', !nav.active);
    start.classList.toggle('btn-danger', nav.active);
    const { lat, lon } = nav.dest;
    $('#handoffGoogle').href = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;
    $('#handoffWaze').href = `https://waze.com/ul?ll=${lat},${lon}&navigate=yes`;
    $('#handoffApple').href = `https://maps.apple.com/?daddr=${lat},${lon}&dirflg=d`;
  }

  function renderResults(list, message) {
    const ul = $('#results');
    setTimeout(renderQuick, 0);
    if (!list && !message) { ul.hidden = true; ul.innerHTML = ''; return; }
    ul.hidden = false;
    if (message) { ul.innerHTML = `<li class="r-empty">${esc(message)}</li>`; return; }
    if (!list.length) { ul.innerHTML = '<li class="r-empty">No encontré lugares. Prueba agregando la ciudad.</li>'; return; }
    ul.innerHTML = list.map((r, i) => {
      const d = gps.pos?.lat != null ? fmt.dist(haversine([gps.pos.lat, gps.pos.lon], [r.lat, r.lon])) : '';
      return `<li><button data-result="${i}">${icon('pin')}<span class="r-text"><span class="r-name">${esc(r.name)}</span><span class="r-sub">${esc(r.detail)}</span></span><span class="r-dist">${d}</span></button></li>`;
    }).join('');
  }

  function artFor(item) {
    if (!item) return icon('music');
    if (item.cover) return `<img src="${esc(item.cover)}" alt="" onerror="this.remove()">`;
    return esc((item.title.trim()[0] || '♪').toUpperCase());
  }
  function artColor(item) {
    if (!item) return '';
    if (item.cover) return '#fff';
    let h = 0;
    for (const c of item.title) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `linear-gradient(135deg, hsl(${h} 65% 45%), hsl(${(h + 50) % 360} 70% 30%))`;
  }

  function renderMedia() {
    const it = media.current;
    const playing = media.isPlaying();
    const isYT = it?.kind === 'youtube';
    document.body.classList.toggle('is-playing', playing);
    document.body.classList.toggle('yt-active', isYT);
    $$('[data-media="toggle"] use').forEach((u) => u.setAttribute('href', playing ? '#i-pause' : '#i-play'));
    for (const [art, title, sub] of [['#homeArt', '#homeTitle', '#homeSub'], ['#npArt', '#npTitle', '#npSub']]) {
      $(art).innerHTML = artFor(it);
      $(art).style.background = artColor(it);
      $(title).textContent = it ? ((isYT && yt.title) || it.title) : 'Nada en reproducción';
      $(sub).textContent = it ? (it.kind === 'spotify' ? `Spotify · ${it.artist}` : it.kind === 'radio' ? (it.artist && it.artist !== 'Radio' ? it.artist : 'Radio en vivo') : (isYT ? `YouTube Music · ${it.title}` : it.artist)) : (art === '#homeArt' ? 'Elige una emisora en Radio' : 'Elige una emisora o canción');
    }
    const open = $('#ytOpen');
    open.hidden = !isYT;
    if (isYT) open.href = youTubeMusicUrl(it.yt);
    requestAnimationFrame(() => ytDock.place());
    document.body.classList.toggle('sp-active', it?.kind === 'spotify');
    $('#homeMediaSource').textContent = it ? (it.kind === 'spotify' ? 'Spotify' : it.kind === 'radio' && it.station ? 'TuneIn · en vivo' : it.kind === 'radio' ? 'Radio en vivo' : 'En reproducción') : 'En reproducción';
    $('#seekWrap').hidden = !(it && it.kind === 'file' && Number.isFinite(media.audio.duration));

    // list
    const list = media.shownList;
    $$('.tab').forEach((t) => {
      const on = t.dataset.list === list;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', String(on));
    });
    $('#tiPanel').hidden = list !== 'tunein';
    $('#mediaList').hidden = list === 'tunein';
    if (list === 'tunein') { if (!tunein.loaded && !tunein.loading) tunein.show('local'); else tunein.render(); }
    $('#libraryFoot').hidden = list !== 'library';
    $('#stationForm').hidden = list !== 'radio';
    $('#ytForm').hidden = list !== 'youtube';
    const items = list === 'tunein' ? [] : media.items(list);
    const ul = $('#mediaList');
    if (!items.length) {
      ul.innerHTML = `<li class="empty">${({
        radio: 'Aún no tienes emisoras. Agrega el enlace de transmisión de tu emisora favorita.',
        youtube: 'Aún no hay YouTube Music. Pega abajo el enlace de una playlist, álbum o canción.',
      })[list] || 'Aún no hay música. Agrega archivos de audio de este dispositivo.'}</li>`;
    } else {
      ul.innerHTML = items.map((x, i) => `
        <li>
          <button class="row-main${it && it.id === x.id ? ' is-current' : ''}" data-play="${i}">
            ${icon(({ radio: 'radio', youtube: 'play' })[list] || 'music')}
            <span class="row-text"><span class="row-name">${esc(x.title)}</span><span class="row-sub">${esc(list === 'radio' ? x.src : x.artist)}</span></span>
          </button>
          <button class="icon-btn row-del" style="display:grid" data-remove="${esc(x.id)}" aria-label="Remove ${esc(x.title)}">${icon('x')}</button>
        </li>`).join('');
    }
    renderMediaTime();
  }

  function renderMediaTime() {
    const a = media.audio;
    const bar = $('#homeProgress');
    if (media.current?.kind === 'spotify') {
      bar.classList.remove('is-live');
      bar.style.width = `${spotify.dur > 0 ? clamp((spotify.pos / spotify.dur) * 100, 0, 100) : 0}%`;
      return;
    }
    const live = media.current?.kind === 'radio';
    bar.classList.toggle('is-live', live && !a.paused);
    bar.style.width = live ? '' : `${media.current && a.duration > 0 ? clamp((a.currentTime / a.duration) * 100, 0, 100) : 0}%`;
    if ($('#seekWrap').hidden) return;
    const seek = $('#seek');
    if (!seek.matches(':active')) {
      seek.max = String(Math.max(1, Math.floor(a.duration || 1)));
      seek.value = String(Math.floor(a.currentTime || 0));
    }
    $('#seekCur').textContent = fmt.clock(a.currentTime);
    $('#seekDur').textContent = fmt.clock(a.duration);
  }

  function renderPhone() {
    const ul = $('#favList');
    ul.classList.toggle('is-editing', phone.editing);
    $('#favEdit').textContent = phone.editing ? 'Listo' : 'Editar';
    if (!state.favorites.length) {
      ul.innerHTML = '<li class="empty">Aún no hay favoritos. Agrega a quienes más llamas y luego di “llamar a …” mientras manejas.</li>';
    } else {
      ul.innerHTML = state.favorites.map((f) => `
        <li>
          <button class="row-main" data-call="${esc(f.id)}">${icon('phone')}<span class="row-text"><span class="row-name">${esc(f.name)}</span><span class="row-sub">${esc(f.number)}</span></span></button>
          <button class="icon-btn" data-sms="${esc(f.id)}" aria-label="Message ${esc(f.name)}">${icon('msg')}</button>
          <button class="icon-btn row-del" data-unfav="${esc(f.id)}" aria-label="Remove ${esc(f.name)}">${icon('x')}</button>
        </li>`).join('');
    }
    $('#dialOut').textContent = phone.dial;
  }

  function weatherIcon(code, isDay) {
    if (code == null) return 'cloud';
    if (code <= 1) return isDay === false ? 'moon' : 'sun';
    if (code <= 3) return 'cloud';
    if (code === 45 || code === 48) return 'fog';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if (code >= 95) return 'storm';
    return 'rain';
  }

  function renderWeather() {
    const w = weather.data;
    $('#wxIcon use').setAttribute('href', `#i-${weatherIcon(w?.code, weather.isDay)}`);
    if (!w) {
      $('#wxTemp').textContent = '–';
      $('#wxDesc').textContent = gps.pos ? 'Cargando…' : 'Ubicando…';
      return;
    }
    $('#wxTemp').textContent = `${Math.round(w.temp)}°`;
    $('#wxDesc').textContent = weather.placeName || weather.describe(w.code);
    $('#weatherGlance').title = `${weather.describe(w.code)}, ${Math.round(w.temp)}${w.tempUnit}, wind ${Math.round(w.wind)} ${w.windUnit}`;
  }

  function renderBadge() {
    const custom = (state.settings.badgeTitle || '').trim();
    const t = (custom && custom !== 'DriveDeck') ? custom : ''; // sin título si no pones un nombre
    const sub = (state.settings.badgeSub || '').trim();
    $('#badgeTitle').textContent = t;
    $('#badgeTitle').hidden = !t;
    $('#badgeSub').textContent = sub;
    $('#badgeSub').hidden = !sub;
  }

  function renderSettings() {
    const s = state.settings;
    for (const id of ['badgeTitleInput', 'badgeSubInput']) {
      const el = $(`#${id}`);
      if (el && document.activeElement !== el) el.value = s[el.name] || '';
    }
    $('#wallpaperState').textContent = wallpaper.get() ? 'Tu foto' : 'Paisaje de invierno incluido';
    $$('#view-settings input[type="radio"]').forEach((r) => { r.checked = String(s[r.name]) === r.value; });
    $$('#view-settings input[type="checkbox"]').forEach((c) => { c.checked = !!s[c.name]; });
    $('#homePlace').textContent = state.places.home ? state.places.home.name : 'Sin definir. Busca un lugar y toca Guardar como Casa.';
    $('#workPlace').textContent = state.places.work ? state.places.work.name : 'Sin definir. Busca un lugar y toca Guardar como Trabajo.';
    $$('[data-clear-place]').forEach((b) => { b.disabled = !state.places[b.dataset.clearPlace]; });
  }

  // ================================================================== MY CAR
  const CAR_DATES = [['service', 'Mantenimiento'], ['inspection', 'Revisión'], ['insurance', 'Seguro']];
  function daysUntil(iso) {
    if (!iso) return null;
    const d = new Date(`${iso}T00:00:00`);
    if (Number.isNaN(d.getTime())) return null;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Math.round((d - today) / 864e5);
  }
  function dueText(days, iso) {
    if (days < 0) return `vencido hace ${-days} día${days === -1 ? '' : 's'}`;
    if (days === 0) return 'due today';
    if (days === 1) return 'due tomorrow';
    if (days < 60) return `in ${days} days`;
    return `el ${new Date(`${iso}T00:00:00`).toLocaleDateString('es-EC', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }
  // Compact wording for the small home card.
  function shortDue(days, iso) {
    if (days < 0) return 'overdue';
    if (days === 0) return 'today';
    if (days === 1) return 'tomorrow';
    if (days < 60) return `in ${days} days`;
    return new Date(`${iso}T00:00:00`).toLocaleDateString('es-EC', { day: 'numeric', month: 'short' });
  }
  function carReminders() {
    return CAR_DATES
      .map(([k, label]) => ({ k, label, iso: state.car[k], days: daysUntil(state.car[k]) }))
      .filter((r) => r.days != null)
      .sort((a, b) => a.days - b.days);
  }
  function carMileage() {
    const n = parseInt(String(state.car.mileage || '').replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) ? `${n.toLocaleString()} ${imperial() ? 'mi' : 'km'}` : '';
  }
  function carSentence() {
    const name = (state.car.model || '').trim();
    const rem = carReminders();
    if (!name && !rem.length) return 'Agrega tu auto en la pantalla Mi auto y te recordaré mantenimientos y renovaciones.';
    if (!rem.length) return `Aún no tengo fechas para tu ${name}. Agrégalas en la pantalla Mi auto.`;
    return `${rem.map((r) => `${r.label} ${dueText(r.days, r.iso)}`).join('. ')}.`;
  }
  function renderCar() {
    const c = state.car;
    const name = (c.model || '').trim();
    const rem = carReminders();
    const next = rem[0];
    const miles = carMileage();

    $('#carCardTitle').textContent = name || 'Mi auto';
    $('#carCardSub').textContent = next ? `${next.label} ${shortDue(next.days, next.iso)}` : (miles || c.plate || (name ? 'Datos del vehículo' : 'Agrega tu auto'));
    $('#carCard').classList.toggle('is-warn', !!next && next.days >= 0 && next.days <= 30);
    $('#carCard').classList.toggle('is-alert', !!next && next.days < 0);

    $('#carHeroName').textContent = [c.year, name].filter(Boolean).join(' ') || 'Mi auto';
    $('#carHeroSub').textContent = [c.plate, miles].filter(Boolean).join(' · ') || 'Agrega los datos de tu auto';
    $('#mileageLabel').textContent = `Mileage (${imperial() ? 'miles' : 'km'})`;
    const url = wallpaper.get();
    $('#carPhoto').style.backgroundImage = url ? `url("${url}")` : '';
    $('#carPhoto').classList.toggle('has-photo', !!url);
    $('#carPhotoAdjust').hidden = !url;
    $('#wallpaperAdjust').disabled = !url;
    $('#carReminders').innerHTML = rem.length
      ? rem.map((r) => `<li class="rem${r.days < 0 ? ' is-alert' : r.days <= 30 ? ' is-warn' : ''}"><span>${esc(r.label)}</span><b>${esc(dueText(r.days, r.iso))}</b></li>`).join('')
      : '<li class="rem-empty">Agrega las fechas de mantenimiento, revisión y seguro, y te avisaré cuando se acerquen.</li>';

    $$('#carForm [name]').forEach((el) => { if (document.activeElement !== el) el.value = c[el.name] || ''; });
    renderBadge();
  }

  // ================================================================== WALLPAPER
  // A snowy winter holiday scene drawn in code: watercolor sky, bare trees, a lit fir with presents.
  const SCENE_KEY = 'drivedeck:scene';
  const sceneName = () => { try { return localStorage.getItem(SCENE_KEY) || 'sleigh'; } catch (e) { return 'sleigh'; } };
  function drawWinter(g, W, H, dpr, day) {
    let seed = 1225;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const portrait = H > W;
    const hz = H * (portrait ? 0.36 : 0.42);           // where the snowy hills meet the sky
    const u = Math.min(W, H);

    // Sky with soft watercolor washes
    const sky = g.createLinearGradient(0, 0, 0, hz + H * 0.05);
    (day ? [[0, '#5f7fb8'], [0.55, '#8ea9d6'], [1, '#c9d7ec']]
         : [[0, '#0b1530'], [0.55, '#1f3566'], [1, '#4a6496']]).forEach(([o, c]) => sky.addColorStop(o, c));
    g.fillStyle = sky; g.fillRect(0, 0, W, hz + H * 0.06);
    for (let i = 0; i < 60; i++) {
      const x = rnd() * W, y = rnd() * hz, r = u * (0.08 + rnd() * 0.22);
      const wash = g.createRadialGradient(x, y, 0, x, y, r);
      const a = 0.05 + rnd() * 0.08;
      wash.addColorStop(0, day ? (rnd() < 0.5 ? `rgba(255,255,255,${a})` : `rgba(60,90,160,${a})`) : (rnd() < 0.5 ? `rgba(120,150,220,${a})` : `rgba(5,10,30,${a})`));
      wash.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = wash; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    if (!day) for (let i = 0; i < 140; i++) { g.fillStyle = `rgba(255,255,255,${0.2 + rnd() * 0.6})`; g.fillRect(rnd() * W, rnd() * hz * 0.8, 1.3 * dpr, 1.3 * dpr); }

    const snowCol = day ? '#f3f6fb' : '#c9d5ea', shade = day ? '#c6d3e8' : '#8496b8';
    // Far snowy hills
    const hill = (base, amp, col, ph) => {
      g.fillStyle = col; g.beginPath(); g.moveTo(0, H);
      for (let x = 0; x <= W; x += W / 80) g.lineTo(x, base + Math.sin(x / W * 5 + ph) * amp + Math.sin(x / W * 13 + ph * 2) * amp * 0.35);
      g.lineTo(W, H); g.closePath(); g.fill();
    };
    hill(hz - u * 0.03, u * 0.018, day ? '#dde6f3' : '#7f93b9', 1.3);

    // Bare trees with snow on the branches
    const tree = (x, y, len, ang, depth, w, col, snow) => {
      if (depth === 0 || len < 2 * dpr) return;
      const x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
      g.strokeStyle = col; g.lineWidth = Math.max(0.8 * dpr, w); g.lineCap = 'round';
      g.beginPath(); g.moveTo(x, y);
      g.quadraticCurveTo((x + x2) / 2 + (rnd() - 0.5) * len * 0.25, (y + y2) / 2, x2, y2); g.stroke();
      if (snow && w > 2.2 * dpr && Math.abs(Math.cos(ang)) > 0.35 && rnd() < 0.55) {
        g.strokeStyle = snowCol; g.lineWidth = Math.max(1.4 * dpr, w * 0.55);
        g.beginPath(); g.moveTo(x, y - w * 0.45); g.lineTo(x + (x2 - x) * 0.7, y + (y2 - y) * 0.7 - w * 0.45); g.stroke();
      }
      const n = depth > 5 ? 2 : 2 + (rnd() < 0.4 ? 1 : 0);
      for (let i = 0; i < n; i++) tree(x2, y2, len * (0.66 + rnd() * 0.16), ang + (rnd() - 0.5) * 1.1 + (i - (n - 1) / 2) * 0.42, depth - 1, w * 0.68, col, snow);
    };
    const farCol = day ? 'rgba(110,120,150,.55)' : 'rgba(40,52,82,.8)';
    for (let i = 0; i < 9; i++) { const x = rnd() * W; tree(x, hz - u * 0.02, u * (0.035 + rnd() * 0.03), -Math.PI / 2, 6, 1.6 * dpr, farCol, false); }

    hill(hz + u * 0.02, u * 0.025, snowCol, 4.1);
    const trunk = day ? '#5b4034' : '#2b2028';
    tree(W * 0.06, hz + u * 0.16, u * 0.14, -Math.PI / 2 + 0.08, 8, 8 * dpr, trunk, true);
    tree(W * 0.95, hz + u * 0.17, u * 0.15, -Math.PI / 2 - 0.08, 8, 9 * dpr, trunk, true);
    tree(W * 0.3, hz + u * 0.06, u * 0.08, -Math.PI / 2, 7, 4.5 * dpr, trunk, true);

    // Foreground snow with blue shadows
    g.fillStyle = snowCol; g.beginPath(); g.moveTo(0, H);
    for (let x = 0; x <= W; x += W / 60) g.lineTo(x, hz + u * 0.07 + Math.sin(x / W * 3.2 + 0.4) * u * 0.02);
    g.lineTo(W, H); g.closePath(); g.fill();
    g.strokeStyle = shade; g.lineWidth = 2 * dpr; g.lineCap = 'round';
    for (let i = 0; i < 14; i++) { const x = rnd() * W, y = hz + u * (0.1 + rnd() * 0.5), l = W * (0.05 + rnd() * 0.12);
      g.globalAlpha = 0.5; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + l / 2, y - u * 0.01, x + l, y + u * 0.004); g.stroke(); }
    g.globalAlpha = 1;

    // A decorated fir tree with string lights and a star
    const fx = W * (portrait ? 0.5 : 0.56), fb = hz + u * 0.05, fh = u * 0.22, fw = u * 0.13;
    g.fillStyle = day ? 'rgba(90,110,150,.25)' : 'rgba(0,0,0,.3)';
    g.beginPath(); g.ellipse(fx, fb + u * 0.006, fw * 0.85, u * 0.016, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#5a3b2b'; g.fillRect(fx - fw * 0.07, fb - u * 0.025, fw * 0.14, u * 0.03);
    const tiers = 4;
    for (let t = 0; t < tiers; t++) {
      const top = fb - fh + t * fh * 0.2, bot = fb - u * 0.02 - (tiers - 1 - t) * fh * 0.16;
      const half = fw * (0.38 + t * 0.2);
      g.fillStyle = t % 2 ? '#1f6b45' : '#245e3f';
      g.beginPath(); g.moveTo(fx, top); g.quadraticCurveTo(fx - half * 0.4, bot - (bot - top) * 0.3, fx - half, bot);
      g.quadraticCurveTo(fx, bot + u * 0.012, fx + half, bot); g.quadraticCurveTo(fx + half * 0.4, bot - (bot - top) * 0.3, fx, top); g.fill();
      g.fillStyle = snowCol; g.beginPath(); g.ellipse(fx - half * 0.45, bot - u * 0.006, half * 0.32, u * 0.006, -0.15, 0, Math.PI * 2); g.fill();
    }
    const bulbs = ['#ff4d4d', '#ffd23f', '#3ddc97', '#4dabff', '#c77dff', '#ff8c42'];
    for (let r = 0; r < 4; r++) {
      const y0 = fb - fh * (0.78 - r * 0.19), half = fw * (0.22 + r * 0.17);
      for (let k = 0; k <= 7; k++) {
        const tt = k / 7, x = fx - half + tt * half * 2, y = y0 + Math.sin(tt * Math.PI) * u * 0.018;
        const c = bulbs[(k + r) % bulbs.length], rr = 2.4 * dpr;
        const gl = g.createRadialGradient(x, y, 0, x, y, rr * (day ? 3 : 5));
        gl.addColorStop(0, c); gl.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = gl; g.globalAlpha = day ? 0.5 : 0.8; g.beginPath(); g.arc(x, y, rr * (day ? 3 : 5), 0, Math.PI * 2); g.fill();
        g.globalAlpha = 1; g.fillStyle = c; g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fill();
      }
    }
    // star
    const sy = fb - fh - u * 0.012, sr = u * 0.02;
    g.fillStyle = '#ffd23f'; g.beginPath();
    for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, r = i % 2 ? sr * 0.45 : sr; g.lineTo(fx + Math.cos(a) * r, sy + Math.sin(a) * r); }
    g.closePath(); g.fill();
    if (!day) { const sg = g.createRadialGradient(fx, sy, 0, fx, sy, sr * 4); sg.addColorStop(0, 'rgba(255,220,120,.5)'); sg.addColorStop(1, 'rgba(255,220,120,0)'); g.fillStyle = sg; g.beginPath(); g.arc(fx, sy, sr * 4, 0, Math.PI * 2); g.fill(); }

    // Presents under the tree
    const gift = (x, w, h, box, rib) => { const y = fb - h;
      g.fillStyle = box; g.fillRect(x, y, w, h); g.fillStyle = rib; g.fillRect(x + w * 0.42, y, w * 0.16, h); g.fillRect(x, y + h * 0.38, w, h * 0.16);
      g.beginPath(); g.ellipse(x + w * 0.4, y - h * 0.08, w * 0.16, h * 0.1, -0.5, 0, Math.PI * 2); g.ellipse(x + w * 0.6, y - h * 0.08, w * 0.16, h * 0.1, 0.5, 0, Math.PI * 2); g.fill(); };
    gift(fx - fw * 0.95, u * 0.05, u * 0.04, '#d93a3a', '#3ddc97');
    gift(fx + fw * 0.45, u * 0.045, u * 0.05, '#2f8f5b', '#ffd23f');
    gift(fx + fw * 0.95, u * 0.035, u * 0.03, '#4d7cff', '#ffffff');

    // A cheerful snowman with a scarf and hat
    const mx = W * (portrait ? 0.22 : 0.4), my = hz + u * 0.075, mr = u * 0.045;
    g.fillStyle = day ? 'rgba(90,110,150,.22)' : 'rgba(0,0,0,.28)'; g.beginPath(); g.ellipse(mx, my + u * 0.004, mr * 1.3, u * 0.012, 0, 0, Math.PI * 2); g.fill();
    const ball = (cx, cy, r) => { const bg = g.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r);
      bg.addColorStop(0, '#ffffff'); bg.addColorStop(1, day ? '#cfdcee' : '#9fb0cf'); g.fillStyle = bg; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill(); };
    ball(mx, my - mr, mr); ball(mx, my - mr * 2.55, mr * 0.72); ball(mx, my - mr * 3.65, mr * 0.5);
    const hy = my - mr * 3.65;
    g.fillStyle = '#1c1c22'; g.fillRect(mx - mr * 0.55, hy - mr * 0.5, mr * 1.1, mr * 0.12); g.fillRect(mx - mr * 0.36, hy - mr * 1.05, mr * 0.72, mr * 0.58);
    g.fillStyle = '#d93a3a'; g.fillRect(mx - mr * 0.36, hy - mr * 0.6, mr * 0.72, mr * 0.12);
    g.fillStyle = '#1c1c22'; for (const dx of [-0.17, 0.17]) { g.beginPath(); g.arc(mx + dx * mr, hy - mr * 0.08, mr * 0.06, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = '#ff8c2a'; g.beginPath(); g.moveTo(mx, hy + mr * 0.02); g.lineTo(mx + mr * 0.5, hy + mr * 0.1); g.lineTo(mx, hy + mr * 0.14); g.fill();
    g.strokeStyle = '#1c1c22'; g.lineWidth = 1.4 * dpr; g.beginPath(); g.arc(mx, hy + mr * 0.12, mr * 0.2, 0.2 * Math.PI, 0.8 * Math.PI); g.stroke();
    g.fillStyle = '#d93a3a'; g.fillRect(mx - mr * 0.5, my - mr * 2.05 - mr * 0.12, mr, mr * 0.2);
    g.fillRect(mx + mr * 0.15, my - mr * 2.05, mr * 0.2, mr * 0.55);
    g.fillStyle = '#1c1c22'; for (const k of [0, 1, 2]) { g.beginPath(); g.arc(mx, my - mr * (2.7 - k * 0.32) + mr * 0.5, mr * 0.06, 0, Math.PI * 2); g.fill(); }
    g.strokeStyle = '#5b4034'; g.lineWidth = 2 * dpr;
    g.beginPath(); g.moveTo(mx - mr * 0.65, my - mr * 2.5); g.lineTo(mx - mr * 1.5, my - mr * 3.1); g.moveTo(mx - mr * 1.2, my - mr * 2.9); g.lineTo(mx - mr * 1.35, my - mr * 3.3);
    g.moveTo(mx + mr * 0.65, my - mr * 2.5); g.lineTo(mx + mr * 1.5, my - mr * 3.05); g.moveTo(mx + mr * 1.25, my - mr * 2.88); g.lineTo(mx + mr * 1.5, my - mr * 3.25); g.stroke();

    // Falling snow
    for (let i = 0; i < 220; i++) { const r = (0.6 + rnd() * 1.6) * dpr; g.fillStyle = `rgba(255,255,255,${0.35 + rnd() * 0.5})`; g.beginPath(); g.arc(rnd() * W, rnd() * H, r, 0, Math.PI * 2); g.fill(); }
  }

  // Noche de luna llena con el trineo de Santa cruzando el cielo y pinos nevados.
  function drawSleighNight(g, W, H, dpr) {
    let seed = 2412;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const portrait = H > W, u = Math.min(W, H);
    const mx = W * (portrait ? 0.62 : 0.55), my = H * (portrait ? 0.18 : 0.25), mr = u * (portrait ? 0.13 : 0.125);
    // Cielo
    const sky = g.createRadialGradient(mx, my, mr * 0.5, mx, my, Math.max(W, H) * 0.9);
    sky.addColorStop(0, '#5f86bd'); sky.addColorStop(0.25, '#2f5590'); sky.addColorStop(0.6, '#163463'); sky.addColorStop(1, '#0a1a38');
    g.fillStyle = sky; g.fillRect(0, 0, W, H);
    // Estrellas y destellos
    for (let i = 0; i < 380; i++) { const x = rnd() * W, y = rnd() * H * 0.62, r = (0.4 + rnd() * 1.2) * dpr;
      g.fillStyle = `rgba(255,255,255,${0.35 + rnd() * 0.6})`; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }
    const sparkle = (x, y, r) => { g.save(); g.translate(x, y); g.fillStyle = '#fff';
      const gl = g.createRadialGradient(0, 0, 0, 0, 0, r * 1.6); gl.addColorStop(0, 'rgba(255,255,255,.55)'); gl.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gl; g.beginPath(); g.arc(0, 0, r * 1.6, 0, Math.PI * 2); g.fill(); g.fillStyle = '#fff';
      g.beginPath(); for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4, rr = i % 2 ? r * 0.16 : r; g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr); } g.closePath(); g.fill(); g.restore(); };
    for (let i = 0; i < 14; i++) sparkle(rnd() * W, rnd() * H * 0.5, u * (0.008 + rnd() * 0.014));
    // Luna con halo
    for (const [k, a] of [[3.2, 0.10], [2.1, 0.18], [1.45, 0.3]]) { const h = g.createRadialGradient(mx, my, mr * 0.8, mx, my, mr * k);
      h.addColorStop(0, `rgba(230,240,255,${a})`); h.addColorStop(1, 'rgba(230,240,255,0)'); g.fillStyle = h; g.beginPath(); g.arc(mx, my, mr * k, 0, Math.PI * 2); g.fill(); }
    const mg = g.createRadialGradient(mx - mr * 0.3, my - mr * 0.3, mr * 0.1, mx, my, mr);
    mg.addColorStop(0, '#fffef6'); mg.addColorStop(0.7, '#f1f0e4'); mg.addColorStop(1, '#dcdfd6'); g.fillStyle = mg; g.beginPath(); g.arc(mx, my, mr, 0, Math.PI * 2); g.fill();
    g.save(); g.beginPath(); g.arc(mx, my, mr, 0, Math.PI * 2); g.clip();
    for (let i = 0; i < 16; i++) { const cx = mx + (rnd() - 0.5) * mr * 1.6, cy = my + (rnd() - 0.5) * mr * 1.6, cr = mr * (0.05 + rnd() * 0.16);
      g.fillStyle = `rgba(150,160,170,${0.08 + rnd() * 0.12})`; g.beginPath(); g.arc(cx, cy, cr, 0, Math.PI * 2); g.fill(); }
    g.restore();
    // Estela brillante del trineo
    const sx = mx - mr * 0.95, sy = my + mr * 0.42, S = mr * 0.9;
    for (let i = 0; i < 160; i++) { const t = rnd(), x = sx - S * 0.35 - t * W * 0.5, y = sy + S * 0.05 + Math.pow(t, 1.4) * H * 0.08 + (rnd() - 0.5) * u * 0.03 * (0.3 + t);
      const r = (0.6 + rnd() * 1.8) * dpr * (1 - t * 0.6); g.fillStyle = `rgba(220,235,255,${(1 - t) * (0.5 + rnd() * 0.5)})`; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }
    // Silueta: trineo, Santa y renos
    const ink = '#0b1830';
    g.fillStyle = ink; g.strokeStyle = ink; g.lineCap = 'round'; g.lineJoin = 'round';
    g.save(); g.translate(sx, sy); g.rotate(-0.08);
    // trineo
    g.beginPath(); g.moveTo(-S * 0.42, -S * 0.02); g.quadraticCurveTo(-S * 0.46, -S * 0.2, -S * 0.36, -S * 0.22); g.lineTo(-S * 0.3, -S * 0.12);
    g.lineTo(S * 0.02, -S * 0.12); g.quadraticCurveTo(S * 0.08, -S * 0.12, S * 0.08, -S * 0.04); g.lineTo(S * 0.02, S * 0.02); g.closePath(); g.fill();
    g.lineWidth = S * 0.02; g.beginPath(); g.moveTo(-S * 0.44, S * 0.07); g.lineTo(S * 0.06, S * 0.07); g.quadraticCurveTo(S * 0.15, S * 0.07, S * 0.13, -S * 0.01); g.stroke();
    g.beginPath(); g.moveTo(-S * 0.33, S * 0.02); g.lineTo(-S * 0.33, S * 0.07); g.moveTo(-S * 0.05, S * 0.02); g.lineTo(-S * 0.05, S * 0.07); g.stroke();
    // bolsa y Santa
    g.beginPath(); g.ellipse(-S * 0.3, -S * 0.2, S * 0.08, S * 0.1, -0.3, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.ellipse(-S * 0.12, -S * 0.17, S * 0.075, S * 0.085, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(-S * 0.1, -S * 0.28, S * 0.045, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.moveTo(-S * 0.14, -S * 0.3); g.quadraticCurveTo(-S * 0.12, -S * 0.42, -S * 0.2, -S * 0.39); g.lineTo(-S * 0.06, -S * 0.3); g.closePath(); g.fill();
    g.lineWidth = S * 0.018; g.beginPath(); g.moveTo(-S * 0.08, -S * 0.2); g.lineTo(S * 0.04, -S * 0.17); g.stroke();
    // riendas
    g.lineWidth = S * 0.008; g.beginPath(); g.moveTo(S * 0.04, -S * 0.17); g.quadraticCurveTo(S * 0.6, -S * 0.12, S * 1.32, -S * 0.36); g.stroke();
    // renos al galope
    const deer = (x, y, sc, ph) => { g.save(); g.translate(x, y); g.scale(sc, sc); g.rotate(-0.12);
      g.beginPath(); g.ellipse(0, 0, S * 0.12, S * 0.05, 0, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.moveTo(S * 0.08, -S * 0.02); g.lineTo(S * 0.15, -S * 0.12); g.lineTo(S * 0.18, -S * 0.1); g.lineTo(S * 0.12, 0); g.closePath(); g.fill();
      g.beginPath(); g.ellipse(S * 0.18, -S * 0.13, S * 0.045, S * 0.022, 0.3, 0, Math.PI * 2); g.fill();
      g.lineWidth = S * 0.012; g.beginPath();
      g.moveTo(S * 0.15, -S * 0.15); g.lineTo(S * 0.12, -S * 0.25); g.lineTo(S * 0.08, -S * 0.29); g.moveTo(S * 0.12, -S * 0.25); g.lineTo(S * 0.15, -S * 0.3);
      g.moveTo(S * 0.17, -S * 0.15); g.lineTo(S * 0.18, -S * 0.25); g.lineTo(S * 0.22, -S * 0.29); g.stroke();
      g.lineWidth = S * 0.02; g.beginPath();
      g.moveTo(S * 0.07, S * 0.02); g.lineTo(S * (0.17 + ph * 0.03), S * 0.08); g.lineTo(S * 0.24, S * 0.06);
      g.moveTo(S * 0.05, S * 0.03); g.lineTo(S * 0.12, S * 0.12);
      g.moveTo(-S * 0.08, S * 0.02); g.lineTo(-S * 0.2, S * 0.06); g.lineTo(-S * 0.26, S * 0.03);
      g.moveTo(-S * 0.06, S * 0.03); g.lineTo(-S * 0.14, S * 0.11); g.stroke();
      g.beginPath(); g.moveTo(-S * 0.12, -S * 0.01); g.lineTo(-S * 0.16, -S * 0.04); g.lineTo(-S * 0.13, 0.01); g.fill();
      g.restore(); };
    deer(S * 0.55, -S * 0.14, 1, 0); deer(S * 0.95, -S * 0.26, 1, 1); deer(S * 1.38, -S * 0.4, 1, 0);
    g.restore();
    // Bosque lejano
    const hz = H * (portrait ? 0.38 : 0.43);
    const pine = (x, base, h, col, snow) => { const w = h * 0.42, t = 5;
      g.fillStyle = col; g.fillRect(x - h * 0.02, base - h * 0.08, h * 0.04, h * 0.1);
      for (let i = 0; i < t; i++) { const top = base - h + i * h * 0.17, bot = base - h * 0.62 + i * h * 0.15, hw = w * (0.25 + i * 0.19);
        g.fillStyle = col; g.beginPath(); g.moveTo(x, top); g.quadraticCurveTo(x - hw * 0.4, bot - (bot - top) * 0.25, x - hw, bot); g.lineTo(x + hw, bot);
        g.quadraticCurveTo(x + hw * 0.4, bot - (bot - top) * 0.25, x, top); g.fill();
        if (snow) { g.fillStyle = 'rgba(225,236,250,.85)'; g.beginPath(); g.moveTo(x - hw, bot); g.quadraticCurveTo(x - hw * 0.4, bot - h * 0.035, x, bot - h * 0.02);
          g.quadraticCurveTo(x - hw * 0.2, bot - h * 0.005, x - hw * 0.55, bot + h * 0.008); g.closePath(); g.fill();
          g.beginPath(); g.moveTo(x + hw * 0.15, bot - h * 0.06); g.quadraticCurveTo(x + hw * 0.5, bot - h * 0.04, x + hw * 0.9, bot - h * 0.002); g.lineTo(x + hw * 0.6, bot + h * 0.004); g.closePath(); g.fill(); } } };
    for (let i = 0; i < 46; i++) { const x = rnd() * W; pine(x, hz + rnd() * u * 0.02, u * (0.05 + rnd() * 0.05), '#24477a', false); }
    // Colinas nevadas
    const hill = (base, amp, c1, c2, ph) => { const gr = g.createLinearGradient(0, base - amp, 0, H); gr.addColorStop(0, c1); gr.addColorStop(1, c2);
      g.fillStyle = gr; g.beginPath(); g.moveTo(0, H);
      for (let x = 0; x <= W; x += W / 90) g.lineTo(x, base + Math.sin(x / W * 4 + ph) * amp + Math.sin(x / W * 11 + ph) * amp * 0.3);
      g.lineTo(W, H); g.closePath(); g.fill(); };
    hill(hz + u * 0.02, u * 0.02, '#a9bfdc', '#6d8bb6', 0.8);
    for (let i = 0; i < 10; i++) { const x = W * (0.2 + rnd() * 0.6); pine(x, hz + u * (0.05 + rnd() * 0.03), u * (0.08 + rnd() * 0.06), '#1d3d6b', true); }
    hill(hz + u * 0.08, u * 0.03, '#dfe8f5', '#9fb6d6', 2.2);
    // Sendero
    g.strokeStyle = 'rgba(140,165,200,.7)'; g.lineWidth = 2.5 * dpr; g.beginPath(); g.moveTo(W * 0.3, hz + u * 0.11);
    g.bezierCurveTo(W * 0.36, hz + u * 0.14, W * 0.24, hz + u * 0.18, W * 0.34, H * 0.98); g.stroke();
    // Pinos grandes a los lados
    pine(W * 0.1, hz + u * 0.13, u * 0.3, '#16335c', true);
    pine(W * (portrait ? 0.86 : 0.86), hz + u * 0.14, u * 0.34, '#16335c', true);
    pine(W * 0.3, hz + u * 0.1, u * 0.14, '#1a3966', true);
    hill(hz + u * 0.13, u * 0.018, '#eef3fa', '#c3d3e8', 4.0);
    // Copos
    for (let i = 0; i < 140; i++) { const r = (0.6 + rnd() * 1.4) * dpr; g.fillStyle = `rgba(255,255,255,${0.3 + rnd() * 0.5})`; g.beginPath(); g.arc(rnd() * W, rnd() * H, r, 0, Math.PI * 2); g.fill(); }
  }

  // Íconos oficiales de las apps de la barra (Disney+, Spotify), pedidos a la App Store y guardados.
  const appLogos = {
    KEY: 'drivedeck:app-logos',
    load() {
      const btns = $$('.rail-app[data-store-id]');
      let cache = {}; try { cache = JSON.parse(localStorage.getItem(this.KEY) || '{}'); } catch (e) { /* vacío */ }
      const put = (id, url) => btns.filter((b) => b.dataset.storeId === id).forEach((b) => {
        const tile = b.querySelector('.app-tile'); if (!tile || tile.querySelector('.app-logo')) return;
        const im = document.createElement('img'); im.className = 'app-logo'; im.alt = ''; im.src = url; im.onerror = () => im.remove(); tile.appendChild(im); });
      btns.forEach((b) => { if (cache[b.dataset.storeId]) put(b.dataset.storeId, cache[b.dataset.storeId]); });
      const need = [...new Set(btns.map((b) => b.dataset.storeId))].filter((id) => !cache[id]);
      if (!need.length || !navigator.onLine) return;
      const cb = `__dd_logos_${Date.now()}`; const sc = document.createElement('script');
      window[cb] = (d) => { delete window[cb]; sc.remove();
        (d.results || []).forEach((r) => { const id = String(r.trackId); const url = (r.artworkUrl512 || r.artworkUrl100 || '').replace(/\/\d+x\d+bb\./, '/256x256bb.'); if (url) { cache[id] = url; put(id, url); } });
        try { localStorage.setItem(this.KEY, JSON.stringify(cache)); } catch (e) { /* noop */ } };
      sc.onerror = () => { delete window[cb]; sc.remove(); };
      sc.src = `https://itunes.apple.com/lookup?id=${need.join(',')}&country=EC&callback=${cb}`;
      document.head.appendChild(sc);
    },
  };

  // A dusk city skyline drawn in code (default), or a photo the driver picks.
  const skyline = {
    draw() {
      const cv = $('#skyline');
      if (!cv || cv.hidden) return;
      const box = cv.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(box.width * dpr);
      const H = Math.round(box.height * dpr);
      cv.width = W; cv.height = H;
      const g = cv.getContext('2d');
      const day = themeName() === 'day';
      if (sceneName() === 'sleigh') { drawSleighNight(g, W, H, dpr); return; }
      if (sceneName() === 'winter') { drawWinter(g, W, H, dpr, day); return; }
      let seed = 20261103;
      const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const portrait = H > W;
      const horizon = H * (portrait ? 0.36 : 0.52);
      const shore = horizon + H * (portrait ? 0.08 : 0.14);
      const u = Math.min(H, W * 0.62); // building height unit, so towers stay sane in portrait

      const sky = g.createLinearGradient(0, 0, 0, horizon);
      (day
        ? [[0, '#4f86c9'], [0.55, '#8fbbe6'], [1, '#e9dcc8']]
        : [[0, '#05070e'], [0.5, '#171c33'], [0.74, '#4c2638'], [0.9, '#b8542b'], [1, '#f39a48']]
      ).forEach(([o, c]) => sky.addColorStop(o, c));
      g.fillStyle = sky;
      g.fillRect(0, 0, W, horizon + 2);

      // drifting cloud banks
      for (let i = 0; i < 26; i++) {
        const cx = rnd() * W; const cy = horizon * (0.08 + rnd() * 0.8);
        const rx = W * (0.08 + rnd() * 0.22); const ry = u * (0.012 + rnd() * 0.03);
        const cg = g.createRadialGradient(cx, cy, 0, cx, cy, rx);
        const lit = cy > horizon * 0.55;
        const col = day ? 'rgba(255,255,255,' : (lit ? 'rgba(196,84,52,' : 'rgba(6,8,16,');
        cg.addColorStop(0, `${col}${day ? 0.55 : (lit ? 0.42 : 0.55)})`);
        cg.addColorStop(1, `${col}0)`);
        g.save(); g.translate(cx, cy); g.scale(1, ry / rx); g.translate(-cx, -cy);
        g.fillStyle = cg; g.beginPath(); g.arc(cx, cy, rx, 0, Math.PI * 2); g.fill(); g.restore();
      }

      // three layers of buildings, far to near; near ones get lit windows
      const city = document.createElement('canvas');
      city.width = W; city.height = Math.ceil(horizon);
      const c = city.getContext('2d');
      const layers = day
        ? [{ col: '#9db0c7', min: 0.03, max: 0.08 }, { col: '#7d90a8', min: 0.04, max: 0.11 }, { col: '#5d6d82', min: 0.03, max: 0.15 }]
        : [{ col: '#1c1f2e', min: 0.03, max: 0.08 }, { col: '#11131d', min: 0.04, max: 0.11 }, { col: '#07080d', min: 0.03, max: 0.15 }];
      const lights = [];
      layers.forEach((layer, li) => {
        let x = -W * 0.02;
        while (x < W) {
          const w = W * (0.014 + rnd() * 0.03);
          const tall = rnd() < (li === 2 ? 0.08 : 0.04);
          const h = u * (layer.min + rnd() * (layer.max - layer.min)) * (tall ? 1.9 : 1);
          const top = horizon - h;
          c.fillStyle = layer.col;
          c.fillRect(x, top, w, h + 2);
          if (tall) { // tapered crown and mast
            c.beginPath(); c.moveTo(x, top); c.lineTo(x + w / 2, top - h * 0.18); c.lineTo(x + w, top); c.fill();
            c.fillRect(x + w / 2 - 1 * dpr, top - h * 0.3, 2 * dpr, h * 0.14);
            if (!day) lights.push({ x: x + w / 2, y: top - h * 0.3, r: 2.2 * dpr, col: 'rgba(255,60,60,0.95)' });
          }
          if (li > 0 && !day) {
            const cw = 1.6 * dpr; const ch = 2.2 * dpr; const gap = 3.4 * dpr;
            for (let wy = top + gap * 2; wy < horizon - gap; wy += ch + gap) {
              for (let wx = x + gap; wx < x + w - cw; wx += cw + gap) {
                if (rnd() < (li === 2 ? 0.16 : 0.07)) {
                  c.fillStyle = rnd() < 0.8 ? `rgba(255,${190 + Math.floor(rnd() * 40)},120,${0.55 + rnd() * 0.45})` : 'rgba(190,220,255,0.7)';
                  c.fillRect(wx, wy, cw, ch);
                }
              }
            }
          }
          x += w + (rnd() < 0.3 ? W * 0.006 : 0);
        }
      });
      lights.forEach((l) => { c.fillStyle = l.col; c.beginPath(); c.arc(l.x, l.y, l.r, 0, Math.PI * 2); c.fill(); });
      g.drawImage(city, 0, 0);

      // water with a soft reflection of the city
      const water = g.createLinearGradient(0, horizon, 0, shore);
      (day ? [[0, '#6f8fae'], [1, '#3e5670']] : [[0, '#1a1420'], [1, '#05060a']]).forEach(([o, col]) => water.addColorStop(o, col));
      g.fillStyle = water;
      g.fillRect(0, horizon, W, shore - horizon);
      g.save();
      g.globalAlpha = day ? 0.25 : 0.38;
      g.translate(0, horizon * 2);
      g.scale(1, -1);
      g.drawImage(city, 0, 0, W, horizon, 0, horizon - (shore - horizon), W, shore - horizon);
      g.restore();
      // ripples
      for (let i = 0; i < 90; i++) {
        const y = horizon + rnd() * (shore - horizon);
        g.fillStyle = day ? 'rgba(255,255,255,0.18)' : `rgba(255,${150 + Math.floor(rnd() * 80)},100,${0.12 + rnd() * 0.25})`;
        g.fillRect(rnd() * W, y, W * (0.01 + rnd() * 0.05), 1.2 * dpr);
      }

      // quayside: wet tarmac catching the city glow
      const ground = g.createLinearGradient(0, shore, 0, H);
      (day ? [[0, '#5a6573'], [1, '#2b3139']] : [[0, '#121216'], [0.4, '#09090c'], [1, '#030304']]).forEach(([o, col]) => ground.addColorStop(o, col));
      g.fillStyle = ground;
      g.fillRect(0, shore, W, H - shore);
      g.fillStyle = day ? 'rgba(255,255,255,0.35)' : 'rgba(255,190,120,0.55)';
      for (let x = W * 0.02; x < W; x += W * 0.06) g.fillRect(x, shore - 1.5 * dpr, 1.5 * dpr, 1.5 * dpr); // railing lights
      const glare = g.createRadialGradient(W * 0.6, shore + (H - shore) * 0.15, 0, W * 0.6, shore, W * 0.5);
      glare.addColorStop(0, day ? 'rgba(255,255,255,0.12)' : 'rgba(255,140,70,0.16)');
      glare.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = glare;
      g.fillRect(0, shore, W, H - shore);
    },
  };

  const WP_KEY = 'drivedeck:wallpaper';
  const wallpaper = {
    get() { try { return localStorage.getItem(WP_KEY); } catch (e) { return null; } },
    apply() {
      const url = this.get();
      const photo = $('#wallpaperPhoto');
      photo.hidden = !url;
      photo.style.backgroundImage = url ? `url("${url}")` : '';
      $('#skyline').hidden = !!url;
      if (!url) skyline.draw();
      photoFrame.setImage(url);
      renderCar();
    },
    async pick(file) {
      if (!(file.type || '').startsWith('image/')) { ui.toast('Elige una foto (un archivo de imagen).'); return; }
      let url;
      try { url = await shrinkImage(file, 1600, 0.82); } catch (e) { ui.toast('No se pudo leer esa foto.'); return; }
      try { localStorage.setItem(WP_KEY, url); } catch (e) { ui.toast('Esa foto es muy grande para guardarla. Prueba con una más pequeña.'); return; }
      photoFrame.resetPos();
      this.apply();
      photoFrame.enter(); // straight into positioning so you can frame the new photo
    },
    reset() {
      try { localStorage.removeItem(WP_KEY); } catch (e) { /* noop */ }
      photoFrame.resetPos();
      this.apply();
    },
  };

  // Drag / pinch / slider to choose which part of the wallpaper photo shows.
  // Position is stored as the photo point at the screen centre (cx, cy: 0..1) plus a zoom factor.
  const WP_POS_KEY = 'drivedeck:wallpaper-pos';
  const DEFAULT_POS = { cx: 0.5, cy: 0.6, zoom: 1 };
  const photoFrame = {
    img: null,
    pos: { ...DEFAULT_POS },
    adjusting: false,
    pointers: new Map(),
    pinch: null,
    loadPos() {
      try {
        const p = JSON.parse(localStorage.getItem(WP_POS_KEY) || 'null');
        if (p && [p.cx, p.cy, p.zoom].every(Number.isFinite)) this.pos = { cx: clamp(p.cx, 0, 1), cy: clamp(p.cy, 0, 1), zoom: clamp(p.zoom, 1, 3) };
      } catch (e) { /* keep default */ }
    },
    savePos() { try { localStorage.setItem(WP_POS_KEY, JSON.stringify(this.pos)); } catch (e) { /* noop */ } },
    resetPos() {
      this.pos = { ...DEFAULT_POS };
      try { localStorage.removeItem(WP_POS_KEY); } catch (e) { /* noop */ }
    },
    setImage(url) {
      this.img = null;
      if (!url) return;
      const im = new Image();
      im.onload = () => { this.img = im; this.layout(); };
      im.src = url;
    },
    geometry() {
      const el = $('#wallpaperPhoto');
      const W = el.clientWidth;
      const H = el.clientHeight;
      if (!this.img || !W || !H) return null;
      const iw = this.img.naturalWidth;
      const ih = this.img.naturalHeight;
      const s = Math.max(W / iw, H / ih) * this.pos.zoom; // "cover", then zoom
      return { W, H, rw: iw * s, rh: ih * s };
    },
    layout() {
      const g = this.geometry();
      if (!g) return;
      // keep the photo covering the whole screen while honouring the chosen centre
      const left = clamp(g.W / 2 - this.pos.cx * g.rw, g.W - g.rw, 0);
      const top = clamp(g.H / 2 - this.pos.cy * g.rh, g.H - g.rh, 0);
      this.pos.cx = (g.W / 2 - left) / g.rw;
      this.pos.cy = (g.H / 2 - top) / g.rh;
      const el = $('#wallpaperPhoto');
      el.style.backgroundSize = `${g.rw.toFixed(1)}px ${g.rh.toFixed(1)}px`;
      el.style.backgroundPosition = `${left.toFixed(1)}px ${top.toFixed(1)}px`;
      $('#carPhoto').style.backgroundPosition = `${(this.pos.cx * 100).toFixed(1)}% ${(this.pos.cy * 100).toFixed(1)}%`;
    },
    moveBy(dx, dy) {
      const g = this.geometry();
      if (!g) return;
      this.pos.cx -= dx / g.rw;
      this.pos.cy -= dy / g.rh;
      this.layout();
    },
    zoomTo(z) {
      this.pos.zoom = clamp(z, 1, 3);
      this.layout();
      $('#wpZoom').value = String(this.pos.zoom);
    },
    enter() {
      if (!wallpaper.get()) { ui.toast('Primero elige una foto: Mi auto › Usar una foto de mi auto.'); return; }
      if (ui.view !== 'home') ui.show('home');
      this.adjusting = true;
      $('#stage').classList.add('is-adjusting');
      $('#wpAdjust').hidden = false;
      $('#wpZoom').value = String(this.pos.zoom);
      this.layout();
    },
    exit() {
      this.adjusting = false;
      this.pointers.clear();
      this.pinch = null;
      $('#stage').classList.remove('is-adjusting');
      $('#wpAdjust').hidden = true;
      this.savePos();
      ui.toast('Posición de la foto guardada.');
    },
    wire() {
      const surf = $('#wpAdjust');
      const pts = () => [...this.pointers.values()];
      surf.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.wp-bar')) return;
        try { surf.setPointerCapture(e.pointerId); } catch (err) { /* older Safari */ }
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pointers.size === 2) {
          const [a, b] = pts();
          this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: this.pos.zoom };
        }
      });
      surf.addEventListener('pointermove', (e) => {
        const p = this.pointers.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x;
        const dy = e.clientY - p.y;
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pointers.size === 1) this.moveBy(dx, dy);
        else if (this.pinch && this.pointers.size === 2) {
          const [a, b] = pts();
          this.zoomTo(this.pinch.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / this.pinch.d));
        }
      });
      const end = (e) => {
        this.pointers.delete(e.pointerId);
        if (this.pointers.size < 2) this.pinch = null;
      };
      surf.addEventListener('pointerup', end);
      surf.addEventListener('pointercancel', end);
      surf.addEventListener('wheel', (e) => {
        if (e.target.closest('.wp-bar')) return;
        e.preventDefault();
        this.zoomTo(this.pos.zoom * (e.deltaY < 0 ? 1.06 : 1 / 1.06));
      }, { passive: false });
      $('#wpZoom').addEventListener('input', (e) => this.zoomTo(Number(e.target.value)));
      $('#wpReset').addEventListener('click', () => { this.pos = { ...DEFAULT_POS }; this.zoomTo(1); });
      $('#wpDone').addEventListener('click', () => this.exit());
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.adjusting) this.exit(); });

      // Press and hold the open sky on the home screen to reposition the photo.
      const hero = $('.hero');
      let hold = null;
      let startPt = null;
      const cancel = () => { clearTimeout(hold); hold = null; };
      hero.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button, a, input') || !wallpaper.get()) return;
        startPt = { x: e.clientX, y: e.clientY };
        cancel();
        hold = setTimeout(() => { hold = null; this.enter(); }, 600);
      });
      hero.addEventListener('pointermove', (e) => {
        if (hold && startPt && Math.hypot(e.clientX - startPt.x, e.clientY - startPt.y) > 12) cancel();
      });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => hero.addEventListener(ev, cancel));
    },
  };

  // Downscale a picked photo so it fits comfortably in browser storage.
  function shrinkImage(file, maxSide, quality) {
    return new Promise((resolve, reject) => {
      const src = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(img.naturalWidth * k));
        cv.height = Math.max(1, Math.round(img.naturalHeight * k));
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        URL.revokeObjectURL(src);
        resolve(cv.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => { URL.revokeObjectURL(src); reject(new Error('decode failed')); };
      img.src = src;
    });
  }

  // Phone battery in the dock, where the browser shares it (Chrome on Android does; Safari doesn't).
  async function initBattery() {
    if (!navigator.getBattery) return;
    try {
      const b = await navigator.getBattery();
      const update = () => {
        const pct = Math.round(b.level * 100);
        $('#battery').hidden = false;
        $('#battFill').style.width = `${pct}%`;
        $('#battPct').textContent = `${pct}%`;
        $('#battery').classList.toggle('is-charging', b.charging);
        $('#battery').classList.toggle('is-low', b.level < 0.2 && !b.charging);
      };
      update();
      b.addEventListener('levelchange', update);
      b.addEventListener('chargingchange', update);
    } catch (e) { /* not available */ }
  }

  // ================================================================== INSTALL AS AN APP
  // Chrome / Edge offer a one-click install prompt; other browsers get the right instructions.
  const installer = {
    prompt: null,
    installed() {
      return ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']
        .some((m) => window.matchMedia && window.matchMedia(`(display-mode: ${m})`).matches) || navigator.standalone === true;
    },
    init() {
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        this.prompt = e;
        renderInstall();
      });
      window.addEventListener('appinstalled', () => {
        this.prompt = null;
        ui.toast('La app está instalada. Ábrela desde tu pantalla de inicio.', 6000);
        renderInstall();
      });
      renderInstall();
    },
    async run() {
      if (this.prompt) {
        const p = this.prompt;
        this.prompt = null;
        p.prompt();
        await p.userChoice.catch(() => null);
        renderInstall();
        return;
      }
      ui.toast(this.hint(), 8000);
    },
    hint() {
      const ua = navigator.userAgent;
      // iPads report themselves as a Mac in Safari; touch support gives them away.
      const iPadOS = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
      if (/iPhone|iPad|iPod/.test(ua) || iPadOS) return 'En Safari, toca Compartir (el cuadrado con flecha) y luego “Agregar a pantalla de inicio”.';
      if (/Android/.test(ua)) return 'Abre el menú del navegador (⋮) y toca “Instalar app” o “Agregar a pantalla de inicio”.';
      if (/Firefox\//.test(ua)) return 'Firefox no instala apps web. Abre esta página en Chrome o Edge y toca Instalar.';
      if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return 'En Safari, elige Archivo › Agregar al Dock.';
      return 'Toca el ícono de instalar al final de la barra de direcciones, o abre el menú del navegador y elige “Instalar”.';
    },
  };
  function renderInstall() {
    const btn = $('#installBtn');
    const label = $('#installState');
    if (installer.installed()) {
      btn.hidden = true;
      label.textContent = 'Funcionando como app instalada';
      return;
    }
    btn.hidden = false;
    btn.textContent = installer.prompt ? 'Instalar' : 'Cómo instalar';
    label.textContent = installer.prompt
      ? 'La pone en tu pantalla de inicio, en su propia ventana'
      : 'Agrégala a tu computadora o pantalla de inicio';
  }

  // Self-update: compare with version.json on the server; if newer, clear caches and reload once.
  async function checkForUpdate({ manual = false } = {}) {
    let remote = null;
    try {
      const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) remote = (await res.json()).build;
    } catch (e) { /* offline */ }
    if (!Number.isFinite(remote)) { if (manual) ui.toast('No se pudo buscar actualizaciones. ¿Tienes internet?'); return; }
    if (remote <= APP_BUILD) { if (manual) ui.toast(`Tienes la versión más reciente (${APP_VERSION}).`); return; }
    let already = null;
    try { already = sessionStorage.getItem('drivedeck:updatedTo'); sessionStorage.setItem('drivedeck:updatedTo', String(remote)); } catch (e) { /* noop */ }
    if (already === String(remote) && !manual) return; // don't loop if the server copy is lagging
    ui.toast('Actualizando la app…', 4000);
    try {
      if (window.caches) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
      const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    } catch (e) { /* reload anyway */ }
    setTimeout(() => location.reload(), 600);
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('sw.js').catch(() => { /* app still works online */ });
  }

  // ================================================================== WIRING
  function wire() {
    // App rail
    $$('.rail-btn[data-view]').forEach((b) => b.addEventListener('click', () => ui.show(b.dataset.view)));
    $$('[data-goto]').forEach((b) => b.addEventListener('click', () => ui.show(b.dataset.goto)));
    $('#weatherGlance').addEventListener('click', () => commands.reply(weather.sentence()));
    $('#micBtn').addEventListener('click', () => (voice.listening ? voice.close() : voice.open()));
    $('#assistCard').addEventListener('click', () => voice.open());
    $('#homeNav').addEventListener('click', () => {
      ui.show('map');
      if (!nav.route && !safety.locked()) setTimeout(() => $('#searchInput').focus(), 60);
    });
    $('#carCard').addEventListener('click', () => ui.show('car'));
    $('#carOpen').addEventListener('click', () => ui.show('car'));
    $('#carPhotoBtn').addEventListener('click', () => $('#wallpaperInput').click());
    $('#carPhotoAdjust').addEventListener('click', () => photoFrame.enter());
    $('#carPhoto').addEventListener('click', () => { if (wallpaper.get()) photoFrame.enter(); });
    $('#wallpaperAdjust').addEventListener('click', () => photoFrame.enter());
    photoFrame.wire();
    $('#carForm').addEventListener('submit', (e) => e.preventDefault());
    $('#carForm').addEventListener('input', (e) => {
      const el = e.target;
      if (!CAR_FIELDS.includes(el.name)) return;
      state.car[el.name] = el.value;
      save();
      renderCar();
    });
    $('#wallpaperPick').addEventListener('click', () => $('#wallpaperInput').click());
    $('#wallpaperReset').addEventListener('click', () => { wallpaper.reset(); renderSettings(); ui.toast('Volviste al paisaje incluido.'); });
    $('#wallpaperInput').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) { await wallpaper.pick(f); renderSettings(); }
    });

    // Media transport (home + audio screen)
    document.addEventListener('click', (e) => {
      const b = e.target.closest('[data-media]');
      if (b) media[b.dataset.media]();
    });

    // Maps: quick destinations (Home / Work / recents)
    $('#quickDests').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-dest]');
      if (!b) return;
      const key = b.dataset.dest;
      let place = null;
      if (key === 'home' || key === 'work') {
        place = state.places[key];
        if (!place) {
          ui.toast(`Busca la dirección de tu ${key === 'home' ? 'casa' : 'trabajo'} y toca Guardar como ${key === 'home' ? 'Casa' : 'Trabajo'}.`, 4500);
          if (!safety.locked()) $('#searchInput').focus();
          return;
        }
      } else if (key.startsWith('recent:')) {
        place = state.recents[Number(key.split(':')[1])];
      }
      if (place) await nav.plan(place, { start: true });
    });

    $('#tripBtn').addEventListener('click', () => { gps.trip = 0; renderSpeed(); ui.toast('Viaje reiniciado.'); });

    // Map search
    let lastResults = [];
    $('#searchForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = $('#searchInput').value;
      if (!q.trim()) return;
      $('#searchInput').blur();
      renderResults(null, 'Searching…');
      try {
        lastResults = await nav.search(q);
        renderResults(lastResults);
      } catch (err) {
        renderResults(null, `La búsqueda falló: ${err.message}`);
      }
    });
    $('#searchInput').addEventListener('input', () => {
      $('#searchClear').hidden = !$('#searchInput').value;
      if (!$('#searchInput').value) renderResults(null);
    });
    $('#searchClear').addEventListener('click', () => {
      $('#searchInput').value = '';
      $('#searchClear').hidden = true;
      renderResults(null);
    });
    $('#results').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-result]');
      if (!b) return;
      const r = lastResults[Number(b.dataset.result)];
      renderResults(null);
      if (r) await nav.plan(r);
    });

    $('#routeStart').addEventListener('click', () => {
      if (nav.active) nav.stop();
      else { nav.start(); mapView.setFollow(true); }
    });
    $('#routeClose').addEventListener('click', () => nav.stop());
    $('#guideEnd').addEventListener('click', () => nav.stop());
    const savePlace = (kind) => {
      if (!nav.dest) return;
      state.places[kind] = { ...nav.dest };
      save();
      bus.emit('places');
      ui.toast(`Saved ${nav.dest.name} as ${kind === 'home' ? 'Home' : 'Work'}.`);
    };
    $('#routeSaveHome').addEventListener('click', () => savePlace('home'));
    $('#routeSaveWork').addEventListener('click', () => savePlace('work'));

    $('#zoomIn').addEventListener('click', () => mapView.map && mapView.map.zoomIn());
    $('#zoomOut').addEventListener('click', () => mapView.map && mapView.map.zoomOut());
    $('#recenterBtn').addEventListener('click', () => mapView.setFollow(true));

    // Audio
    $$('.tab').forEach((t) => t.addEventListener('click', () => { media.shownList = t.dataset.list; renderMedia(); }));
    $('#mediaList').addEventListener('click', (e) => {
      const play = e.target.closest('[data-play]');
      const rm = e.target.closest('[data-remove]');
      if (play) media.playItem(media.shownList, Number(play.dataset.play));
      else if (rm) media.removeItem(media.shownList, rm.dataset.remove);
    });
    $('#fileInput').addEventListener('change', (e) => { media.addFiles(Array.from(e.target.files || [])); e.target.value = ''; });
    $('#stationForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#stationName').value.trim();
      const url = $('#stationUrl').value.trim();
      if (!name || !/^https?:\/\//i.test(url)) { ui.toast('Escribe un nombre y un enlace que empiece con https://'); return; }
      if (location.protocol === 'https:' && url.startsWith('http:')) ui.toast('Ojo: los navegadores bloquean transmisiones http:// en páginas https. Usa un enlace https:// si no suena.', 6000);
      state.stations.push({ id: uid(), name, url });
      save();
      $('#stationName').value = '';
      $('#stationUrl').value = '';
      renderMedia();
    });
    $('#seek').addEventListener('input', (e) => { media.audio.currentTime = Number(e.target.value); });
    $('#ytForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const parsed = parseYouTube($('#ytUrl').value);
      if (!parsed) {
        ui.toast('Eso no parece un enlace de YouTube Music. En YouTube Music usa Compartir › Copiar enlace.', 6000);
        return;
      }
      const name = $('#ytName').value.trim() || (parsed.kind === 'playlist' ? `Playlist ${state.youtube.length + 1}` : `Song ${state.youtube.length + 1}`);
      state.youtube.push({ id: uid(), name, ...parsed });
      save();
      $('#ytUrl').value = '';
      $('#ytName').value = '';
      ui.toast(`Se agregó “${name}”. Tócalo para reproducir.`);
      renderMedia();
    });
    window.addEventListener('resize', () => ytDock.place());
    $$('.view').forEach((v) => v.addEventListener('scroll', () => ytDock.place(), { passive: true }));

    // Phone
    $('#favForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#favName').value.trim();
      const number = $('#favNumber').value.trim();
      if (!name || !/[\d]{3,}/.test(number.replace(/\D/g, ''))) { ui.toast('Escribe un nombre y un número de teléfono.'); return; }
      state.favorites.push({ id: uid(), name, number });
      save();
      $('#favName').value = '';
      $('#favNumber').value = '';
      renderPhone();
    });
    $('#favEdit').addEventListener('click', () => { phone.editing = !phone.editing; renderPhone(); });
    $('#favList').addEventListener('click', (e) => {
      const byId = (id) => state.favorites.find((f) => f.id === id);
      const call = e.target.closest('[data-call]');
      const sms = e.target.closest('[data-sms]');
      const del = e.target.closest('[data-unfav]');
      if (call) { const f = byId(call.dataset.call); if (f) phone.call(f.number, f.name); }
      if (sms) { const f = byId(sms.dataset.sms); if (f) phone.text(f.number); }
      if (del) { state.favorites = state.favorites.filter((f) => f.id !== del.dataset.unfav); save(); renderPhone(); }
    });
    $('#pad').addEventListener('click', (e) => {
      const k = e.target.closest('[data-key]');
      if (!k || phone.dial.length >= 24) return;
      phone.dial += k.dataset.key;
      renderPhone();
    });
    $('#dialBack').addEventListener('click', () => { phone.dial = phone.dial.slice(0, -1); renderPhone(); });
    $('#dialCall').addEventListener('click', () => {
      if (!phone.dial) { ui.toast('Primero escribe un número.'); return; }
      phone.call(phone.dial);
    });

    // Settings
    $('#view-settings').addEventListener('input', (e) => {
      const el = e.target;
      if (el.name === 'badgeTitle' || el.name === 'badgeSub') setSetting(el.name, el.value);
    });
    $('#view-settings').addEventListener('change', (e) => {
      const el = e.target;
      if (!el.name) return;
      if (el.type === 'checkbox') setSetting(el.name, el.checked);
      else if (el.type === 'radio') setSetting(el.name, el.name === 'speechRate' ? Number(el.value) : el.value);
    });
    $$('[data-clear-place]').forEach((b) => b.addEventListener('click', () => {
      state.places[b.dataset.clearPlace] = null;
      save();
      bus.emit('places');
    }));
    $('#clearRecents').addEventListener('click', () => { state.recents = []; save(); bus.emit('places'); ui.toast('Lugares recientes borrados.'); });
    $('#resetAll').addEventListener('click', () => {
      if (!window.confirm('¿Restablecer la app? Se borran tus favoritos, emisoras, lugares guardados y ajustes.')) return;
      try { localStorage.removeItem(STORE_KEY); } catch (e) { /* noop */ }
      location.reload();
    });
    $('#installBtn').addEventListener('click', () => installer.run());
    $('#updateBtn').addEventListener('click', () => checkForUpdate({ manual: true }));
    $('#fullscreenBtn').addEventListener('click', () => {
      const el = document.documentElement;
      if (document.fullscreenElement) document.exitFullscreen?.();
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => ui.toast('La pantalla completa no está disponible aquí.'));
      else ui.toast('La pantalla completa no está disponible aquí. Usa “Agregar a pantalla de inicio”.');
    });

    // Voice overlay
    $('#voiceCancel').addEventListener('click', () => voice.close());
    $('#voice').addEventListener('click', (e) => { if (e.target.id === 'voice') voice.close(); });
    $('#voiceForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('#voiceInput').value.trim();
      if (!v) return;
      voice.close();
      commands.run(v);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#voice').hidden) voice.close(); });

    // System
    window.addEventListener('online', renderNet);
    window.addEventListener('offline', renderNet);
    document.addEventListener('visibilitychange', () => wake.sync());
    document.addEventListener('pointerdown', () => wake.sync(), { once: true });
  }

  function subscribe() {
    bus.on('position', (p) => {
      document.body.classList.toggle('is-moving', (p.speed || 0) > 1.5);
      renderSpeed();
      renderGpsStatus();
      safety.update(p);
      if (p.lat != null) {
        mapView.updateCar(p);
        homeMap.update(p);
        nav.onPosition(p);
        weather.maybeRefresh(p);
      }
    });
    bus.on('gps-status', () => { renderGpsStatus(); renderSpeed(); });
    bus.on('view', (v) => {
      if (v === 'map') mapView.onShow();
      if (v === 'home') homeMap.onShow();
      if (gridlock) { if (v === 'game') requestAnimationFrame(() => gridlock.fit()); else gridlock.pause(); }
      requestAnimationFrame(() => ytDock.place());
    });
    bus.on('routing', (dest) => {
      $('#routeCard').hidden = false;
      $('#routeName').textContent = dest.name;
      $('#routeMeta').textContent = 'Buscando la mejor ruta…';
    });
    bus.on('route', (r) => {
      homeMap.drawRoute(r, nav.dest);
      mapView.drawRoute(r, nav.dest);
      renderRouteCard();
      renderHomeNav();
      renderGuide();
    });
    bus.on('nav', () => {
      if (nav.active) mapView.setFollow(true);
      renderRouteCard();
      renderHomeNav();
      renderGuide();
    });
    bus.on('nav-update', () => { renderGuide(); renderHomeNav(); renderRouteCard(); });
    bus.on('places', () => { renderHomeNav(); renderSettings(); });
    bus.on('media', renderMedia);
    bus.on('media-time', renderMediaTime);
    bus.on('weather', renderWeather);
    bus.on('lock', (l) => { if (gridlock) gridlock.setLocked(l); });
    bus.on('settings', () => {
      renderSettings();
      renderSpeed();
      renderGpsStatus();
      renderHomeNav();
      renderGuide();
      renderRouteCard();
    });
  }

  function boot() {
    ui.applyTheme();
    subscribe();
    wire();
    media.init();
    renderClock();
    renderNet();
    renderGpsStatus();
    renderSpeed();
    renderHomeNav();
    renderMedia();
    renderPhone();
    renderWeather();
    renderSettings();
    $('#appVersion').textContent = `DriveDeck ${APP_VERSION}`;
    renderBadge();
    photoFrame.loadPos();
    wallpaper.apply();
    appLogos.load();
    tunein.bind();
    renderCar();
    setInterval(renderCar, 60 * 60e3); // keep "due in N days" current
    initGridlock();
    safety.apply();

    let resizeTimer = null;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { skyline.draw(); photoFrame.layout(); }, 200); });
    setInterval(renderClock, 1000);
    setInterval(() => { if (state.settings.theme === 'auto') ui.applyTheme(); }, 60e3);

    homeMap.init();
    initBattery();
    installer.init();
    registerServiceWorker();
    checkForUpdate();
    // Home Screen apps on iPad often resume instead of restarting, so check again when coming back.
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
    gps.start();
    wake.sync();

    // Debug/test hook (harmless in production).
    window.DriveDeck = { state, gps, sim, nav, media, yt, commands, ui, weather, wallpaper, photoFrame, installer, setSetting, safety, get gridlock() { return gridlock; } };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
