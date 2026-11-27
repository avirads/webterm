// Voice-input regression checks. Stubs SpeechRecognition so transcripts are
// deterministic; also asserts the page is a real secure context over HTTPS.
// Requires: npm i puppeteer and a Chrome build (CHROME_PATH).
const fs = require('fs');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer');

const cred = /^WEBTERM_CREDENTIAL=(.*)$/m.exec(fs.readFileSync(process.env.WEBTERM_CONF || '/etc/webterm.conf', 'utf8'))[1].trim();
const user = cred.split(':')[0], pass = cred.slice(user.length + 1);
const URL = process.env.WEBTERM_URL || 'https://103-154-233-230.sslip.io/';
const SHOTS = process.env.WEBTERM_SHOTS || __dirname + '/../shots';

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  [' + detail + ']' : '')); };
const wait = (page, ms) => page.evaluate((n) => new Promise((r) => setTimeout(r, n)), ms);
const text = () => { const b = window.term.buffer.active; let o = ''; for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) o += l.translateToString(true) + '\n'; } return o; };

(async () => {
  try { execSync('tmux kill-session -t main 2>/dev/null'); } catch (e) {}
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/opt/chrome/chrome-linux64/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  // ---- real browser feature detection (no stub) ----
  const probe = await browser.newPage();
  await probe.authenticate({ username: user, password: pass });
  await probe.goto(URL, { waitUntil: 'domcontentloaded' });
  const caps = await probe.evaluate(() => ({
    secure: window.isSecureContext,
    sr: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
    clipboard: !!(navigator.clipboard && navigator.clipboard.readText),
    proto: location.protocol,
  }));
  check('https page is a secure context', caps.secure === true, JSON.stringify(caps));
  check('Web Speech API exposed over HTTPS', caps.sr === true);
  check('clipboard readText available over HTTPS', caps.clipboard === true);
  await probe.close();

  // ---- stubbed recognition to drive the flow deterministically ----
  const page = await browser.newPage();
  await page.authenticate({ username: user, password: pass });
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(() => {
    class FakeRecognition {
      constructor() { window.__sr = this; this.started = false; }
      start() { this.started = true; if (this.onstart) this.onstart(); }
      stop() { this.started = false; if (this.onend) this.onend(); }
      emit(transcript, isFinal) {
        const alt = [{ transcript, confidence: 0.9 }];
        const res = Object.assign([alt[0]], { isFinal, length: 1 });
        const results = Object.assign([res], { length: 1 });
        if (this.onresult) this.onresult({ resultIndex: 0, results });
      }
    }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.term && window.term.buffer.active.length > 3, { timeout: 20000 });
  await wait(page, 1200);

  check('mic button present', await page.$('[data-action="voice"]') !== null);

  await page.tap('[data-action="voice"]');
  await wait(page, 300);
  const started = await page.evaluate(() => ({
    on: document.body.classList.contains('voice-on'),
    pill: getComputedStyle(document.getElementById('voice')).display,
    pressed: document.querySelector('[data-action="voice"]').getAttribute('aria-pressed'),
    running: window.__sr && window.__sr.started,
    lang: window.__sr && window.__sr.lang,
    continuous: window.__sr && window.__sr.continuous,
  }));
  check('tapping mic starts recognition', started.running === true && started.on === true, JSON.stringify(started));
  check('transcript pill is visible', started.pill === 'flex');
  check('recognition is continuous with a language', started.continuous === true && !!started.lang, 'lang=' + started.lang);

  await page.evaluate(() => window.__sr.emit('echo voice', false));
  await wait(page, 200);
  check('interim transcript shows in pill', (await page.evaluate(() => document.getElementById('voice-text').textContent)) === 'echo voice');

  await page.evaluate(() => window.__sr.emit('echo voice test', true));
  await wait(page, 500);
  const afterFinal = await page.evaluate(text);
  check('final transcript is inserted into the prompt', /root@vps:~# echo voice test/.test(afterFinal));
  check('dictation does not auto-execute', !/^voice test$/m.test(afterFinal));

  await page.tap('[data-key="enter"]');
  await wait(page, 700);
  const afterEnter = await page.evaluate(text);
  check('Enter button runs the dictated command', /^voice test$/m.test(afterEnter));

  // spoken symbols
  await page.evaluate(() => window.__sr.emit('echo dash n hello pipe wc', true));
  await wait(page, 500);
  const symText = await page.evaluate(text);
  check('spoken symbols map to shell punctuation', /echo -n hello \| wc/.test(symText), (symText.match(/echo -n[^\n]*/) || [''])[0]);
  await page.tap('[data-key="ctrl-c"]');
  await wait(page, 400);

  await page.tap('#voice-sym');
  await wait(page, 300);
  await page.evaluate(() => window.__sr.emit('ls dash la', true));
  await wait(page, 400);
  const plainText = await page.evaluate(text);
  check('sym toggle off gives plain dictation', /ls dash la/.test(plainText));
  await page.tap('[data-key="ctrl-c"]');
  await wait(page, 400);

  // auto-run
  await page.tap('#voice-run');
  await wait(page, 300);
  await page.evaluate(() => window.__sr.emit('echo autorun ok', true));
  await wait(page, 800);
  check('auto-run executes each phrase', /^autorun ok$/m.test(await page.evaluate(text)));
  await page.tap('#voice-run');
  await wait(page, 200);

  await page.screenshot({ path: SHOTS + '/phone-390x844-voice.png' });
  await page.tap('#voice button[data-action="voice-stop"]');
  await wait(page, 400);
  const stopped = await page.evaluate(() => ({ on: document.body.classList.contains('voice-on'), running: window.__sr.started }));
  check('stop ends listening and hides the pill', stopped.on === false && stopped.running === false, JSON.stringify(stopped));

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' voice checks passed');
  if (failed.length) { console.log('FAILED: ' + failed.map((f) => f.name).join(', ')); process.exit(1); }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
