#!/usr/bin/env node
/* Assembles the single-file app exactly as build_exe.ps1 does, for the UI tests on machines without PowerShell.
   Usage:
     node tools/assemble_page.js OUT.html              write the page
     node tools/assemble_page.js --check BUILT.html    exit 1 unless BUILT.html is byte-for-byte what this script makes
   The Windows CI job runs --check against build_exe.ps1's output, so the two cannot drift apart. */
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function part(rel) {
  let s = read(rel).replace(/\r\n/g, '\n');
  if (s.endsWith('\n')) s = s.slice(0, -1);
  if (rel.endsWith('.js') && s.includes('</script')) throw new Error(rel + ' must not contain </script.');
  return s;
}

function buildDate() {
  try {
    const d = cp.execFileSync('git', ['-C', root, 'log', '-1', '--format=%cs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  } catch (e) { /* no git: fall through */ }
  return new Date().toISOString().slice(0, 10);
}

function assemble() {
  const version = read('VERSION').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('VERSION must look like 1.2.3');
  let page = part('app/page.html') + '\n';
  for (const k of ['{{VERSION}}', '{{BUILD_DATE}}']) if (!page.includes(k)) throw new Error('app/page.html is missing ' + k);
  page = page.split('{{VERSION}}').join(version).split('{{BUILD_DATE}}').join(buildDate());
  const json = read('library/markers.json').trim().replace(/\r?\n */g, '').split('</').join('<\\/');
  const engine = read('engine/engine.js').replace(/\r\n/g, '\n').trim();
  if (engine.includes('</script')) throw new Error('engine/engine.js must not contain </script.');
  const parts = [['{{STYLES}}', part('app/styles.css')], ['{{ZIP}}', part('app/zip.js')], ['{{APP}}', part('app/app.js')],
    ['{{ENGINE}}', engine], ['{{LIBRARY}}', json]];
  for (const [k, v] of parts) {
    if (!page.includes(k)) throw new Error('app/page.html is missing the ' + k + ' placeholder.');
    page = page.split(k).join(v);
  }
  return page;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--check') {
    const built = fs.readFileSync(args[1], 'utf8'), mine = assemble();
    if (built !== mine) { console.error('ERROR: ' + args[1] + ' differs from tools/assemble_page.js output. Keep the two build steps in step.'); process.exit(1); }
    console.log('build_exe.ps1 and tools/assemble_page.js produce the same page.');
  } else {
    if (!args[0]) { console.error('Usage: node tools/assemble_page.js OUT.html'); process.exit(2); }
    fs.writeFileSync(args[0], assemble());
    console.log('Wrote ' + args[0]);
  }
}
module.exports = { assemble };
