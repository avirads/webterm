/* Browser terminal client for ttyd (mobile-first).
 * Protocol (ttyd 1.7): first WS frame is JSON {AuthToken,columns,rows};
 * then client sends '0'+data (input), '1'+json (resize), '2' pause, '3' resume.
 * Server sends '0'+data (output), '1'+title, '2'+preferences json.
 */
(function () {
  'use strict';

  var CMD = { INPUT: '0', RESIZE: '1', PAUSE: '2', RESUME: '3' };
  var SRV = { OUTPUT: '0', TITLE: '1', PREFS: '2' };
  var FLOW = { limit: 100000, high: 10, low: 5 };

  var qs = new URLSearchParams(location.search);
  /* Only a coarse pointer (touch) shows the key bar by default; `(hover: none)`
   * also matches headless/desktop browsers and would show it everywhere. */
  var coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  var FONT_KEY = 'webterm.fontSize';

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  /* Font size: small screens get smaller default text, user choice is sticky. */
  function defaultFontSize() {
    var w = Math.min(window.innerWidth, 520);
    if (w < 360) return 11.5;
    if (w < 420) return 12.5;
    if (w < 700) return 13.5;
    return 15;
  }
  var storedFont = parseFloat(localStorage.getItem(FONT_KEY));
  var fontSize = clamp(parseFloat(qs.get('font')) || storedFont || defaultFontSize(), 8, 30);

  /* ---------- terminal ---------- */
  var term = new Terminal({
    fontSize: fontSize,
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    fontWeight: '400',
    fontWeightBold: '700',
    lineHeight: 1.18,
    letterSpacing: 0,
    cursorBlink: true,
    cursorStyle: 'bar',
    scrollback: 10000,
    scrollOnUserInput: true,
    smoothScrollDuration: 0,
    macOptionIsMeta: true,
    allowTransparency: false,
    theme: {
      background: '#0b0b12',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#0b0b12',
      selectionBackground: '#585b70',
      black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
      blue: '#89b4fa', magenta: '#cba6f7', cyan: '#94e2d5', white: '#bac2de',
      brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
      brightBlue: '#89b4fa', brightMagenta: '#cba6f7', brightCyan: '#94e2d5', brightWhite: '#a6adc8'
    }
  });

  var fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  try { term.loadAddon(new WebLinksAddon.WebLinksAddon()); } catch (err) { /* optional */ }

  var screenEl = document.getElementById('terminal');
  term.open(screenEl);

  /* ---------- layout: visualViewport keeps the terminal above the keyboard ---------- */
  function applyViewportHeight() {
    var vv = window.visualViewport;
    var h = (vv && vv.height) || window.innerHeight || document.documentElement.clientHeight;
    document.documentElement.style.setProperty('--vh', Math.round(h) + 'px');
  }

  var fitTimer = 0;
  function scheduleFit(delay) {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(function () {
      applyViewportHeight();
      try { fitAddon.fit(); } catch (err) { /* terminal not ready */ }
    }, delay === undefined ? 90 : delay);
  }

  /* ---------- overlay + toast ---------- */
  var overlay = document.getElementById('overlay');
  var overlayMsg = document.getElementById('overlay-msg');
  var overlayBtn = document.getElementById('overlay-btn');
  var overlayCb = null;

  function showOverlay(message, buttonLabel, cb) {
    overlayMsg.textContent = message;
    overlayBtn.textContent = buttonLabel || 'Reconnect';
    overlayCb = cb || null;
    overlay.hidden = false;
  }
  function hideOverlay() { overlay.hidden = true; overlayCb = null; }
  overlayBtn.addEventListener('click', function () {
    var cb = overlayCb;
    hideOverlay();
    if (cb) cb();
  });

  var toastEl = document.getElementById('toast');
  var toastTimer = 0;
  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, 1400);
  }

  /* ---------- websocket client ---------- */
  var ws = null;
  var token = null;
  var everOpened = false;
  var attempt = 0;
  var retryTimer = 0;
  var pendingWrites = 0;
  var writtenBytes = 0;
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function wsOpen() { return ws && ws.readyState === WebSocket.OPEN; }

  async function fetchToken() {
    try {
      var res = await fetch('/token', { cache: 'no-store' });
      if (res.ok) token = (await res.json()).token;
    } catch (err) { /* keep previous token, retried on reconnect */ }
  }

  function sendInput(data) {
    if (!wsOpen()) return;
    if (typeof data === 'string') {
      ws.send(CMD.INPUT + data);
    } else {
      var buf = new Uint8Array(data.length + 1);
      buf[0] = CMD.INPUT.charCodeAt(0);
      buf.set(data, 1);
      ws.send(buf);
    }
  }

  /* Flow control, same thresholds ttyd's own client uses. */
  function writeOutput(bytes) {
    writtenBytes += bytes.length;
    if (writtenBytes > FLOW.limit) {
      term.write(bytes, function () {
        pendingWrites = Math.max(pendingWrites - 1, 0);
        if (pendingWrites < FLOW.low && wsOpen()) ws.send(CMD.RESUME);
      });
      pendingWrites += 1;
      writtenBytes = 0;
      if (pendingWrites > FLOW.high && wsOpen()) ws.send(CMD.PAUSE);
    } else {
      term.write(bytes);
    }
  }

  function connect() {
    clearTimeout(retryTimer);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/ws', ['tty']);
    ws.binaryType = 'arraybuffer';

    ws.onopen = function () {
      attempt = 0;
      ws.send(JSON.stringify({ AuthToken: token, columns: term.cols, rows: term.rows }));
      if (everOpened) { term.reset(); toast('Reconnected'); }
      everOpened = true;
      hideOverlay();
      term.focus();
    };

    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string') { handleServerText(ev.data); return; }
      var bytes = new Uint8Array(ev.data);
      if (!bytes.length) return;
      var cmd = String.fromCharCode(bytes[0]);
      var body = bytes.subarray(1);
      if (cmd === SRV.OUTPUT) writeOutput(body);
      else if (cmd === SRV.TITLE) {
        var title = decoder.decode(body);
        if (title) document.title = title + ' \u2014 Terminal';
      }
      /* SRV.PREFS: server-side client options, intentionally ignored */
    };

    ws.onclose = function (ev) {
      ws = null;
      if (ev && ev.code === 1000) {
        showOverlay('Session closed.', 'Reconnect', connect);
        return;
      }
      scheduleReconnect();
    };

    ws.onerror = function () { /* handled by onclose */ };
  }

  function scheduleReconnect() {
    attempt += 1;
    var delay = Math.min(500 * Math.pow(2, attempt - 1), 5000);
    showOverlay(attempt > 2 ? 'Still reconnecting\u2026' : 'Reconnecting\u2026', 'Retry now', function () {
      clearTimeout(retryTimer);
      attempt = 0;
      connect();
    });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(async function () {
      await fetchToken();
      connect();
    }, delay);
  }

  function handleServerText(text) {
    /* ttyd 1.7 sends binary frames; text handling kept for safety. */
    if (!text) return;
    var cmd = text[0];
    var body = text.slice(1);
    if (cmd === SRV.PREFS) return;
    if (cmd === SRV.TITLE) { document.title = body + ' \u2014 Terminal'; return; }
    if (cmd === SRV.OUTPUT) term.write(body);
  }

  /* ---------- terminal -> server ---------- */
  function bytesFromBinary(str) {
    var arr = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) arr[i] = str.charCodeAt(i);
    return arr;
  }

  term.onData(function (data) { sendInput(data); });
  term.onBinary(function (data) { sendInput(bytesFromBinary(data)); });
  term.onResize(function (size) {
    if (wsOpen()) ws.send(CMD.RESIZE + JSON.stringify({ columns: size.cols, rows: size.rows }));
  });

  /* ---------- touch key bar ---------- */
  var KEYMAP = {
    esc: '\x1b',
    tab: '\t',
    'ctrl-c': '\x03',
    'ctrl-d': '\x04',
    'ctrl-z': '\x1a',
    'ctrl-l': '\x0c',
    enter: '\r',
    up: '\x1b[A',
    down: '\x1b[B',
    right: '\x1b[C',
    left: '\x1b[D',
    home: '\x1b[H',
    end: '\x1b[F',
    pgup: '\x1b[5~',
    pgdn: '\x1b[6~'
  };
  var sticky = { ctrl: false, alt: false };

  function setSticky(name, on) {
    sticky[name] = on;
    var btns = document.querySelectorAll('[data-sticky="' + name + '"]');
    for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function toggleKeyboard() {
    var ta = document.querySelector('.xterm-helper-textarea');
    if (ta && document.activeElement === ta) {
      term.blur();
      if (ta.blur) ta.blur();
    } else {
      term.focus();
    }
  }

  function setFont(px) {
    fontSize = clamp(px, 8, 30);
    localStorage.setItem(FONT_KEY, String(fontSize));
    term.options.fontSize = fontSize;
    scheduleFit(30);
    toast(fontSize + 'px');
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    toast(ok ? 'Copied' : 'Copy failed');
    term.focus();
  }

  function copySelection() {
    var text = term.getSelection();
    if (!text) { toast('Nothing selected'); return; }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { toast('Copied'); }, function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }

  async function pasteClipboard() {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        var text = await navigator.clipboard.readText();
        if (text) { sendInput(text); toast('Pasted'); return; }
      } catch (err) { /* HTTP page: clipboard API unavailable, use prompt */ }
    }
    var manual = window.prompt('Paste text to send to the terminal:');
    if (manual) sendInput(manual);
  }

  function toggleFullscreen() {
    var el = document.documentElement;
    if (document.fullscreenElement) {
      if (document.exitFullscreen) document.exitFullscreen();
      return;
    }
    if (el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: 'hide' }).catch(function () { toast('Fullscreen blocked'); });
    } else {
      toast('Fullscreen unsupported');
    }
  }

  function handleButton(btn) {
    var key = btn.getAttribute('data-key');
    var stickyName = btn.getAttribute('data-sticky');
    var action = btn.getAttribute('data-action');

    if (key) { sendInput(KEYMAP[key] || ''); term.focus(); return; }
    if (stickyName) { setSticky(stickyName, !sticky[stickyName]); term.focus(); return; }

    switch (action) {
      case 'kbd': toggleKeyboard(); break;
      case 'paste': pasteClipboard(); break;
      case 'copy': copySelection(); break;
      case 'font-dec': setFont(fontSize - 1); break;
      case 'font-inc': setFont(fontSize + 1); break;
      case 'fullscreen': toggleFullscreen(); break;
      case 'keys': document.body.classList.toggle('show-keys'); scheduleFit(30); break;
      case 'voice': if (wantListening) voiceStop(); else voiceStart(); break;
      case 'voice-stop': voiceStop(); break;
      case 'voice-run': setAutoRun(!autoRun); break;
      case 'voice-sym': setSymbols(!symbolsOn); break;
    }
  }

  var keysEl = document.getElementById('keys');
  keysEl.addEventListener('pointerdown', function (ev) {
    var btn = ev.target.closest('button');
    if (!btn) return;
    ev.preventDefault(); /* keep the soft keyboard up and the terminal focused */
    handleButton(btn);
  });
  keysEl.addEventListener('click', function (ev) {
    /* keyboard activation (Enter/Space) reports detail === 0 */
    if (ev.detail !== 0) return;
    var btn = ev.target.closest('button');
    if (btn) handleButton(btn);
  });

  /* Sticky Ctrl/Alt for hardware keyboards (tablets, desktop). */
  term.attachCustomKeyEventHandler(function (ev) {
    if (ev.type !== 'keydown' || (!sticky.ctrl && !sticky.alt)) return true;

    var out = null;
    if (ev.key && ev.key.length === 1) {
      var ch = ev.key;
      var code = ch.toUpperCase().charCodeAt(0);
      var mapped = ch;
      if (sticky.ctrl) {
        if (code >= 64 && code <= 95) mapped = String.fromCharCode(code - 64);
        else if (ch === ' ') mapped = '\x00';
        else if (ch === '?') mapped = '\x7f';
      }
      if (sticky.alt) mapped = '\x1b' + mapped;
      out = mapped;
    } else if (sticky.ctrl && ev.key === 'ArrowLeft') out = '\x1b[1;5D';
    else if (sticky.ctrl && ev.key === 'ArrowRight') out = '\x1b[1;5C';
    else if (sticky.alt && ev.key === 'Backspace') out = '\x1b\x7f';

    if (out === null) return true;
    sendInput(out);
    setSticky('ctrl', false);
    setSticky('alt', false);
    return false;
  });

  /* ---------- voice input (Web Speech API) ---------- */
  var SpeechRecognitionImpl = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recog = null;
  var wantListening = false;
  var voiceEl = document.getElementById('voice');
  var voiceTextEl = document.getElementById('voice-text');
  var voiceRunEl = document.getElementById('voice-run');
  var autoRun = localStorage.getItem('webterm.autoRun') === '1';
  var symbolsOn = localStorage.getItem('webterm.voiceSymbols') !== '0';

  /* Spoken shell punctuation, applied when the "sym" toggle is on.
   * Path-ish words glue on both sides ("app dot js" -> "app.js"), flags glue
   * on the right only ("echo dash n" -> "echo -n"), operators keep spaces
   * ("ls pipe wc" -> "ls | wc"). */
  var SYMBOL_RULES = [
    [/\s*\bslash\b\s*/gi, '/'],
    [/\s*\bbackslash\b\s*/gi, '\\'],
    [/\s*\bdot\b\s*/gi, '.'],
    [/\s*\bunderscore\b\s*/gi, '_'],
    [/\s*\bcolons?\b\s*/gi, ':'],
    [/\s*\bsemicolons?\b\s*/gi, ';'],
    [/\s*\btilde\b\s*/gi, '~'],
    [/\s*\bat sign\b\s*/gi, '@'],
    [/\b(dash|hyphen|minus)\b\s*/gi, '-'],
    [/\bplus\b\s*/gi, '+'],
    [/\bpipe\b/gi, ' | '],
    [/\b(asterisk|star)\b/gi, ' * '],
    [/\bgreater than\b/gi, ' > '],
    [/\bless than\b/gi, ' < '],
    [/\bampersand\b/gi, ' & '],
    [/\bequals\b/gi, ' = '],
    [/\bdollar sign\b/gi, ' $ '],
    [/\bdouble quote\b/gi, '"'],
    [/\bsingle quote\b/gi, "'"],
    [/\bopen paren\b/gi, '('],
    [/\bclose paren\b/gi, ')']
  ];

  function voiceSupported() { return !!SpeechRecognitionImpl && window.isSecureContext; }

  function applySymbols(text) {
    if (!symbolsOn) return text;
    var out = text;
    for (var i = 0; i < SYMBOL_RULES.length; i++) out = out.replace(SYMBOL_RULES[i][0], SYMBOL_RULES[i][1]);
    return out.replace(/\s{2,}/g, ' ').trim();
  }

  function setSymbols(on) {
    symbolsOn = on;
    localStorage.setItem('webterm.voiceSymbols', on ? '1' : '0');
    var btn = document.getElementById('voice-sym');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    toast(on ? 'Voice: spoken symbols on' : 'Voice: plain dictation');
  }

  function setAutoRun(on) {
    autoRun = on;
    localStorage.setItem('webterm.autoRun', on ? '1' : '0');
    voiceRunEl.setAttribute('aria-pressed', on ? 'true' : 'false');
    toast(on ? 'Voice: send Enter after each phrase' : 'Voice: insert only (no Enter)');
  }

  function setMicState(on) {
    var mic = document.querySelector('[data-action="voice"]');
    if (mic) mic.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function voiceStop(quiet) {
    wantListening = false;
    if (recog) { try { recog.stop(); } catch (err) { /* not running */ } }
    document.body.classList.remove('voice-on');
    setMicState(false);
    scheduleFit(40); /* reclaim the pill's space */
    if (!quiet) toast('Voice input stopped');
  }

  function voiceStart() {
    if (!voiceSupported()) {
      toast(window.isSecureContext
        ? 'Voice input is not supported in this browser'
        : 'Voice needs HTTPS \u2014 open the https:// address');
      return;
    }
    if (!recog) {
      recog = new SpeechRecognitionImpl();
      recog.lang = qs.get('lang') || navigator.language || 'en-US';
      recog.continuous = true;
      recog.interimResults = true;
      recog.maxAlternatives = 1;

      recog.onstart = function () {
        document.body.classList.add('voice-on');
        voiceTextEl.textContent = 'Listening\u2026';
        setMicState(true);
        scheduleFit(40); /* the pill took vertical space */
      };

      recog.onresult = function (ev) {
        var interim = '';
        var finals = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var res = ev.results[i];
          if (res.isFinal) finals += res[0].transcript;
          else interim += res[0].transcript;
        }
        if (interim) voiceTextEl.textContent = interim;
        if (finals) {
          var text = applySymbols(finals);
          if (text) {
            sendInput(autoRun ? text + '\r' : text + ' ');
            voiceTextEl.textContent = text;
          }
        }
      };

      recog.onerror = function (ev) {
        var msg = ev.error === 'not-allowed' || ev.error === 'service-not-allowed'
          ? 'Microphone permission denied'
          : ev.error === 'no-speech' ? 'No speech detected'
          : ev.error === 'network' ? 'Speech service unreachable'
          : 'Voice error: ' + ev.error;
        toast(msg);
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') voiceStop(true);
      };

      recog.onend = function () {
        setMicState(false);
        if (!wantListening) { document.body.classList.remove('voice-on'); return; }
        /* Chrome ends the session after silence; keep going until stopped. */
        setTimeout(function () {
          if (!wantListening) return;
          try { recog.start(); } catch (err) { /* restart race */ }
        }, 250);
      };
    }
    wantListening = true;
    try { recog.start(); } catch (err) { /* already started */ }
  }

  voiceEl.addEventListener('pointerdown', function (ev) {
    var btn = ev.target.closest('button');
    if (!btn) return;
    ev.preventDefault();
    handleButton(btn);
  });
  voiceRunEl.setAttribute('aria-pressed', autoRun ? 'true' : 'false');
  var voiceSymEl = document.getElementById('voice-sym');
  if (voiceSymEl) voiceSymEl.setAttribute('aria-pressed', symbolsOn ? 'true' : 'false');

  /* ---------- boot ---------- */
  var showKeys = qs.has('keys') ? qs.get('keys') !== '0' : coarsePointer;
  document.body.classList.toggle('show-keys', showKeys);

  window.addEventListener('resize', function () { scheduleFit(); });
  /* Desktop users have a real keyboard, so the bar is hidden by default:
   * Ctrl+Shift+K toggles it (and ⌨ in the bar hides it again). */
  window.addEventListener('keydown', function (ev) {
    if (!ev.ctrlKey || !ev.shiftKey || ev.key.toLowerCase() !== 'k') return;
    ev.preventDefault();
    ev.stopPropagation();
    document.body.classList.toggle('show-keys');
    scheduleFit(30);
    toast(document.body.classList.contains('show-keys') ? 'Key bar shown' : 'Key bar hidden');
  }, true);
  window.addEventListener('orientationchange', function () { scheduleFit(320); });
  window.addEventListener('focus', function () { scheduleFit(); });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { scheduleFit(60); });
    window.visualViewport.addEventListener('scroll', function () { scheduleFit(60); });
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (wantListening) voiceStop(true); /* never record in the background */
      return;
    }
    scheduleFit(60);
    if (!wsOpen()) { attempt = 0; connect(); }
  });

  applyViewportHeight();
  try { fitAddon.fit(); } catch (err) { /* layout not final yet */ }
  scheduleFit(80);

  fetchToken().then(connect);
  term.focus();

  /* Exposed for debugging and automated UI checks. */
  window.term = term;
  window.webterm = {
    fontSize: function () { return fontSize; },
    setFont: setFont,
    connect: connect,
    socketState: function () { return ws ? ws.readyState : -1; },
    showKeys: function (on) {
      document.body.classList.toggle('show-keys', on);
      scheduleFit(30);
    }
  };
})();
