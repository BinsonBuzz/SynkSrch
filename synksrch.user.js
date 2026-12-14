// ==UserScript==
// @name         SynkSrch - Silo Federated Search
// @namespace    https://github.com/BinsonBuzz/SynkSrch
// @version      0.8.8
// @description  Plex-style cross-server search for Silo Web using your existing browser sessions (no API keys required).
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // ==========================================================================
  //  USER CONFIGURATION — EDIT YOUR SERVER URLS BELOW
  // ==========================================================================

  // 1. YOUR OWN SILO SERVER URL(S)
  //    Add your local LAN IP/port and/or your Remote Access URL (https://...).
  //    - When on your own server, all URLs here are excluded so you don't search yourself.
  //    - When on a remote friend's server, SynkSrch automatically picks your https:// URL
  //      from this list to include in search results (skipping unreachable 192.168/10.x LAN IPs).
  const MY_LOCAL_SERVER_URLS = [
    'http://192.168.1.100:8090',
    'https://silo.yourdomain.com'
  ];

  // 2. REMOTE / FRIEND SILO SERVERS
  //    Add each friend's Silo server you have a login for.
  //    Tip: You can also manage this list anytime using the "⚙ Servers" button in Silo.
  const REMOTE_FRIEND_SERVERS = [
    { name: 'FriendSilo', url: 'https://friend-silo.example.com' }
  ];

  // ==========================================================================
  //  END OF USER CONFIGURATION (No need to edit below this line)
  // ==========================================================================

  const K_SRV = 'silo_fed_srv_v8';
  const K_AUTH = 'silo_fed_auth_v8';
  const SEC_ID = 'silo-federated-section';
  const PILL_ID = 'silo-federated-pill';
  const POP_ID = 'silo-federated-popover';

  const norm = (u) => String(u || '').trim().replace(/\/+$/, '');
  const MY_ORIGIN = norm(window.location.origin);
  const OWN_URLS = MY_LOCAL_SERVER_URLS.map(norm).filter(Boolean);
  const OWN_ORIGINS = new Set(OWN_URLS);

  const isPrivateUrl = (u) => /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u);

  const getPrimaryHomeServer = () => {
    const remoteReachable = OWN_URLS.find((u) => u.startsWith('https://') && !isPrivateUrl(u))
      || OWN_URLS.find((u) => !isPrivateUrl(u))
      || '';
    if (!remoteReachable) return null;
    let name = 'Home';
    try {
      const host = new URL(remoteReachable).hostname.split('.')[0];
      if (host) name = host.charAt(0).toUpperCase() + host.slice(1);
    } catch (_) {}
    return { name: name, url: remoteReachable };
  };

  const getServers = () => {
    try {
      const s = GM_getValue(K_SRV, null);
      if (Array.isArray(s) && s.length) return s;
    } catch (_) {}
    return REMOTE_FRIEND_SERVERS;
  };

  const hasSiloStorage = () => {
    try {
      return Boolean(
        localStorage.getItem('silo-device-id') ||
        localStorage.getItem('silo-profile-epoch') ||
        localStorage.getItem('refresh_token')
      );
    } catch (_) {
      return false;
    }
  };

  const isKnownSiloOrigin = () => {
    if (OWN_ORIGINS.has(MY_ORIGIN)) return true;
    if (getServers().some((s) => norm(s.url) === MY_ORIGIN)) return true;
    return hasSiloStorage();
  };

  const isSiloSite = () => {
    if (isKnownSiloOrigin()) return true;
    const t = (document.title || '').toLowerCase();
    return t.includes('silo');
  };

  if (!isKnownSiloOrigin() && document.readyState !== 'loading' && !isSiloSite()) {
    return;
  }

  let lastKey = '';
  let seq = 0;
  let activeHoverCard = null;
  let pinnedCard = null;
  let cachedCardSpec = null;
  const detailCache = new Map();
  const searchCache = new Map();

  function getAuthMap() {
    try { return GM_getValue(K_AUTH, {}) || {}; } catch (_) { return {}; }
  }

  function saveCapturedToken(bearerValue) {
    if (!bearerValue || !/^Bearer\s+\S+/i.test(bearerValue)) return;
    try {
      const map = getAuthMap();
      const prev = map[MY_ORIGIN] || {};
      let pid = '';
      try { pid = localStorage.getItem('profile_id') || ''; } catch (_) {}
      map[MY_ORIGIN] = {
        auth: bearerValue,
        pid: pid || prev.pid || '',
        ts: Date.now()
      };
      GM_setValue(K_AUTH, map);
    } catch (_) {}
  }

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  try {
    const origFetch = pageWin.fetch;
    if (typeof origFetch === 'function') {
      pageWin.fetch = function (input, init) {
        try {
          let auth = '';
          if (init && init.headers) {
            if (typeof init.headers.get === 'function') {
              auth = init.headers.get('Authorization') || init.headers.get('authorization') || '';
            } else {
              auth = init.headers.Authorization || init.headers.authorization || '';
            }
          }
          if (!auth && input && input.headers && typeof input.headers.get === 'function') {
            auth = input.headers.get('Authorization') || input.headers.get('authorization') || '';
          }
          if (auth) saveCapturedToken(auth);
        } catch (_) {}
        return origFetch.apply(this, arguments);
      };
    }

    const origSetHeader = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype.setRequestHeader;
    if (typeof origSetHeader === 'function') {
      pageWin.XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        try {
          if (String(name).toLowerCase() === 'authorization') {
            saveCapturedToken(String(value));
          }
        } catch (_) {}
        return origSetHeader.apply(this, arguments);
      };
    }
  } catch (_) {}

  document.addEventListener('click', (e) => {
    const pop = document.getElementById(POP_ID);
    if (pinnedCard && !pinnedCard.contains(e.target) && (!pop || !pop.contains(e.target))) {
      pinnedCard = null;
      hideHoverCard(null, true);
    }
  });

  function gmGet(url, headers) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        headers: Object.assign({ Accept: 'application/json' }, headers || {}),
        anonymous: false,
        timeout: 10000,
        onload: (r) => {
          let json = null;
          try { json = JSON.parse(r.responseText); } catch (_) {}
          resolve({ status: r.status, json: json });
        },
        onerror: () => resolve({ status: 0, json: null }),
        ontimeout: () => resolve({ status: 408, json: null })
      });
    });
  }

  async function remoteGet(base, path) {
    const map = getAuthMap();
    const entry = map[base] || {};
    if (!entry.auth) return { status: 401, json: null, noToken: true };

    let pid = entry.pid || '';
    if (!pid) {
      const pRes = await gmGet(base + '/api/v2/profiles', { Authorization: entry.auth });
      if (pRes.status === 200 && pRes.json) {
        const list = Array.isArray(pRes.json) ? pRes.json : (pRes.json.items || pRes.json.profiles || []);
        const p = list.find((x) => x && x.is_primary) || list[0];
        if (p && p.id) {
          pid = String(p.id);
          map[base] = Object.assign({}, entry, { pid: pid });
          try { GM_setValue(K_AUTH, map); } catch (_) {}
        }
      }
    }

    const headers = { Authorization: entry.auth };
    if (pid) headers['X-Profile-Id'] = pid;
    return gmGet(base + path, headers);
  }

  function normalizeKind(rawType) {
    const t = String(rawType || '').toLowerCase().trim();
    if (!t) return 'MOVIE';
    if (t === 'series' || t === 'show' || t === 'tv' || t === 'tv_show' || t === 'tvshow') return 'SERIES';
    if (t === 'movie' || t === 'film') return 'MOVIE';
    return '';
  }

  function isPlayable(it, normKind) {
    if (!it || typeof it !== 'object') return false;
    if (it.in_library === false || it.available === false || it.owned === false) return false;
    if (it.in_library === true || it.available === true || it.owned === true) return true;
    if (Array.isArray(it.library_ids) && it.library_ids.length > 0) return true;
    if (it.library_id !== undefined && it.library_id !== null && String(it.library_id) !== '') return true;
    if (Array.isArray(it.versions) && it.versions.length > 0) return true;
    if (Array.isArray(it.files) && it.files.length > 0) return true;
    if (it.episode_count !== undefined && Number(it.episode_count) > 0) return true;
    if (normKind === 'SERIES') return true;
    return false;
  }

  function qualityBadge(it) {
    const v = Array.isArray(it.versions) ? it.versions[0] : null;
    if (!v) return '';
    const out = [];
    if (v.resolution) out.push(String(v.resolution).toUpperCase());
    if (v.dynamic_range && String(v.dynamic_range).toLowerCase() !== 'sdr') {
      out.push(String(v.dynamic_range).toUpperCase());
    }
    return out.join(' ');
  }

  function formatSpecs(it, normKind) {
    const v = Array.isArray(it.versions) ? it.versions[0] : null;
    if (v) {
      const parts = [];
      if (v.resolution) parts.push(String(v.resolution).toUpperCase());
      if (v.dynamic_range && String(v.dynamic_range).toLowerCase() !== 'sdr') {
        parts.push(String(v.dynamic_range).toUpperCase());
      }
      if (v.codec_video) parts.push(String(v.codec_video).toUpperCase());
      if (v.codec_audio) {
        let aud = String(v.codec_audio).toUpperCase();
        if (v.audio_channels === 8) aud += ' 7.1';
        else if (v.audio_channels === 6) aud += ' 5.1';
        else if (v.audio_channels === 2) aud += ' 2.0';
        if (v.atmos) aud += ' Atmos';
        parts.push(aud);
      }
      if (v.container) parts.push(String(v.container).toUpperCase());
      if (v.file_size && Number(v.file_size) > 0) {
        const gb = Number(v.file_size) / (1024 * 1024 * 1024);
        parts.push(gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(Number(v.file_size) / (1024 * 1024)) + ' MB');
      }
      if (parts.length) return parts.join(' · ');
    }
    if (normKind === 'SERIES') {
      const epCnt = it.episode_count || it.available_episodes || '';
      return epCnt ? `TV Series · ${epCnt} episodes` : 'TV Series · Available on server';
    }
    return 'Available on server';
  }

  function resolvePoster(base, it) {
    const raw = it.poster_url || it.poster || '';
    if (!raw) return '';
    try { return new URL(raw, base + '/').toString(); } catch (_) { return ''; }
  }

  function deepLink(base, it, q) {
    const u = new URL(base + '/catalog');
    u.searchParams.set('source', 'query');
    u.searchParams.set('q', (it && it.title) || q || '');
    u.searchParams.set('type', 'video');
    const cid = (it && (it.content_id || it.id)) || '';
    if (cid) u.hash = 'silo_jump=' + encodeURIComponent(cid);
    return u.toString();
  }

  function canonicalTitleBase(rawTitle, rawYear) {
    let t = String(rawTitle || '').toLowerCase().trim();
    t = t.replace(/\s*\(\d{4}\)\s*$/, '').trim();
    const colonIdx = t.indexOf(':');
    if (colonIdx > 2 && t.slice(0, colonIdx).trim().length >= 3) {
      t = t.slice(0, colonIdx).trim();
    }
    t = t.replace(/[^a-z0-9]+/g, ' ').trim();
    const yr = String(rawYear || '').trim();
    return yr ? `${t}:${yr}` : t;
  }

  function titleMatchKey(it, normKind) {
    const kind = normKind || normalizeKind(it.type || it.media_type) || 'MOVIE';
    const ext = it.external_ids || {};
    const imdb = String(it.imdb_id || ext.imdb || '').trim().toLowerCase();
    if (imdb) return `${kind}:imdb:${imdb}`;
    const tmdb = String(it.tmdb_id || ext.tmdb || '').trim();
    if (tmdb) return `${kind}:tmdb:${tmdb}`;
    const tvdb = String(it.tvdb_id || ext.tvdb || '').trim();
    if (tvdb) return `${kind}:tvdb:${tvdb}`;
    return `${kind}:norm:${canonicalTitleBase(it.title, it.year)}`;
  }

  function toServerCopy(srv, base, it, q, normKind) {
    const ext = it.external_ids || {};
    return {
      serverName: srv.name,
      baseUrl: base,
      cid: String(it.content_id || it.id || ''),
      title: it.title || q,
      year: it.year || '',
      kind: normKind,
      imdb_id: it.imdb_id || ext.imdb || '',
      tmdb_id: it.tmdb_id || ext.tmdb || '',
      tvdb_id: it.tvdb_id || ext.tvdb || '',
      quality: qualityBadge(it),
      specs: formatSpecs(it, normKind),
      poster: resolvePoster(base, it),
      href: deepLink(base, it, q)
    };
  }

  async function searchPeer(srv, q) {
    const base = norm(srv.url);
    const path = '/api/v2/catalog?q=' + encodeURIComponent(q) + '&sort=relevance&limit=100';
    let r = await remoteGet(base, path);
    if (r.status === 400 || r.status === 422) {
      r = await remoteGet(base, '/api/v2/catalog?q=' + encodeURIComponent(q) + '&limit=100');
    }
    if (r.noToken || r.status === 401 || r.status === 403 || (r.status === 200 && !r.json)) {
      return { srv: srv, auth: true, matches: [] };
    }
    if (r.status < 200 || r.status >= 300 || !r.json) {
      return { srv: srv, err: r.status, matches: [] };
    }
    const items = Array.isArray(r.json) ? r.json : (r.json.items || []);
    const matches = [];
    let detailChecks = 0;

    for (const it of items) {
      const normKind = normalizeKind(it.type || it.media_type);
      if (!normKind) continue;

      if (isPlayable(it, normKind)) {
        matches.push(toServerCopy(srv, base, it, q, normKind));
      } else if (it.in_library !== false && (it.content_id || it.id) && detailChecks < 12) {
        detailChecks++;
        const cid = it.content_id || it.id;
        const d = await remoteGet(base, '/api/v2/catalog/items/' + encodeURIComponent(cid));
        if (d.status === 200 && d.json && isPlayable(d.json, normKind)) {
          matches.push(toServerCopy(srv, base, d.json, q, normKind));
        }
      }
    }
    return { srv: srv, matches: matches };
  }

  function groupResultsAcrossServers(results, q) {
    const qLower = String(q || '').toLowerCase().trim();
    const groups = new Map();

    for (const r of results) {
      if (r.auth || r.err !== undefined) continue;
      for (const copy of r.matches) {
        const gKey = titleMatchKey(copy, copy.kind);
        let grp = groups.get(gKey);
        if (!grp) {
          grp = {
            key: gKey,
            title: copy.title,
            year: copy.year,
            kind: copy.kind,
            poster: copy.poster,
            copies: []
          };
          groups.set(gKey, grp);
        } else {
          if (!grp.poster && copy.poster) grp.poster = copy.poster;
          if (grp.title.includes(':') && !copy.title.includes(':')) {
            grp.title = copy.title;
          }
        }
        if (!grp.copies.some((c) => c.baseUrl === copy.baseUrl && c.cid === copy.cid)) {
          grp.copies.push(copy);
        }
      }
    }

    const list = Array.from(groups.values());
    list.sort((a, b) => {
      const aT = String(a.title || '').toLowerCase();
      const bT = String(b.title || '').toLowerCase();
      const aExact = aT === qLower ? 1 : 0;
      const bExact = bT === qLower ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;

      const aPrefix = aT.startsWith(qLower) ? 1 : 0;
      const bPrefix = bT.startsWith(qLower) ? 1 : 0;
      if (aPrefix !== bPrefix) return bPrefix - aPrefix;

      if (a.copies.length !== b.copies.length) return b.copies.length - a.copies.length;
      return aT.localeCompare(bT);
    });
    return list;
  }

  function css(el, map) {
    for (const k of Object.keys(map)) el.style.setProperty(k, map[k], 'important');
  }

  function promptServers() {
    const cur = getServers().map((s) => s.name + '=' + s.url).join(', ');
    const inp = window.prompt('Enter remote Silo servers as Name=URL separated by commas:', cur);
    if (inp === null) return;
    const list = inp.split(',').map((p) => {
      const eq = p.indexOf('=');
      return eq > 0 ? { name: p.slice(0, eq).trim(), url: norm(p.slice(eq + 1)) } : { name: norm(p), url: norm(p) };
    }).filter((s) => s.url.startsWith('http'));
    if (list.length) {
      GM_setValue(K_SRV, list);
      searchCache.clear();
      lastKey = '';
      tick();
    }
  }

  function getTargetServers() {
    const onOwn = OWN_ORIGINS.has(MY_ORIGIN);
    const list = [];
    const seen = new Set([MY_ORIGIN]);

    if (!onOwn) {
      const home = getPrimaryHomeServer();
      if (home && home.url && !seen.has(home.url)) {
        seen.add(home.url);
        list.push(home);
      }
    }

    for (const s of getServers()) {
      const u = norm(s.url);
      if (!u || seen.has(u)) continue;
      if (onOwn && OWN_ORIGINS.has(u)) continue;
      seen.add(u);
      list.push({ name: s.name || u, url: u });
    }

    return list;
  }

  function getNativeCardStyle() {
    if (cachedCardSpec && cachedCardSpec.matched) return cachedCardSpec;

    const bodyCs = document.body ? window.getComputedStyle(document.body) : null;
    const spec = {
      matched: false,
      width: 214,
      height: 321,
      gap: '18px',
      radius: '12px',
      fontFamily: (bodyCs && bodyCs.fontFamily) || 'inherit',
      headingSize: '21px',
      headingWeight: '700',
      titleSize: '15.5px',
      titleWeight: '600',
      titleColor: (bodyCs && bodyCs.color) || '#f8fafc',
      titleMargin: '10px',
      subSize: '13px',
      subWeight: '500',
      subColor: '#9ca3af',
      subMargin: '3px',
      subSpacing: '0.4px'
    };

    try {
      for (const el of document.querySelectorAll('h1, h2, h3, div, span')) {
        if (el.closest('#' + SEC_ID) || el.closest('nav') || el.closest('aside')) continue;
        if (el.children.length > 0) continue;
        const txt = (el.textContent || '').trim();
        if (txt === 'Best matches' || txt === 'Not in your library') {
          const hCs = window.getComputedStyle(el);
          if (hCs.fontSize) spec.headingSize = hCs.fontSize;
          if (hCs.fontWeight) spec.headingWeight = hCs.fontWeight;
          if (hCs.fontFamily) spec.fontFamily = hCs.fontFamily;
          break;
        }
      }

      for (const img of document.querySelectorAll('img')) {
        if (img.closest('#' + SEC_ID) || img.closest('nav') || img.closest('aside') || img.closest('header')) continue;
        const r = img.getBoundingClientRect();
        if (r.width < 120 || r.width > 360) continue;
        if (r.height < r.width * 1.3 || r.height > r.width * 1.7) continue;

        spec.matched = true;
        spec.width = Math.round(r.width);
        spec.height = Math.round(r.height);

        const imgBox = img.parentElement || img;
        const boxCs = window.getComputedStyle(imgBox);
        const imgCs = window.getComputedStyle(img);
        if (boxCs.borderRadius && boxCs.borderRadius !== '0px') {
          spec.radius = boxCs.borderRadius;
        } else if (imgCs.borderRadius && imgCs.borderRadius !== '0px') {
          spec.radius = imgCs.borderRadius;
        }

        let cardRoot = img.parentElement;
        for (let i = 0; i < 5 && cardRoot && cardRoot.parentElement; i++) {
          const cr = cardRoot.getBoundingClientRect();
          if (cr.width > r.width + 24) break;
          const p = cardRoot.parentElement;
          if (p && p.getBoundingClientRect().width > r.width + 24) break;
          cardRoot = p;
        }

        if (cardRoot && cardRoot.parentElement) {
          const rowCs = window.getComputedStyle(cardRoot.parentElement);
          const g = rowCs.columnGap && rowCs.columnGap !== 'normal' ? rowCs.columnGap : rowCs.gap;
          if (g && g !== 'normal' && g !== '0px') spec.gap = g;
        }

        if (cardRoot) {
          const textEls = [];
          const walker = document.createTreeWalker(cardRoot, NodeFilter.SHOW_ELEMENT, null);
          let node;
          while ((node = walker.nextNode())) {
            if (node === img || node.contains(img) || img.contains(node)) continue;
            if (node.children.length === 0 && (node.textContent || '').trim().length > 0) {
              const nr = node.getBoundingClientRect();
              if (nr.top >= r.bottom - 2 && nr.top <= r.bottom + 70 && Math.abs(nr.left - r.left) < 28) {
                textEls.push(node);
              }
            }
          }
          textEls.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

          if (textEls[0]) {
            const tCs = window.getComputedStyle(textEls[0]);
            spec.titleSize = tCs.fontSize || spec.titleSize;
            spec.titleWeight = tCs.fontWeight || spec.titleWeight;
            spec.titleColor = tCs.color || spec.titleColor;
            if (tCs.fontFamily) spec.fontFamily = tCs.fontFamily;
            const gap1 = Math.round(textEls[0].getBoundingClientRect().top - r.bottom);
            if (gap1 >= 2 && gap1 <= 20) spec.titleMargin = gap1 + 'px';
          }
          if (textEls[1]) {
            const sCs = window.getComputedStyle(textEls[1]);
            spec.subSize = sCs.fontSize || spec.subSize;
            spec.subWeight = sCs.fontWeight || spec.subWeight;
            spec.subColor = sCs.color || spec.subColor;
            spec.subSpacing = sCs.letterSpacing || spec.subSpacing;
            const gap2 = Math.round(textEls[1].getBoundingClientRect().top - textEls[0].getBoundingClientRect().bottom);
            if (gap2 >= 0 && gap2 <= 16) spec.subMargin = gap2 + 'px';
          }
        }
        break;
      }
    } catch (_) {}

    if (spec.matched) cachedCardSpec = spec;
    return spec;
  }

  function ensurePopover() {
    let pop = document.getElementById(POP_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = POP_ID;
      document.body.appendChild(pop);
    }
    css(pop, {
      position: 'fixed',
      'z-index': '2147483647',
      width: '310px',
      'max-width': 'calc(100vw - 24px)',
      padding: '12px 14px',
      'border-radius': '10px',
      background: 'rgba(13, 17, 23, 0.98)',
      border: '1px solid rgba(96, 165, 250, 0.55)',
      'box-shadow': '0 14px 36px rgba(0, 0, 0, 0.85)',
      color: '#f1f5f9',
      'font-family': 'system-ui, -apple-system, sans-serif',
      'pointer-events': 'auto',
      display: 'none'
    });
    return pop;
  }

  function renderTechPopover(pop, grp, copies) {
    while (pop.firstChild) pop.removeChild(pop.firstChild);

    const head = document.createElement('div');
    head.textContent = grp.title + (grp.year ? ' (' + grp.year + ')' : '');
    css(head, {
      'font-size': '13.5px',
      'font-weight': '700',
      color: '#ffffff',
      'margin-bottom': '8px'
    });
    pop.appendChild(head);

    for (const cp of copies) {
      const linkRow = document.createElement('a');
      linkRow.href = cp.href;
      linkRow.target = '_blank';
      linkRow.rel = 'noopener noreferrer';
      css(linkRow, {
        display: 'flex',
        'flex-direction': 'column',
        gap: '3px',
        padding: '7px 9px',
        'border-radius': '7px',
        background: 'rgba(255, 255, 255, 0.06)',
        border: '1px solid rgba(255, 255, 255, 0.1)',
        'margin-bottom': '6px',
        'text-decoration': 'none',
        color: '#f1f5f9'
      });

      const top = document.createElement('div');
      css(top, {
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'space-between',
        gap: '8px'
      });

      const srv = document.createElement('span');
      srv.textContent = cp.serverName + ' ↗';
      css(srv, {
        'font-size': '11.5px',
        'font-weight': '700',
        color: '#93c5fd'
      });
      top.appendChild(srv);

      if (cp.quality) {
        const q = document.createElement('span');
        q.textContent = cp.quality;
        css(q, {
          'font-size': '10.5px',
          'font-weight': '700',
          color: '#e2e8f0'
        });
        top.appendChild(q);
      }
      linkRow.appendChild(top);

      const tech = document.createElement('div');
      tech.textContent = cp.specs || 'Loading file specs...';
      css(tech, {
        'font-size': '11px',
        color: '#cbd5e1',
        'font-family': 'monospace',
        'line-height': '1.35'
      });
      linkRow.appendChild(tech);

      pop.appendChild(linkRow);
    }

    if (pop.lastChild) {
      pop.lastChild.style.setProperty('margin-bottom', '0', 'important');
    }
  }

  function positionPopover(pop, anchor) {
    const rect = anchor.getBoundingClientRect();
    const pw = 310;
    const ph = pop.offsetHeight || 140;
    let left = rect.right + 12;
    if (left + pw > window.innerWidth - 12) {
      left = Math.max(12, rect.left - pw - 12);
    }
    let top = rect.top;
    if (top + ph > window.innerHeight - 12) {
      top = Math.max(12, window.innerHeight - ph - 12);
    }
    pop.style.setProperty('left', left + 'px', 'important');
    pop.style.setProperty('top', top + 'px', 'important');
  }

  async function enrichCopiesIfNeeded(copies) {
    const updated = [];
    for (const cp of copies) {
      const cacheKey = cp.baseUrl + '|' + cp.cid;
      if (detailCache.has(cacheKey)) {
        updated.push(detailCache.get(cacheKey));
        continue;
      }
      if (!cp.cid) {
        updated.push(cp);
        continue;
      }
      const d = await remoteGet(cp.baseUrl, '/api/v2/catalog/items/' + encodeURIComponent(cp.cid));
      if (d.status === 200 && d.json) {
        const nextCopy = Object.assign({}, cp, {
          quality: qualityBadge(d.json) || cp.quality,
          specs: formatSpecs(d.json, cp.kind) || cp.specs
        });
        detailCache.set(cacheKey, nextCopy);
        updated.push(nextCopy);
      } else {
        updated.push(cp);
      }
    }
    return updated;
  }

  async function showHoverCard(anchor, grp, pin) {
    activeHoverCard = anchor;
    if (pin) pinnedCard = anchor;
    const pop = ensurePopover();
    renderTechPopover(pop, grp, grp.copies);
    pop.style.setProperty('display', 'block', 'important');
    positionPopover(pop, anchor);

    const enriched = await enrichCopiesIfNeeded(grp.copies);
    grp.copies = enriched;
    if (activeHoverCard === anchor) {
      renderTechPopover(pop, grp, enriched);
      positionPopover(pop, anchor);
    }
  }

  function hideHoverCard(anchor, force) {
    if (!force && pinnedCard && anchor === pinnedCard) return;
    if (!anchor || activeHoverCard === anchor) {
      activeHoverCard = null;
      if (force) pinnedCard = null;
      const pop = document.getElementById(POP_ID);
      if (pop) pop.style.setProperty('display', 'none', 'important');
    }
  }

  function buildGroupedCard(grp, spec) {
    const primary = grp.copies[0];
    const multiServer = grp.copies.length > 1;
    const wrapper = document.createElement('div');
    css(wrapper, {
      display: 'flex',
      'flex-direction': 'column',
      width: spec.width + 'px',
      'flex-shrink': '0',
      color: spec.titleColor,
      'font-family': spec.fontFamily,
      cursor: 'pointer',
      transition: 'transform 0.16s ease'
    });

    const box = document.createElement('div');
    css(box, {
      position: 'relative',
      width: spec.width + 'px',
      height: spec.height + 'px',
      'border-radius': spec.radius,
      overflow: 'hidden',
      background: 'linear-gradient(145deg, #1e2430, #12161f)',
      border: '1px solid rgba(255, 255, 255, 0.1)',
      'box-shadow': '0 6px 16px rgba(0, 0, 0, 0.45)',
      transition: 'border-color 0.16s ease, box-shadow 0.16s ease'
    });

    const fallback = document.createElement('div');
    fallback.textContent = '🎬';
    css(fallback, {
      position: 'absolute', inset: '0', display: 'flex', 'align-items': 'center',
      'justify-content': 'center', 'font-size': '42px', opacity: '0.35'
    });
    box.appendChild(fallback);

    if (grp.poster) {
      const img = document.createElement('img');
      img.src = grp.poster;
      img.alt = grp.title;
      img.loading = 'lazy';
      css(img, {
        position: 'relative', width: '100%', height: '100%',
        'object-fit': 'cover', display: 'block'
      });
      img.onerror = () => { img.style.display = 'none'; };
      box.appendChild(img);
    }

    if (primary.quality) {
      const qTag = document.createElement('span');
      qTag.textContent = primary.quality;
      css(qTag, {
        position: 'absolute', top: '9px', left: '9px', padding: '2px 7px',
        'border-radius': '5px', background: 'rgba(10, 14, 22, 0.82)',
        border: '1px solid rgba(255, 255, 255, 0.16)', color: '#f8fafc',
        'font-size': '11px', 'font-weight': '700', 'letter-spacing': '0.3px',
        'pointer-events': 'none'
      });
      box.appendChild(qTag);
    }

    const srvBadgeText = multiServer
      ? `${grp.copies.length} servers`
      : primary.serverName;
    const srvTag = document.createElement('span');
    srvTag.textContent = srvBadgeText;
    css(srvTag, {
      position: 'absolute', top: '9px', right: '9px', padding: '2px 7px',
      'border-radius': '5px', background: 'rgba(37, 99, 235, 0.9)',
      color: '#ffffff', 'font-size': '11px', 'font-weight': '700',
      'box-shadow': '0 2px 6px rgba(0,0,0,0.5)',
      'pointer-events': 'none'
    });
    box.appendChild(srvTag);

    wrapper.appendChild(box);

    const title = document.createElement('div');
    title.textContent = grp.title;
    css(title, {
      'margin-top': spec.titleMargin,
      'font-size': spec.titleSize,
      'font-weight': spec.titleWeight,
      'font-family': spec.fontFamily,
      color: spec.titleColor,
      'line-height': '1.3',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap'
    });
    wrapper.appendChild(title);

    const sub = document.createElement('div');
    sub.textContent = grp.kind === 'SERIES'
      ? [grp.year, 'SERIES'].filter(Boolean).join(' · ')
      : String(grp.year || '');
    css(sub, {
      'margin-top': spec.subMargin,
      'font-size': spec.subSize,
      'font-weight': spec.subWeight,
      'font-family': spec.fontFamily,
      color: spec.subColor,
      'letter-spacing': spec.subSpacing,
      'line-height': '1.25',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap'
    });
    wrapper.appendChild(sub);

    wrapper.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (multiServer) {
        showHoverCard(wrapper, grp, true);
      } else {
        window.open(primary.href, '_blank', 'noopener,noreferrer');
      }
    });

    wrapper.addEventListener('mouseenter', () => {
      wrapper.style.setProperty('transform', 'translateY(-3px)', 'important');
      box.style.setProperty('border-color', 'rgba(96, 165, 250, 0.85)', 'important');
      box.style.setProperty('box-shadow', '0 10px 24px rgba(37, 99, 235, 0.35)', 'important');
      showHoverCard(wrapper, grp, false);
    });
    wrapper.addEventListener('mouseleave', () => {
      wrapper.style.setProperty('transform', 'translateY(0)', 'important');
      box.style.setProperty('border-color', 'rgba(255, 255, 255, 0.1)', 'important');
      box.style.setProperty('box-shadow', '0 6px 16px rgba(0, 0, 0, 0.45)', 'important');
      hideHoverCard(wrapper, false);
    });

    return wrapper;
  }

  function findSectionAnchor() {
    const candidates = document.querySelectorAll('h1, h2, h3, div, span');
    let notInLib = null;
    let bestMatches = null;
    let inLib = null;

    for (const el of candidates) {
      if (el.closest('#' + SEC_ID) || el.closest('nav') || el.closest('aside')) continue;
      if (el.children.length > 0) continue;
      const txt = (el.textContent || '').trim();
      if (txt === 'Not in your library') notInLib = el;
      else if (txt === 'Best matches') bestMatches = el;
      else if (txt === 'In your library') inLib = el;
    }

    function climbSection(leaf) {
      let cur = leaf;
      for (let i = 0; i < 5 && cur && cur.parentElement; i++) {
        const p = cur.parentElement;
        if (p.tagName === 'MAIN' || p.children.length >= 3) {
          return cur;
        }
        cur = p;
      }
      return leaf.parentElement || leaf;
    }

    if (notInLib) return { target: climbSection(notInLib), pos: 'beforebegin' };
    if (bestMatches) return { target: climbSection(bestMatches), pos: 'afterend' };
    if (inLib) return { target: climbSection(inLib), pos: 'afterend' };
    return null;
  }

  function removeFloatingPill() {
    const p = document.getElementById(PILL_ID);
    if (p) p.remove();
  }

  function removeCatalogSection() {
    const s = document.getElementById(SEC_ID);
    if (s) s.remove();
  }

  function renderCatalogSection(statusText, results, q) {
    removeFloatingPill();
    const anchor = findSectionAnchor();
    if (!anchor || !anchor.target || !anchor.target.parentElement) return false;

    const cardSpec = getNativeCardStyle();

    let sec = document.getElementById(SEC_ID);
    if (!sec) {
      sec = document.createElement('section');
      sec.id = SEC_ID;
      anchor.target.insertAdjacentElement(anchor.pos, sec);
    }

    css(sec, {
      margin: '20px 0 24px 0',
      padding: '18px 20px',
      'border-radius': '14px',
      background: 'rgba(255, 255, 255, 0.035)',
      border: '1px solid rgba(96, 165, 250, 0.25)',
      'font-family': cardSpec.fontFamily
    });

    while (sec.firstChild) sec.removeChild(sec.firstChild);

    const header = document.createElement('div');
    css(header, {
      display: 'flex', 'flex-wrap': 'wrap', 'align-items': 'center',
      'justify-content': 'space-between', gap: '10px', 'margin-bottom': '14px'
    });

    const leftHead = document.createElement('div');
    css(leftHead, { display: 'flex', 'align-items': 'center', gap: '10px', 'flex-wrap': 'wrap' });

    const hTitle = document.createElement('h2');
    hTitle.textContent = 'Other Silo Servers';
    css(hTitle, {
      margin: '0',
      'font-size': cardSpec.headingSize,
      'font-weight': cardSpec.headingWeight,
      'font-family': cardSpec.fontFamily,
      color: cardSpec.titleColor
    });
    leftHead.appendChild(hTitle);

    for (const r of results) {
      if (r.auth) {
        const warn = document.createElement('a');
        warn.href = r.srv.url;
        warn.target = '_blank';
        warn.rel = 'noopener noreferrer';
        warn.textContent = 'Reload ' + r.srv.name + ' tab to link ↗';
        css(warn, {
          padding: '4px 10px', 'border-radius': '999px', 'font-size': '12px', 'font-weight': '600',
          background: 'rgba(245, 158, 11, 0.22)', border: '1px solid rgba(251, 191, 36, 0.65)',
          color: '#fef3c7', 'text-decoration': 'none'
        });
        leftHead.appendChild(warn);
      } else if (r.err !== undefined) {
        const errTag = document.createElement('span');
        errTag.textContent = r.srv.name + ': HTTP ' + r.err;
        css(errTag, {
          padding: '4px 10px', 'border-radius': '999px', 'font-size': '12px',
          background: 'rgba(239, 68, 68, 0.2)', color: '#fecaca'
        });
        leftHead.appendChild(errTag);
      }
    }

    const grouped = groupResultsAcrossServers(results, q);
    if (grouped.length > 0) {
      const cnt = document.createElement('span');
      cnt.textContent = grouped.length + (grouped.length === 1 ? ' match' : ' matches');
      css(cnt, {
        padding: '2px 9px', 'border-radius': '999px', 'font-size': '12px', 'font-weight': '600',
        background: 'rgba(59, 130, 246, 0.24)', color: '#93c5fd'
      });
      leftHead.appendChild(cnt);
    }

    header.appendChild(leftHead);

    const srvBtn = document.createElement('button');
    srvBtn.type = 'button';
    srvBtn.textContent = '⚙ Servers';
    css(srvBtn, {
      background: 'rgba(255, 255, 255, 0.07)', border: '1px solid rgba(255, 255, 255, 0.18)',
      color: '#cbd5e1', 'border-radius': '8px', padding: '5px 10px', 'font-size': '12px',
      'font-weight': '600', cursor: 'pointer'
    });
    srvBtn.onclick = promptServers;
    header.appendChild(srvBtn);
    sec.appendChild(header);

    if (grouped.length > 0) {
      const row = document.createElement('div');
      css(row, {
        display: 'flex',
        'flex-wrap': 'nowrap',
        gap: cardSpec.gap,
        'overflow-x': 'auto',
        'padding-bottom': '6px',
        'scrollbar-width': 'thin'
      });
      for (const grp of grouped) {
        row.appendChild(buildGroupedCard(grp, cardSpec));
      }
      sec.appendChild(row);
    } else if (statusText) {
      const empty = document.createElement('div');
      empty.textContent = statusText;
      css(empty, { 'font-size': '13.5px', color: '#94a3b8', padding: '4px 0' });
      sec.appendChild(empty);
    }

    return true;
  }

  function renderIdlePill(statusText) {
    removeCatalogSection();
    if (!document.body) return;
    let pill = document.getElementById(PILL_ID);
    if (!pill) {
      pill = document.createElement('div');
      pill.id = PILL_ID;
      document.body.appendChild(pill);
    }
    css(pill, {
      position: 'fixed', bottom: '16px', right: '16px', 'z-index': '2147483646',
      display: 'inline-flex', 'align-items': 'center', gap: '8px',
      padding: '6px 11px', 'border-radius': '999px',
      background: 'rgba(15, 23, 42, 0.88)', border: '1px solid rgba(96, 165, 250, 0.35)',
      'box-shadow': '0 6px 20px rgba(0, 0, 0, 0.45)',
      'font-family': 'system-ui, sans-serif', 'font-size': '12px', color: '#cbd5e1'
    });
    while (pill.firstChild) pill.removeChild(pill.firstChild);

    const txt = document.createElement('span');
    txt.textContent = statusText;
    pill.appendChild(txt);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '⚙';
    btn.title = 'Configure Silo Servers';
    css(btn, {
      background: 'transparent', border: 'none', color: '#93c5fd',
      cursor: 'pointer', padding: '0 2px', 'font-size': '13px'
    });
    btn.onclick = promptServers;
    pill.appendChild(btn);
  }

  function checkJump() {
    const h = window.location.hash || '';
    const i = h.indexOf('silo_jump=');
    if (i === -1) return;
    const tid = decodeURIComponent(h.slice(i + 10).split('&')[0]);
    try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch (_) {}
    let n = 0;
    const t = setInterval(() => {
      n++;
      for (const a of document.querySelectorAll('a[href]')) {
        if (a.getAttribute('href').includes(tid)) { clearInterval(t); a.click(); return; }
      }
      if (n >= 20) clearInterval(t);
    }, 250);
  }

  async function tick() {
    if (!document.body || !isSiloSite()) return;
    checkJump();

    const peers = getTargetServers();
    if (!peers.length) return;

    const u = new URL(window.location.href);
    const q = (u.searchParams.get('q') || '').trim();
    const authMap = getAuthMap();
    const tokenSig = peers.map((p) => {
      const e = authMap[norm(p.url)];
      return e && e.auth ? String(e.ts || 1) : '0';
    }).join(',');

    if (u.pathname.startsWith('/catalog') && q.length >= 2) {
      const key = 's:' + q + ':' + tokenSig;
      const existingSec = document.getElementById(SEC_ID);
      if (key === lastKey && existingSec) return;
      if (!findSectionAnchor()) return;

      lastKey = key;
      const cached = searchCache.get(key);
      if (cached) {
        renderCatalogSection('No playable copies found on other Silo servers.', cached, q);
        return;
      }

      const s = ++seq;
      renderCatalogSection('Searching ' + peers.map((p) => p.name).join(', ') + '...', [], q);
      const res = await Promise.all(peers.map((p) => searchPeer(p, q)));
      if (s === seq) {
        searchCache.set(key, res);
        renderCatalogSection('No playable copies found on other Silo servers.', res, q);
      }
      return;
    }

    const idle = 'i:' + u.pathname + ':' + tokenSig;
    if (idle === lastKey && document.getElementById(PILL_ID)) return;
    lastKey = idle;
    renderIdlePill(peers.map((p) => {
      const e = authMap[norm(p.url)];
      return p.name + (e && e.auth ? ' ● Ready' : ' ○ Reload tab');
    }).join(' · '));
  }

  setInterval(tick, 750);
})();
// === END OF SCRIPT ===
