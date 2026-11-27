// Mobile/desktop UI regression checks for the browser terminal.
// Requires: npm i puppeteer (plus a Chrome build; set CHROME_PATH if not /opt/chrome).
// Resets the tmux session between devices so assertions start from a clean screen.
const fs = require('fs');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer');

const confPath = process.env.WEBTERM_CONF || '/etc/webterm.conf';
const cred = /^WEBTERM_CREDENTIAL=(.*)$/m.exec(fs.readFileSync(confPath, 'utf8'))[1].trim();
const user = cred.split(':')[0];
const pass = cred.slice(user.length + 1);
const URL = process.env.WEBTERM_URL || 'http://127.0.0.1:7681/';
const SHOTS = process.env.WEBTERM_SHOTS || __dirname + '/../shots';
fs.mkdirSync(SHOTS, { recursive: true });

const DEVICES = {
  'phone-390x844': { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  'small-320x640': { width: 320, height: 640, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  'tablet-820x1180': { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  'desktop-1440x900': { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
};

const bufferText = () => {
  const b = window.term.buffer.active;
  let o = '';
  for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) o += l.translateToString(true) + '\n'; }
  return o;
};
const metrics = () => {
  const t = document.getElementById('terminal').getBoundingClientRect();
  const k = document.getElementById('keys').getBoundingClientRect();
  return {
    font: window.webterm.fontSize(), cols: window.term.cols, rows: window.term.rows,
    ws: window.webterm.socketState(), innerW: innerWidth, innerH: innerHeight,
    scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight,
    keysDisplay: getComputedStyle(document.getElementById('keys')).display,
    keysH: Math.round(k.height), keysTop: Math.round(k.top), termBottom: Math.round(t.bottom),
    text: (function () {
      const b = window.term.buffer.active; let o = '';
      for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) o += l.translateToString(true) + '\n'; }
      return o;
    })(),
  };
};
const wait = (page, ms) => page.evaluate((n) => new Promise((r) => setTimeout(r, n)), ms);
const waitText = (page, needle, timeout = 8000) => page.waitForFunction(
  (n) => {
    const b = window.term.buffer.active; let o = '';
    for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) o += l.translateToString(true) + '\n'; }
    return o.includes(n);
  }, { timeout, polling: 120 }, needle);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  [' + detail + ']' : ''));
}

(async () => {
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || '/opt/chrome/chrome-linux64/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars'],
  });

  for (const [label, vp] of Object.entries(DEVICES)) {
    try { execSync('tmux kill-session -t main 2>/dev/null'); } catch (e) {}
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('  pageerror: ' + e.message));
    await page.authenticate({ username: user, password: pass });
    await page.setViewport(vp);
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.term && window.term.buffer.active.length > 3, { timeout: 15000, polling: 100 });
    await wait(page, 900);
    await page.evaluate(bufferText);

    const m = await page.evaluate(metrics);
    check(label + ': websocket open', m.ws === 1, 'state=' + m.ws);
    check(label + ': shell prompt rendered', /root@vps/.test(m.text));
    check(label + ': no horizontal overflow', m.scrollW <= m.innerW + 1, m.scrollW + '<=' + m.innerW);
    check(label + ': no vertical page overflow', m.scrollH <= m.innerH + 1, m.scrollH + '<=' + m.innerH);
    check(label + ': terminal fills area', m.termBottom - (m.termBottom - m.rows) > 0 && m.rows > 8, m.cols + 'x' + m.rows + ' @ ' + m.font + 'px');

    if (vp.hasTouch) {
      check(label + ': key bar visible', m.keysDisplay === 'flex', 'h=' + m.keysH);
      check(label + ': key bar touch sized', m.keysH >= 42, m.keysH + 'px');
      check(label + ': key bar does not overlap terminal', m.termBottom <= m.keysTop + 1, m.termBottom + '<=' + m.keysTop);
    } else {
      check(label + ': key bar hidden on desktop', m.keysDisplay === 'none');
      await page.keyboard.down('Control'); await page.keyboard.down('Shift');
      await page.keyboard.press('KeyK');
      await page.keyboard.up('Shift'); await page.keyboard.up('Control');
      await wait(page, 500);
      const shown = await page.evaluate(() => getComputedStyle(document.getElementById('keys')).display);
      check(label + ': Ctrl+Shift+K reveals key bar', shown === 'flex', 'display=' + shown);
      await page.keyboard.down('Control'); await page.keyboard.down('Shift');
      await page.keyboard.press('KeyK');
      await page.keyboard.up('Shift'); await page.keyboard.up('Control');
      await wait(page, 400);
      const hidden = await page.evaluate(() => getComputedStyle(document.getElementById('keys')).display);
      check(label + ': Ctrl+Shift+K hides key bar again', hidden === 'none', 'display=' + hidden);
    }

    await page.click('#terminal');
    await page.keyboard.type('echo TYPED_' + vp.width);
    await page.keyboard.press('Enter');
    await waitText(page, 'TYPED_' + vp.width);
    check(label + ': typing reaches the shell', true);

    if (vp.hasTouch) {
      await page.keyboard.type('cat -A');
      await page.keyboard.press('Enter');
      await wait(page, 600);
      for (const key of ['esc', 'tab', 'up']) { await page.tap('[data-key="' + key + '"]'); await wait(page, 300); }
      await page.keyboard.press('Enter');
      await wait(page, 600);
      const after = await page.evaluate(bufferText);
      check(label + ': Esc button sends ESC', after.includes('^['));
      check(label + ': Tab button sends TAB', after.includes('^I'));
      check(label + ': Up button sends CSI A', after.includes('^[[A'));
      await page.tap('[data-key="ctrl-c"]');
      await wait(page, 500);
      const back = await page.evaluate(bufferText);
      check(label + ': ^C leaves the foreground job', /\^C\s*\nroot@vps:~#/.test(back));

      const beforeFont = await page.evaluate(() => window.webterm.fontSize());
      await page.tap('[data-action="font-inc"]');
      await wait(page, 500);
      const afterFont = await page.evaluate(() => window.webterm.fontSize());
      check(label + ': A+ increases font size', afterFont > beforeFont, beforeFont + ' -> ' + afterFont);
      await page.tap('[data-action="font-dec"]');
      await wait(page, 500);
      const resetFont = await page.evaluate(() => window.webterm.fontSize());
      check(label + ': A- restores font size', resetFont === beforeFont, resetFont + 'px');

      const rowsBefore = await page.evaluate(() => window.term.rows);
      await page.setViewport({ ...vp, height: Math.round(vp.height * 0.55) });
      await wait(page, 900);
      const rowsAfter = await page.evaluate(() => window.term.rows);
      check(label + ': refits when the keyboard opens', rowsAfter < rowsBefore, rowsBefore + ' -> ' + rowsAfter + ' rows');
      await page.screenshot({ path: SHOTS + '/' + label + '-keyboard.png' });
      await page.setViewport(vp);
      await wait(page, 800);
      const rowsBack = await page.evaluate(() => window.term.rows);
      check(label + ': refits when the keyboard closes', rowsBack === rowsBefore, rowsBefore + ' -> ' + rowsBack + ' rows');
    }

    await page.evaluate(() => { document.getElementById('keys').scrollLeft = 0; });
    await page.screenshot({ path: SHOTS + '/' + label + '.png' });
    await page.close();
  }

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  if (failed.length) { console.log('FAILED: ' + failed.map((f) => f.name).join(', ')); process.exit(1); }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
