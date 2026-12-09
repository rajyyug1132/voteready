// VoteReady voice guide: reads the page aloud and explains how to use it, in the chosen language.
// Speech comes from /api/tts (Gemini's natural voices, cached by the CDN) and falls back to the
// browser's own speech engine when the network or the service is unavailable.
(function () {
  'use strict';

  var LANG_BCP = { en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN', ta: 'ta-IN', te: 'te-IN', ml: 'ml-IN' };
  var LANG_NAMES = { en: 'English', hi: 'हिन्दी', kn: 'ಕನ್ನಡ', ta: 'தமிழ்', te: 'తెలుగు', ml: 'മലയാളം' };
  var PREF_KEY = 'voteready_voice';
  var CHUNK = 220;           // characters per request: short chunks start playing sooner
  var NET_TIMEOUT = 15000;   // after this, use the browser voice for the chunk instead

  function T(en) { return typeof window.vrT === 'function' ? window.vrT(en) : en; }
  function lang() { return (typeof currentLang !== 'undefined' && LANG_BCP[currentLang]) ? currentLang : 'en'; }

  var prefs = { tap: false, guide: false, slow: false };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); } catch (_) { }
  function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (_) { } }

  // ---------- text → chunks ----------
  function clean(t) { return String(t || '').replace(/[↗→←✓●·]/g, ' ').replace(/\s+/g, ' ').trim(); }
  function chunks(text) {
    text = clean(text);
    if (!text) return [];
    // Split after sentence ends (Latin and Devanagari danda), keep pieces under CHUNK.
    // Split only where punctuation is followed by a space, so "voters.eci.gov.in" stays whole.
    var parts = text.split(/(?<=[.!?।॥])\s+/);
    var out = [], cur = '';
    parts.forEach(function (p) {
      p = p.trim();
      if (!p) return;
      while (p.length > CHUNK) {
        var cut = p.lastIndexOf(',', CHUNK); if (cut < 60) cut = p.lastIndexOf(' ', CHUNK); if (cut < 60) cut = CHUNK;
        if (cur) { out.push(cur); cur = ''; }
        out.push(p.slice(0, cut + 1).trim()); p = p.slice(cut + 1).trim();
      }
      // The first sentence goes alone, so the voice starts as soon as possible.
      if (cur && (!out.length || (cur + ' ' + p).length > CHUNK)) { out.push(cur); cur = p; } else cur = cur ? cur + ' ' + p : p;
    });
    if (cur) out.push(cur);
    return out;
  }

  // ---------- neural voice (server) ----------
  var netDownUntil = 0;
  var audioCache = new Map(); // key → Promise<objectURL>
  function ttsUrl(l, text) { return '/api/tts?lang=' + l + '&text=' + encodeURIComponent(text); }
  function fetchAudio(l, text) {
    var key = l + '|' + text;
    if (audioCache.has(key)) return audioCache.get(key);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, NET_TIMEOUT);
    var p = fetch(ttsUrl(l, text), ctrl ? { signal: ctrl.signal } : undefined).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('tts ' + r.status);
      return r.blob();
    }).then(function (b) {
      if (!b.size) throw new Error('empty audio');
      return URL.createObjectURL(b);
    });
    p.catch(function () { audioCache.delete(key); });
    audioCache.set(key, p);
    if (audioCache.size > 60) audioCache.delete(audioCache.keys().next().value);
    return p;
  }
  function canUseNet() { return location.protocol !== 'file:' && navigator.onLine !== false && Date.now() > netDownUntil; }

  // ---------- browser voice (fallback) ----------
  var synth = window.speechSynthesis || null;
  function browserVoice(l) {
    if (!synth) return null;
    var bcp = LANG_BCP[l], base = bcp.slice(0, 2);
    var vs = synth.getVoices().filter(function (v) { return v.lang && (v.lang.replace('_', '-') === bcp || v.lang.slice(0, 2) === base); });
    if (!vs.length) return null;
    // Prefer the most natural-sounding voices the device offers.
    var rank = function (v) { var n = v.name; return (/natural|neural|online|enhanced|premium/i.test(n) ? 4 : 0) + (/google/i.test(n) ? 2 : 0) + (v.lang.replace('_', '-') === bcp ? 1 : 0); };
    return vs.sort(function (a, b) { return rank(b) - rank(a); })[0];
  }
  if (synth && synth.onvoiceschanged !== undefined) synth.onvoiceschanged = function () { };
  function speakBrowser(l, text) {
    return new Promise(function (resolve, reject) {
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return reject(new Error('no speech'));
      var v = browserVoice(l);
      if (!v && l !== 'en' && l !== 'hi') return reject(new Error('no voice for ' + l));
      var u = new SpeechSynthesisUtterance(text);
      u.lang = LANG_BCP[l];
      if (v) u.voice = v;
      u.rate = prefs.slow ? 0.8 : 0.95;
      u.onend = function () { resolve(); };
      u.onerror = function (e) { if (e && (e.error === 'interrupted' || e.error === 'canceled')) resolve(); else reject(e); };
      synth.speak(u);
    });
  }

  // ---------- player ----------
  var audio = new Audio();
  audio.preload = 'auto';
  var job = 0;           // increments on every new speak/stop, so stale callbacks do nothing
  var state = { speaking: false, loading: false, owner: null, el: null };
  var listeners = [];
  function emit() { listeners.forEach(function (f) { try { f(state); } catch (_) { } }); }
  function onChange(f) { listeners.push(f); }

  function mark(el) {
    if (state.el) state.el.classList.remove('vr-reading');
    state.el = el || null;
    if (el) {
      el.classList.add('vr-reading');
      var r = el.getBoundingClientRect();
      if (r.top < 70 || r.bottom > innerHeight - 90) el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }

  function playUrl(url, my) {
    return new Promise(function (resolve, reject) {
      if (my !== job) return resolve();
      audio.src = url;
      audio.playbackRate = prefs.slow ? 0.85 : 1;
      try { audio.preservesPitch = true; } catch (_) { }
      audio.onended = function () { resolve(); };
      audio.onerror = function () { reject(new Error('audio error')); };
      var p = audio.play();
      if (p && p.catch) p.catch(reject);
    });
  }

  function stop() {
    job++;
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (_) { }
    if (synth) synth.cancel();
    mark(null);
    var was = state.speaking || state.loading;
    state.speaking = false; state.loading = false; state.owner = null;
    if (was) emit();
  }

  // items: string, or array of strings / {text, el}
  async function speak(items, opts) {
    opts = opts || {};
    stop();
    var my = job;
    var l = opts.lang || lang();
    if (!Array.isArray(items)) items = [items];
    var queue = [];
    items.forEach(function (it) {
      var text = typeof it === 'string' ? it : it.text, el = typeof it === 'string' ? null : it.el;
      chunks(text).forEach(function (c) { queue.push({ text: c, el: el }); });
    });
    if (!queue.length) return;
    state.speaking = true; state.loading = true; state.owner = opts.owner || null; emit();
    var useNet = canUseNet();
    try {
      for (var i = 0; i < queue.length; i++) {
        if (my !== job) return;
        var q = queue[i];
        mark(q.el);
        var done = false;
        if (useNet) {
          // Fetch this chunk and the next two in parallel so playback does not pause between sentences.
          var current = fetchAudio(l, q.text);
          for (var k = i + 1; k <= i + 2 && k < queue.length; k++) fetchAudio(l, queue[k].text).catch(function () { });
          try {
            var url = await current;
            if (my !== job) return;
            state.loading = false; emit();
            await playUrl(url, my);
            done = true;
          } catch (e) {
            if (my !== job) return;
            if (e && e.name === 'NotAllowedError') { blocked(); stop(); return; }
            useNet = false; netDownUntil = Date.now() + 60 * 1000;
          }
        }
        if (!done) {
          state.loading = false; emit();
          try { await speakBrowser(l, q.text); }
          catch (e2) { if (my === job) { notice(T('Voice for this language needs an internet connection.')); stop(); } return; }
        }
      }
    } finally {
      if (my === job) { mark(null); state.speaking = false; state.loading = false; state.owner = null; emit(); }
    }
  }

  function sayLangName(code) {
    if (!LANG_NAMES[code]) return;
    speak(LANG_NAMES[code], { lang: code, owner: 'lang' });
  }

  // ---------- page reading ----------
  var BLOCKS = 'h1, h2, h3, h4, p, li, summary, label, dt, dd, .unit-label, .jtitle, .jdesc, .chip, .answer, .info-box, td, th';
  function visible(el) {
    if (el.closest('[hidden], [aria-hidden="true"], .visually-hidden, .vr-voice, .lang-menu, script, style, nav')) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }
  function readableBlocks(root) {
    var picked = [];
    (root || document.querySelector('main') || document.body).querySelectorAll(BLOCKS).forEach(function (el) {
      if (!visible(el)) return;
      if (picked.some(function (p) { return p.contains(el); })) return;
      var text = clean(el.innerText || el.textContent);
      if (text.length < 2) return;
      picked.push(el);
    });
    return picked.map(function (el) { return { text: clean(el.innerText || el.textContent), el: el }; });
  }
  function readPage() { speak(readableBlocks(), { owner: 'page' }); }

  var PAGE_HELP = {
    index: 'Welcome to VoteReady. This website helps you get ready to vote, one step at a time. At the top of the screen is a menu with four pages. Checklist shows the eight steps to follow before you vote. Booth lets you practise voting on a model machine. Ask lets you ask a question about voting. State map shows information for your state. To hear any text on the screen, turn on Tap to hear, then tap the text.',
    checklist: 'This is the checklist page. It has eight steps to get ready to vote. Tap a step to open it, and press Read aloud to hear it. When you finish a step, tick the box next to it. Further down, tap the ID cards you have, to find out if you can vote with them.',
    booth: 'This is the practice booth. First, see each station inside a polling booth, one at a time. Press Next to move ahead. Then cast a practice vote: press Ballot on the Control Unit, then press the blue button next to a candidate. This is only practice. The candidates are not real.',
    qa: 'This is the Ask page. Type your question in the box and press Send, or tap one of the example questions. The answer appears below. Press Read aloud to hear it. Further down, tap a myth to see the real fact.',
    map: "This is the state map. Choose your state from the list, or tap your state on the map. You will see the number of seats, the link to your state's election office, and the voter helpline number, 1950."
  };
  function pageKey() {
    var f = (location.pathname.split('/').pop() || 'index.html').replace('.html', '');
    return PAGE_HELP[f] ? f : 'index';
  }
  function help() { speak(T(PAGE_HELP[pageKey()]), { owner: 'help' }); }

  // ---------- tap to hear ----------
  var INTERACTIVE = 'a, button, select, input, textarea, summary, [role="button"], .id-card';
  function labelOf(el) {
    if (el.matches('select')) return (el.labels && el.labels[0] ? clean(el.labels[0].textContent) + '. ' : '') + clean(el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '');
    if (el.matches('input, textarea')) return clean((el.labels && el.labels[0] && el.labels[0].textContent) || el.getAttribute('aria-label') || el.placeholder || '');
    return clean(el.getAttribute('aria-label') && !el.textContent.trim() ? el.getAttribute('aria-label') : (el.innerText || el.textContent));
  }
  function onTap(e) {
    if (!prefs.tap) return;
    var t = e.target;
    if (!t.closest || t.closest('.vr-voice, .lang-menu, #lang-toggle')) return;
    var ctl = t.closest(INTERACTIVE);
    if (ctl) {
      // Controls still work; their label is spoken as they are pressed.
      var lbl = labelOf(ctl);
      if (lbl) speak({ text: lbl, el: ctl }, { owner: 'tap' });
      return;
    }
    var block = t.closest(BLOCKS);
    if (!block || !visible(block)) return;
    var text = clean(block.innerText || block.textContent);
    if (text) speak({ text: text, el: block }, { owner: 'tap' });
  }
  document.addEventListener('click', onTap, true);
  // Keyboard users hear controls as they focus them.
  document.addEventListener('focusin', function (e) {
    if (!prefs.tap || !e.target.matches || !e.target.matches(INTERACTIVE) || e.target.closest('.vr-voice, .lang-menu')) return;
    if (e.target.matches(':focus-visible')) { var l = labelOf(e.target); if (l) speak({ text: l, el: e.target }, { owner: 'tap' }); }
  });

  // ---------- dock UI ----------
  var ICON_SPEAKER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path class="w1" d="M15.5 9a4 4 0 0 1 0 6"/><path class="w2" d="M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>';
  var ICON_STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg>';
  var dock, fab, panel, toast;

  function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
  function keyed(e, en) { e.dataset.key = en; e.textContent = T(en); return e; }

  function build() {
    dock = el('div', 'vr-voice');
    dock.setAttribute('translate', 'no');
    fab = el('button', 'vr-voice-fab');
    fab.type = 'button';
    fab.setAttribute('aria-expanded', 'false');
    fab.setAttribute('aria-controls', 'vr-voice-panel');
    fab.innerHTML = ICON_SPEAKER + '<span class="vr-voice-fab-lbl"></span>';
    panel = el('div', 'vr-voice-panel');
    panel.id = 'vr-voice-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'group');

    var title = keyed(el('p', 'vr-voice-title'), 'Voice guide');
    var bRead = el('button', 'vr-vbtn vr-vbtn-main'); bRead.type = 'button';
    bRead.innerHTML = '<span class="vr-vi" aria-hidden="true">▶</span><span></span>'; keyed(bRead.lastChild, 'Read this page');
    var bHelp = el('button', 'vr-vbtn'); bHelp.type = 'button';
    bHelp.innerHTML = '<span class="vr-vi" aria-hidden="true">?</span><span></span>'; keyed(bHelp.lastChild, 'How to use this page');
    var bStop = el('button', 'vr-vbtn'); bStop.type = 'button';
    bStop.innerHTML = '<span class="vr-vi" aria-hidden="true">■</span><span></span>'; keyed(bStop.lastChild, 'Stop');

    function sw(id, en, prop) {
      var row = el('label', 'vr-switch');
      var inp = el('input'); inp.type = 'checkbox'; inp.id = id; inp.checked = !!prefs[prop]; inp.setAttribute('role', 'switch');
      var sp = keyed(el('span'), en);
      row.append(inp, el('span', 'vr-switch-ui'), sp);
      inp.addEventListener('change', function () {
        prefs[prop] = inp.checked; savePrefs();
        document.documentElement.classList.toggle('vr-tap-on', !!prefs.tap);
        if (inp.checked) speak(T(en) + '. ' + T('On'), { owner: 'ui' }); else speak(T(en) + '. ' + T('Off'), { owner: 'ui' });
      });
      return row;
    }
    var sTap = sw('vr-tap', 'Tap to hear', 'tap');
    var sGuide = sw('vr-guide', 'Explain each page when it opens', 'guide');
    var sSlow = sw('vr-slow', 'Speak slowly', 'slow');
    var langRow = el('div', 'vr-voice-langs');
    langRow.setAttribute('role', 'group');
    Object.keys(LANG_NAMES).forEach(function (code) {
      var b = el('button', 'vr-lang'); b.type = 'button'; b.lang = code; b.dataset.lang = code; b.textContent = LANG_NAMES[code];
      b.addEventListener('click', function () {
        if (typeof window.setLanguage === 'function') window.setLanguage(code).then(function () { help(); });
      });
      langRow.appendChild(b);
    });
    var langLbl = keyed(el('p', 'vr-voice-sub'), 'Language');
    panel.append(title, bRead, bHelp, bStop, sTap, sGuide, sSlow, langLbl, langRow);
    toast = el('p', 'vr-voice-toast'); toast.hidden = true; toast.setAttribute('role', 'status');
    dock.append(panel, toast, fab);
    document.body.appendChild(dock);
    document.documentElement.classList.toggle('vr-tap-on', !!prefs.tap);

    fab.addEventListener('click', function () {
      if (state.speaking && panel.hidden) { stop(); return; }
      var open = panel.hidden;
      panel.hidden = !open;
      fab.setAttribute('aria-expanded', open ? 'true' : 'false');
      dock.classList.remove('is-hint');
      try { localStorage.setItem('voteready_voice_seen', '1'); } catch (_) { }
      if (open) { syncLangs(); bRead.focus({ preventScroll: true }); }
    });
    bRead.addEventListener('click', function () { close(); readPage(); });
    bHelp.addEventListener('click', function () { close(); help(); });
    bStop.addEventListener('click', function () { stop(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) { close(); fab.focus(); } });
    document.addEventListener('click', function (e) { if (!panel.hidden && !dock.contains(e.target)) close(); });

    onChange(syncFab);
    window.addEventListener('languageChanged', function () { stop(); syncFab(); syncLangs(); translateKeys(); });
    syncFab();
    try { if (!localStorage.getItem('voteready_voice_seen')) dock.classList.add('is-hint'); } catch (_) { }
  }
  function close() { panel.hidden = true; fab.setAttribute('aria-expanded', 'false'); }
  function translateKeys() { dock.querySelectorAll('[data-key]').forEach(function (e) { e.textContent = T(e.dataset.key); }); }
  function syncLangs() { dock.querySelectorAll('.vr-lang').forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.lang === lang() ? 'true' : 'false'); }); }
  function syncFab() {
    var busy = state.speaking || state.loading;
    fab.classList.toggle('is-speaking', state.speaking && !state.loading);
    fab.classList.toggle('is-loading', state.loading);
    fab.innerHTML = (busy ? ICON_STOP : ICON_SPEAKER) + '<span class="vr-voice-fab-lbl"></span>';
    fab.lastChild.textContent = busy ? T('Stop') : T('Listen');
    fab.setAttribute('aria-label', busy ? T('Stop') : T('Voice guide'));
  }
  var toastTimer;
  function notice(msg) {
    if (!toast) return;
    toast.textContent = msg; toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { toast.hidden = true; }, 6000);
  }
  function blocked() { if (dock) dock.classList.add('is-hint'); }

  function init() {
    build();
    // Explain the page on arrival if the user asked for that. Browsers may block sound until the first tap.
    if (prefs.guide) {
      var go = function () { setTimeout(help, 400); };
      if (typeof currentLang !== 'undefined' && currentLang !== 'en' && currentLang !== 'hi' && !(window.VR_DICTS && window.VR_DICTS[currentLang])) {
        window.addEventListener('languageChanged', go, { once: true });
      } else go();
    }
    window.addEventListener('pagehide', stop);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.VRVoice = { speak: speak, stop: stop, onChange: onChange, state: state, readPage: readPage, help: help, sayLangName: sayLangName, chunks: chunks, PAGE_HELP: PAGE_HELP };
})();
