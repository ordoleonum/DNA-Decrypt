// Headless checks of the assembled app in a real Chrome. No DNA files: it uses a made-up sample file.
// Run:  npm install --no-save playwright-core@1   (once; uses the installed Google Chrome, nothing is downloaded)
//       node app/tests/ui_test.js
// Set CHROME_PATH to use a specific Chrome or Edge executable.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), cp = require('child_process');
const { chromium } = require('playwright-core');
const { assemble } = require('../../tools/assemble_page.js');

const root = path.join(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dna-ui-'));
const pageFile = path.join(tmp, 'DNA-Health-Report.html');
fs.writeFileSync(pageFile, assemble());
const lib = JSON.parse(fs.readFileSync(path.join(root, 'library', 'markers.json'), 'utf8'));

// Sample file from the existing generator (made-up genotypes covering every marker).
const sample = path.join(tmp, 'sample.txt');
const py = process.platform === 'win32' ? 'python' : 'python3';
cp.execFileSync(py, ['-I', path.join(root, 'tools', 'make_sample_file.py'), sample], { stdio: 'ignore' });
const sampleText = fs.readFileSync(sample);

// Small ZIP writer for the tests: [name, Buffer, deflate?] entries, in order.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, data, deflate] of files) {
    const body = deflate ? zlib.deflateRawSync(data) : data, nm = Buffer.from(name), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, body); centrals.push(ch, nm); off += 30 + nm.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

