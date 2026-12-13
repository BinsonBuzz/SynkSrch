// ==UserScript==
// @name         SynkSrch - Silo Federated Search
// @namespace    https://github.com/
// @version      0.8.2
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
  //    Add your local LAN IP/port and/or your Remote Access URL (reverse proxy).
  //    These URLs are excluded from remote searches so you don't search yourself.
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
  const OWN_ORIGINS = new Set(MY_LOCAL_SERVER_URLS.map(norm).filter(Boolean));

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
  const detailCache = new Map();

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

  function isPlayable(it) {
    if (!it || typeof it !== 'object' || it.in_library === false) return false;
    if (it.in_library === true || it.available === true || it.owned === true) return true;
    if (Array.isArray(it.library_ids) && it.library_ids.length > 0) return true;
    if (it.library_id !== undefined && it.library_id !== null && String(it.library_id) !== '') return true;
    if (Array.isArray(it.versions) && it.versions.length > 0) return true;
    return Array.isArray(it.files) && it.files.length > 0;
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

  function formatSpecs(it) {
    const v = Array.isArray(it.versions) ? it.versions[0] : null;
    if (!v) return '';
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
    return parts.join(' · ');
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

  function toMatch(srv, base, it, q) {
    return {
      serverName: srv.name,
      baseUrl: base,
      cid: String(it.content_id || it.id || ''),
      title: it.title || q,
      year: it.year || '',
      kind: String(it.type || 'movie').toUpperCase(),
      quality: qualityBadge(it),
      specs: formatSpecs(it),
      poster: resolvePoster(base, it),
      contentRating: it.content_rating || '',
      imdb: it.rating_imdb ? Number(it.rating_imdb).toFixed(1) : '',
      genres: Array.isArray(it.genres) ? it.genres.slice(0, 4) : [],
      overview: it.overview || it.synopsis || '',
      runtime: it.runtime_minutes || it.runtime || 0,
      href: deepLink(base, it, q),
      enriched: Boolean(it.overview || it.synopsis)
    };
  }

  async function searchPeer(srv, q) {
    const base = norm(srv.url);
    const r = await remoteGet(base, '/api/v2/catalog?q=' + encodeURIComponent(q) + '&limit=15');
    if (r.noToken || r.status === 401 || r.status === 403 || (r.status === 200 && !r.json)) {
      return { srv: srv, auth: true, matches: [] };
    }
    if (r.status < 200 || r.status >= 300 || !r.json) {
      return { srv: srv, err: r.status, matches: [] };
    }
    const items = Array.isArray(r.json) ? r.json : (r.json.items || []);
    const matches = [];
    for (const it of items) {
      const kind = String(it.type || '').toLowerCase();
      if (kind && kind !== 'movie' && kind !== 'series') continue;
      if (isPlayable(it)) {
        matches.push(toMatch(srv, base, it, q));
      } else if (it.in_library === undefined && (it.content_id || it.id) && matches.length < 6) {
        const cid = it.content_id || it.id;
        const d = await remoteGet(base, '/api/v2/catalog/items/' + encodeURIComponent(cid));
        if (d.status === 200 && d.json && isPlayable(d.json)) {
          matches.push(toMatch(srv, base, d.json, q));
        }
      }
    }
    return { srv: srv, matches: matches };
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
      lastKey = '';
      tick();
    }
  }

  function getNativeCardStyle() {
    const spec = {
      matched: false,
      width: 214,
      height: 321,
      gap: '18px',
      radius: '12px',
      headingSize: '21px',
      headingWeight: '700',
      titleSize: '15.5px',
      titleWeight: '600',
      titleColor: '#f8fafc',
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
          break;
        }
      }

      for (const img of document.querySelectorAll('img')) {
        if (img.closest('#' + SEC_ID) || img.closest('nav') || img.closest('aside') || img.closest('header')) continue;
        const r = img.getBoundingClientRect();
        if (r.width < 130 || r.width > 340) continue;
        if (r.height < r.width * 1.35 || r.height > r.width * 1.65) continue;

        spec.matched = true;
        spec.width = Math.round(r.width);
        spec.height = Math.round(r.height);

        const imgBox = img.parentElement || img;
        const boxCs = window.getComputedStyle(imgBox);
        if (boxCs.borderRadius && boxCs.borderRadius !== '0px') {
          spec.radius = boxCs.borderRadius;
        } else {
          const imgCs = window.getComputedStyle(img);
          if (imgCs.borderRadius && imgCs.borderRadius !== '0px') spec.radius = imgCs.borderRadius;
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
              if (nr.top >= r.bottom - 2 && nr.top <= r.bottom + 60 && Math.abs(nr.left - r.left) < 24) {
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
            const gap1 = Math.round(textEls[0].getBoundingClientRect().top - r.bottom);
            if (gap1 >= 2 && gap1 <= 18) spec.titleMargin = gap1 + 'px';
          }
          if (textEls[1]) {
            const sCs = window.getComputedStyle(textEls[1]);
            spec.subSize = sCs.fontSize || spec.subSize;
            spec.subWeight = sCs.fontWeight || spec.subWeight;
            spec.subColor = sCs.color || spec.subColor;
            spec.subSpacing = sCs.letterSpacing || spec.subSpacing;
            const gap2 = Math.round(textEls[1].getBoundingClientRect().top - textEls[0].getBoundingClientRect().bottom);
            if (gap2 >= 0 && gap2 <= 14) spec.subMargin = gap2 + 'px';
          }
        }
        break;
      }
    } catch (_) {}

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
      width: '320px',
      'max-width': 'calc(100vw - 24px)',
      padding: '14px 16px',
      'border-radius': '12px',
      background: 'rgba(13, 17, 23, 0.97)',
      border: '1px solid rgba(96, 165, 250, 0.45)',
      'box-shadow': '0 18px 42px rgba(0, 0, 0, 0.8)',
      color: '#f1f5f9',
      'font-family': 'system-ui, -apple-system, sans-serif',
      'pointer-events': 'none',
      display: 'none',
      transition: 'opacity 0.12s ease'
    });
    return pop;
  }

  function renderPopoverContent(pop, m) {
    while (pop.firstChild) pop.removeChild(pop.firstChild);

    const topRow = document.createElement('div');
    css(topRow, { display: 'flex', 'align-items': 'flex-start', 'justify-content': 'space-between', gap: '8px', 'margin-bottom': '6px' });

    const titleEl = document.createElement('div');
    titleEl.textContent = m.title + (m.year ? ' (' + m.year + ')' : '');
    css(titleEl, { 'font-size': '15px', 'font-weight': '700', color: '#ffffff', 'line-height': '1.25' });
    topRow.appendChild(titleEl);

    const srvBadge = document.createElement('span');
    srvBadge.textContent = m.serverName;
    css(srvBadge, {
      'flex-shrink': '0', padding: '2px 7px', 'border-radius': '6px',
      background: 'rgba(59, 130, 246, 0.28)', border: '1px solid rgba(96, 165, 250, 0.65)',
      color: '#93c5fd', 'font-size': '11px', 'font-weight': '700'
    });
    topRow.appendChild(srvBadge);
    pop.appendChild(topRow);

    const metaRow = document.createElement('div');
    css(metaRow, { display: 'flex', 'flex-wrap': 'wrap', 'align-items': 'center', gap: '8px', 'font-size': '12px', color: '#94a3b8', 'margin-bottom': '8px' });
    if (m.imdb) {
      const imdb = document.createElement('span');
      imdb.textContent = '★ IMDb ' + m.imdb;
      css(imdb, { color: '#fbbf24', 'font-weight': '700' });
      metaRow.appendChild(imdb);
    }
    if (m.contentRating) {
      const cr = document.createElement('span');
      cr.textContent = m.contentRating;
      css(cr, { padding: '1px 5px', 'border-radius': '4px', border: '1px solid rgba(148, 163, 184, 0.4)', color: '#e2e8f0', 'font-size': '11px' });
      metaRow.appendChild(cr);
    }
    const kindSpan = document.createElement('span');
    kindSpan.textContent = m.kind + (m.runtime ? ' · ' + m.runtime + 'm' : '');
    metaRow.appendChild(kindSpan);
    pop.appendChild(metaRow);

    if (m.genres && m.genres.length) {
      const gRow = document.createElement('div');
      gRow.textContent = m.genres.join(' · ');
      css(gRow, { 'font-size': '11.5px', color: '#93c5fd', 'margin-bottom': '8px', 'font-weight': '500' });
      pop.appendChild(gRow);
    }

    const desc = document.createElement('div');
    desc.textContent = m.overview || (m.enriched ? 'No synopsis available.' : 'Loading details...');
    css(desc, {
      'font-size': '12.5px', color: '#cbd5e1', 'line-height': '1.45',
      display: '-webkit-box', '-webkit-line-clamp': '4', '-webkit-box-orient': 'vertical',
      overflow: 'hidden', 'margin-bottom': m.specs ? '10px' : '0'
    });
    pop.appendChild(desc);

    if (m.specs) {
      const specBox = document.createElement('div');
      specBox.textContent = m.specs;
      css(specBox, {
        'font-size': '11px', color: '#e2e8f0', background: 'rgba(255, 255, 255, 0.06)',
        padding: '5px 8px', 'border-radius': '6px', 'margin-bottom': '0', 'font-family': 'monospace'
      });
      pop.appendChild(specBox);
    }
  }

  function positionPopover(pop, anchor) {
    const rect = anchor.getBoundingClientRect();
    const pw = 320;
    const ph = pop.offsetHeight || 200;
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

  async function showHoverCard(anchor, m) {
    activeHoverCard = anchor;
    const pop = ensurePopover();
    const cacheKey = m.baseUrl + '|' + m.cid;
    const cached = detailCache.get(cacheKey);
    const current = cached || m;

    renderPopoverContent(pop, current);
    pop.style.setProperty('display', 'block', 'important');
    positionPopover(pop, anchor);

    if (!current.enriched && current.cid) {
      const d = await remoteGet(current.baseUrl, '/api/v2/catalog/items/' + encodeURIComponent(current.cid));
      if (d.status === 200 && d.json) {
        const updated = Object.assign({}, current, {
          overview: d.json.overview || d.json.synopsis || '',
          genres: Array.isArray(d.json.genres) ? d.json.genres.slice(0, 4) : current.genres,
          imdb: d.json.rating_imdb ? Number(d.json.rating_imdb).toFixed(1) : current.imdb,
          contentRating: d.json.content_rating || current.contentRating,
          runtime: d.json.runtime_minutes || d.json.runtime || current.runtime,
          specs: formatSpecs(d.json) || current.specs,
          quality: qualityBadge(d.json) || current.quality,
          enriched: true
        });
        detailCache.set(cacheKey, updated);
        if (activeHoverCard === anchor) {
          renderPopoverContent(pop, updated);
          positionPopover(pop, anchor);
        }
      }
    }
  }

  function hideHoverCard(anchor) {
    if (activeHoverCard === anchor) {
      activeHoverCard = null;
      const pop = document.getElementById(POP_ID);
      if (pop) pop.style.setProperty('display', 'none', 'important');
    }
  }

  function buildPosterCard(m, spec) {
    const card = document.createElement('a');
    card.href = m.href;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
    css(card, {
      display: 'flex',
      'flex-direction': 'column',
      width: spec.width + 'px',
      'flex-shrink': '0',
      'text-decoration': 'none',
      color: 'inherit',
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

    if (m.poster) {
      const img = document.createElement('img');
      img.src = m.poster;
      img.alt = m.title;
      img.loading = 'lazy';
      css(img, {
        position: 'relative', width: '100%', height: '100%',
        'object-fit': 'cover', display: 'block'
      });
      img.onerror = () => { img.style.display = 'none'; };
      box.appendChild(img);
    }

    if (m.quality) {
      const qTag = document.createElement('span');
      qTag.textContent = m.quality;
      css(qTag, {
        position: 'absolute', top: '9px', left: '9px', padding: '2px 7px',
        'border-radius': '5px', background: 'rgba(10, 14, 22, 0.82)',
        border: '1px solid rgba(255, 255, 255, 0.16)', color: '#f8fafc',
        'font-size': '11px', 'font-weight': '700', 'letter-spacing': '0.3px'
      });
      box.appendChild(qTag);
    }

    const srvTag = document.createElement('span');
    srvTag.textContent = m.serverName;
    css(srvTag, {
      position: 'absolute', top: '9px', right: '9px', padding: '2px 7px',
      'border-radius': '5px', background: 'rgba(37, 99, 235, 0.9)',
      color: '#ffffff', 'font-size': '11px', 'font-weight': '700',
      'box-shadow': '0 2px 6px rgba(0,0,0,0.5)'
    });
    box.appendChild(srvTag);

    if (m.contentRating || m.imdb) {
      const botGrad = document.createElement('div');
      css(botGrad, {
        position: 'absolute', left: '0', right: '0', bottom: '0',
        padding: '22px 9px 8px 9px',
        background: 'linear-gradient(to top, rgba(0,0,0,0.88), rgba(0,0,0,0))',
        display: 'flex', 'align-items': 'center', 'justify-content': 'space-between',
        'font-size': '11.5px', 'font-weight': '700'
      });

      const cr = document.createElement('span');
      cr.textContent = m.contentRating || '';
      css(cr, { color: '#e2e8f0' });
      botGrad.appendChild(cr);

      const im = document.createElement('span');
      im.textContent = m.imdb ? 'IMDb ' + m.imdb : '';
      css(im, { color: '#fbbf24' });
      botGrad.appendChild(im);

      box.appendChild(botGrad);
    }

    card.appendChild(box);

    const title = document.createElement('div');
    title.textContent = m.title;
    css(title, {
      'margin-top': spec.titleMargin,
      'font-size': spec.titleSize,
      'font-weight': spec.titleWeight,
      color: spec.titleColor,
      'line-height': '1.3',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap'
    });
    card.appendChild(title);

    const sub = document.createElement('div');
    sub.textContent = [m.year, m.kind].filter(Boolean).join(' · ');
    css(sub, {
      'margin-top': spec.subMargin,
      'font-size': spec.subSize,
      'font-weight': spec.subWeight,
      color: spec.subColor,
      'letter-spacing': spec.subSpacing,
      'line-height': '1.25'
    });
    card.appendChild(sub);

    card.addEventListener('mouseenter', () => {
      card.style.setProperty('transform', 'translateY(-3px)', 'important');
      box.style.setProperty('border-color', 'rgba(96, 165, 250, 0.85)', 'important');
      box.style.setProperty('box-shadow', '0 10px 24px rgba(37, 99, 235, 0.35)', 'important');
      showHoverCard(card, m);
    });
    card.addEventListener('mouseleave', () => {
      card.style.setProperty('transform', 'translateY(0)', 'important');
      box.style.setProperty('border-color', 'rgba(255, 255, 255, 0.1)', 'important');
      box.style.setProperty('box-shadow', '0 6px 16px rgba(0, 0, 0, 0.45)', 'important');
      hideHoverCard(card);
    });

    return card;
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

  function renderCatalogSection(statusText, results) {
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
      'font-family': 'system-ui, -apple-system, sans-serif'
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
      color: '#ffffff'
    });
    leftHead.appendChild(hTitle);

    const allMatches = [];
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
      } else {
        for (const m of r.matches) allMatches.push(m);
      }
    }

    if (allMatches.length > 0) {
      const cnt = document.createElement('span');
      cnt.textContent = allMatches.length + (allMatches.length === 1 ? ' match' : ' matches');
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

    if (allMatches.length > 0) {
      const row = document.createElement('div');
      css(row, {
        display: 'flex',
        'flex-wrap': 'nowrap',
        gap: cardSpec.gap,
        'overflow-x': 'auto',
        'padding-bottom': '6px',
        'scrollbar-width': 'thin'
      });
      for (const m of allMatches) {
        row.appendChild(buildPosterCard(m, cardSpec));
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

    const onOwn = OWN_ORIGINS.has(MY_ORIGIN);
    const peers = getServers().filter((s) => {
      const u = norm(s.url);
      return u !== MY_ORIGIN && !(onOwn && OWN_ORIGINS.has(u));
    });
    if (!peers.length) return;

    const u = new URL(window.location.href);
    const q = (u.searchParams.get('q') || '').trim();
    const authMap = getAuthMap();
    const tokenSig = peers.map((p) => {
      const e = authMap[norm(p.url)];
      return e && e.auth ? String(e.ts || 1) : '0';
    }).join(',');

    if (u.pathname.startsWith('/catalog') && q.length >= 2) {
      const spec = getNativeCardStyle();
      const key = 's:' + q + ':' + tokenSig + ':' + spec.width;
      if (key === lastKey && document.getElementById(SEC_ID)) return;
      if (!findSectionAnchor()) return;
      lastKey = key;
      const s = ++seq;
      renderCatalogSection('Searching ' + peers.map((p) => p.name).join(', ') + '...', []);
      const res = await Promise.all(peers.map((p) => searchPeer(p, q)));
      if (s === seq) renderCatalogSection('No playable copies found on other Silo servers.', res);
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