let passed = 0; const failed = [];
async function t(name, fn) { try { await fn(); passed++; } catch (e) { failed.push(name + ' -> ' + (e && e.message)); } }
function ok(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  const opts = { headless: true };
  if (process.env.CHROME_PATH) opts.executablePath = process.env.CHROME_PATH; else opts.channel = 'chrome';
  const browser = await chromium.launch(opts);
  const url = 'file://' + pageFile.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:');

  async function open(ctxOpts) {
    const ctx = await browser.newContext(Object.assign({ viewport: { width: 1100, height: 800 } }, ctxOpts || {}));
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('request', r => { if (!r.url().startsWith('file:') && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) errors.push('network request: ' + r.url()); });
    await page.goto(url);
    return { ctx, page, errors };
  }
  async function toFile(page, name, buffer, mime) {
    await page.click('#agree'); await page.click('#accept');
    await page.setInputFiles('#fileInput', { name, mimeType: mime || 'text/plain', buffer });
    await page.click('#confirm');
    await page.waitForFunction(() => !document.getElementById('s3').hidden || !document.getElementById('s4').hidden || !document.getElementById('fileError').hidden);
  }

  await t('step 1 gate, version and footer', async () => {
    const { ctx, page, errors } = await open();
    ok(await page.isDisabled('#accept'), 'accept enabled before agreeing');
    const ver = await page.textContent('[data-version]');
    ok(ver === 'v' + fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), 'version shown is ' + ver);
    ok((await page.textContent('#updLine')).includes('Check for newer versions'), 'update line missing');
    await page.click('#decline');
    ok(await page.isVisible('#declined'), 'decline message not shown');
    ok(!errors.length, errors.join('; '));
    await ctx.close();
  });

  await t('rejects a file that is not raw data', async () => {
    const { ctx, page } = await open();
    await toFile(page, 'notes.txt', Buffer.from('hello\nworld\n'));
    ok(await page.isVisible('#fileError'), 'no error shown');
    ok(/does not look like/.test(await page.textContent('#fileError')), 'wrong error text');
    await ctx.close();
  });

  await t('full flow: choices, report, filter, print, restart', async () => {
    const { ctx, page, errors } = await open();
    await toFile(page, 'sample.txt', sampleText);
    ok(await page.isVisible('#s3'), 'step 3 not shown');
    // Every sensitive category in the library has its own description on the opt-in screen.
    const sens = lib.categories.filter(c => c.sensitive).map(c => c.id);
    const shown = await page.$$eval('#choices .choice', els => els.map(e => [e.querySelector('input').value, e.querySelector('span').textContent]));
    ok(shown.length > 0, 'no sensitive choices');
    for (const [id, text] of shown) {
      ok(sens.includes(id), 'unexpected choice ' + id);
      ok(!text.startsWith('Results in this group can be hard to hear'), 'no description in app.js SENS_TEXT for sensitive category "' + id + '"');
    }
    await page.click('#selectAll');
    ok((await page.textContent('#selectAll')) === 'Clear all', 'select all did not toggle');
    await page.click('#showReport');
    ok(await page.isVisible('#s4'), 'report not shown');
    ok(await page.$('.doctor'), 'doctor box missing');
    ok((await page.$$('.mk')).length > 50, 'too few marker lines');
    ok(!(await page.$('.hiddenline')), 'a section stayed hidden after select all');
    // The dagger is announced to screen readers, not only shown on hover.
    const daggers = await page.$$eval('sup[aria-hidden="true"]', els => els.map(e => e.nextElementSibling && e.nextElementSibling.className));
    ok(daggers.length > 0 && daggers.every(c => c === 'sr'), 'dagger without screen-reader text');

    // Filter change keeps the filter buttons in place and keeps focus on them.
    await page.evaluate(() => { const tb = document.querySelector('#report .toolbar'); window.scrollTo(0, tb.getBoundingClientRect().top + window.scrollY - 200); });
    const before = await page.evaluate(() => document.querySelector('#report .toolbar').getBoundingClientRect().top);
    await page.click('input[name="flt"][value="flag"]', { force: true });
    const after = await page.evaluate(() => document.querySelector('#report .toolbar').getBoundingClientRect().top);
    ok(Math.abs(after - before) < 2, 'toolbar moved from ' + before + ' to ' + after);
    ok(await page.evaluate(() => document.activeElement && document.activeElement.name === 'flt' && document.activeElement.value === 'flag'), 'focus lost after filter change');
    const flagged = await page.$$eval('.mk', els => els.filter(e => !e.closest('.trait')).every(e => /st-(notable|common_variant)/.test(e.className)));
    ok(flagged, 'filter shows typical results');
    await page.click('input[name="flt"][value="all"]', { force: true });

    // Name survives a re-render; print layout hides the screen-only parts.
    await page.fill('#prepName', 'Test Person');
    await page.click('input[name="flt"][value="flag"]', { force: true });
    ok((await page.inputValue('#prepName')) === 'Test Person', 'name lost on re-render');
    await page.emulateMedia({ media: 'print' });
    ok(!(await page.isVisible('.toolbar')) && !(await page.isVisible('.topbar')) && await page.isVisible('.printfoot'), 'print layout wrong');
    const pdf = await page.pdf({ format: 'Letter' });
    ok(pdf.length > 20000, 'PDF too small');
    await page.emulateMedia({ media: 'screen' });

    await Promise.all([page.waitForEvent('load'), page.click('[data-act="restart"]')]);
    ok(await page.isVisible('#s1') && !(await page.$('.mk')), 'restart did not clear the report');
    ok(!errors.length, errors.join('; '));
    await ctx.close();
  });

  await t('sensitive results stay hidden until chosen', async () => {
    const { ctx, page, errors } = await open();
    await toFile(page, 'sample.txt', sampleText);
    await page.click('#showReport');
    ok(await page.$('.hiddenline'), 'hidden placeholder missing');
    await page.click('[data-act="choose"]');
    ok(await page.isVisible('#s3'), '"Show it" did not open the choices');
    await page.check('#choices input[value="carrier"]');
    await page.click('#showReport');
    ok(await page.$('#sec-high-carrier, #sec-medium-carrier, #sec-low-carrier'), 'chosen section not shown');
    ok(!errors.length, errors.join('; '));
    await ctx.close();
  });

  await t('zip: picks the raw data file, not a readme, stored or deflated', async () => {
    for (const deflate of [false, true]) {
      const { ctx, page } = await open();
      const zip = makeZip([['README.txt', Buffer.from('Your raw DNA data. Keep it safe.\n'), deflate], ['__MACOSX/._AncestryDNA.txt', Buffer.alloc(9000), false],
        ['AncestryDNA.txt', sampleText, deflate]]);
      await toFile(page, 'dna-data.zip', zip, 'application/zip');
      ok(await page.isVisible('#s3'), 'zip (deflate=' + deflate + ') not read: ' + await page.textContent('#fileError'));
      await ctx.close();
    }
  });

  await t('zip without a text file says so', async () => {
    const { ctx, page } = await open();
    await toFile(page, 'x.zip', makeZip([['photo.jpg', Buffer.alloc(100), false]]), 'application/zip');
    ok(/No \.txt or \.csv/.test(await page.textContent('#fileError')), 'wrong error');
    await ctx.close();
  });

  await t('dark mode on screen, light when printed', async () => {
    const { ctx, page } = await open({ colorScheme: 'dark' });
    const bg = await page.evaluate(() => getComputedStyle(document.querySelector('.sheet')).backgroundColor);
    ok(bg !== 'rgb(255, 255, 255)', 'sheet still white in dark mode');
    await page.emulateMedia({ media: 'print', colorScheme: 'dark' });
    const pbg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const ink = await page.evaluate(() => getComputedStyle(document.body).color);
    ok(pbg === 'rgb(255, 255, 255)' && ink !== 'rgb(227, 235, 239)', 'print is not light in dark mode: ' + pbg + ' / ' + ink);
    await ctx.close();
  });

  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(passed + ' passed, ' + failed.length + ' failed');
  failed.forEach(f => console.log('FAIL ' + f));
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
