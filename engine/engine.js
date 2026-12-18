/* DNA Health Marker engine. Pure JavaScript, no dependencies, no network access.
   Works in a browser (window.DnaEngine) and in Node (require). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DnaEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var COMP = { A: 'T', T: 'A', C: 'G', G: 'C', D: 'D', I: 'I' };
  var VALID = 'ACGTDI';
  var ORDER = { notable: 0, common_variant: 1, lower_risk: 2, normal: 3, info: 4 };
  var TIERS = ['high', 'medium', 'low'];

  function libraryRsids(lib) {
    var s = new Set();
    lib.markers.forEach(function (m) { s.add(m.rsid); });
    lib.composites.forEach(function (c) { c.rsids.forEach(function (r) { s.add(r); }); });
    Object.keys(lib.indel23andMe || {}).forEach(function (r) { lib.indel23andMe[r].ids.forEach(function (id) { s.add(id); }); });
    if (lib.clinvarScan) lib.clinvarScan.variants.forEach(function (v) { s.add(v.rs); });
    return s;
  }

  /* ---------- parsing ---------- */
  function parseGenotype(format, parts) {
    var a;
    if (format === 'ancestry') {
      a = [String(parts[3] || '').toUpperCase(), String(parts[4] || '').toUpperCase()];
    } else {
      var g = String(parts[3] || '').toUpperCase().replace(/\s/g, '');
      a = g.split('');
    }
    if (!a.length || a.length > 2) return { noCall: true };
    for (var i = 0; i < a.length; i++) if (a[i].length !== 1 || VALID.indexOf(a[i]) < 0) return { noCall: true };
    if (a.length === 1) return { alleles: [a[0], a[0]], hemizygous: true };
    return { alleles: a };
  }

  /* Reads the whole file text but KEEPS only the rsids in `wanted` (privacy and memory). */
  /* Positions of single-letter markers, keyed "chr:pos" (GRCh37). Used only for 23andMe files, which list some markers
     under internal "i" IDs instead of rsIDs. Insertion/deletion markers are never matched this way. */
  function positionIndex(lib) {
    var idx = Object.create(null), P = lib.positions || {};
    function add(rs, letters) {
      var p = P[rs];
      if (!p || letters.indexOf('D') >= 0 || letters.indexOf('I') >= 0) return;
      var k = p[0] + ':' + p[1];
      if (!idx[k]) idx[k] = { rsid: rs, letters: letters };
    }
    lib.markers.forEach(function (m) { add(m.rsid, [m.alleles.normal, m.alleles.variant]); });
    lib.composites.forEach(function (c) { c.rsids.forEach(function (r) { add(r, c.alleleSets[r]); }); });
    return idx;
  }

  function parse(text, wanted, posIndex) {
    var genotypes = Object.create(null), header = [], format = null, delim = null, rows = 0, cands = Object.create(null);
    var alleleCols = false;
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); /* a UTF-8 byte-order mark would hide the first header line */
    var pos = 0, n = text.length;
    while (pos < n) {
      var end = text.indexOf('\n', pos); if (end === -1) end = n;
      var line = text.slice(pos, end); pos = end + 1;
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      if (!line) continue;
      if (line.charCodeAt(0) === 35) { if (header.length < 80) header.push(line); continue; }
      if (delim === null) {
        delim = line.indexOf('\t') >= 0 ? '\t' : (line.indexOf(',') >= 0 ? ',' : null);
        if (delim === null) continue;
      }
      var parts = line.split(delim);
      if (delim === ',') for (var k = 0; k < parts.length; k++) parts[k] = parts[k].replace(/^"|"$/g, '');
      /* Empty trailing columns (a stray tab or comma at the end of a line) must not change how the file is read. */
      while (parts.length > 4 && !parts[parts.length - 1].trim()) parts.pop();
      if (parts[0].toLowerCase() === 'rsid') {
        if (parts.length >= 5 && String(parts[3]).toLowerCase() === 'allele1') alleleCols = true;
        if (!format) format = parts.length >= 5 ? 'ancestry' : (parts.length === 4 ? 'four_column' : null);
        continue;
      }
      if (!format) format = parts.length >= 5 ? 'ancestry' : (parts.length === 4 ? 'four_column' : null);
      if (!format) continue;
      rows++;
      var rs = parts[0];
      if (wanted && !wanted.has(rs)) {
        if (posIndex && parts.length >= 4) {
          var hit = posIndex[normChr(parts[1]) + ':' + parts[2]];
          if (hit) { var c = parseGenotype(format, parts); c.sourceId = rs; (cands[hit.rsid] = cands[hit.rsid] || []).push({ g: c, letters: hit.letters }); }
        }
        continue;
      }
      var gt = parseGenotype(format, parts);
      gt.chr = parts[1]; gt.pos = parts[2]; /* kept so the ClinVar scan can require an exact position match */
      /* The same ID listed more than once: matching calls are fine and a call beats a no-call, but two different
         calls mean the file cannot be trusted at this marker, so it is not read at all. */
      var prev = genotypes[rs];
      if (prev && !prev.conflict && !prev.noCall && !gt.noCall && sortedKey(prev.alleles) !== sortedKey(gt.alleles))
        genotypes[rs] = { conflict: true, chr: gt.chr, pos: gt.pos };
      else if (!prev || (prev.noCall && !gt.noCall)) genotypes[rs] = gt;
    }
    var head = header.join('\n').toLowerCase();
    /* A 5-column file counts as AncestryDNA only if it says so (header text or Ancestry's allele1/allele2 columns),
       because AncestryDNA's insertion/deletion letters are trusted and other tools may use other letters. */
    var vendor = format === 'ancestry' ? (head.indexOf('ancestry') >= 0 || alleleCols ? 'AncestryDNA' : 'Compatible 5-column file')
      : (head.indexOf('23andme') >= 0 ? '23andMe' : (format === 'four_column' ? 'Compatible 4-column file' : 'Unknown'));
    /* 23andMe only: a marker missing by rsID is taken from a row at the exact same position, but only if every letter
       is one of the marker's two expected letters (no strand flipping) and all such rows agree. */
    /* Older 23andMe files (2008-2011) use genome build 36 positions. Position matching and the ClinVar scan need
       build 37 (GRCh37) positions, so both are skipped for those files. Markers read by rsID or exact ID are unaffected. */
    var build36 = /build 36(?!\d)/.test(head);
    /* Files on the newer GRCh38 map are handled the same way: positions would not match the library's GRCh37 ones. */
    var build38 = /build 38(?!\d)|grch38|hg38/.test(head);
    if (vendor === '23andMe' && !build36 && !build38) Object.keys(cands).forEach(function (rsid) {
      if (genotypes[rsid]) return;
      var list = cands[rsid], byKey = Object.create(null);
      list.forEach(function (x) {
        if (!x.g.noCall && x.g.alleles.every(function (a) { return x.letters.indexOf(a) >= 0; })) byKey[sortedKey(x.g.alleles)] = x.g;
      });
      var ks = Object.keys(byKey);
      if (ks.length === 1) { byKey[ks[0]].byPosition = true; genotypes[rsid] = byKey[ks[0]]; }
      else if (!ks.length && list.every(function (x) { return x.g.noCall; })) genotypes[rsid] = { noCall: true };
    });
    return { format: format, vendor: vendor, rowsRead: rows, genotypes: genotypes, header: header.slice(0, 12), build36: build36, build38: build38 };
  }

  /* ---------- scoring ---------- */
  function sortedKey(a) { return a.slice().sort().join(''); }
  function resolve(alleles, allowed, palindromic) {
    var set = new Set(alleles), ok = alleles.every(function (x) { return allowed.indexOf(x) >= 0; });
    if (ok) return { key: sortedKey(alleles), flipped: false };
    if (!palindromic) {
      var f = alleles.map(function (x) { return COMP[x]; });
      if (f.every(function (x) { return x && allowed.indexOf(x) >= 0; })) return { key: sortedKey(f), flipped: true };
    }
    return null;
  }
  function isPal(allowed) { var s = allowed.slice().sort().join(''); return s === 'AT' || s === 'CG'; }

  /* Insertion/deletion (D/I) letters. The library uses AncestryDNA's letters. 23andMe files are read only through the
     exact probe IDs in lib.indel23andMe (never by position, since other 23andMe probes at the same positions use
     opposite letters), with D and I swapped where 23andMe's letters are the reverse. Every listed probe present in the
     file must agree. On any other file, or for a probe not listed, these positions are not read. */
  function isIndel(letters) { return letters.indexOf('D') >= 0 || letters.indexOf('I') >= 0; }
  var SWAP = { D: 'I', I: 'D' };
  /* Returns { g } (a genotype in library letters), { none: true } (not in the file) or { skip: true } (not read). */
  function indelCall(parsed, rsid) {
    if (parsed.vendor === 'AncestryDNA') return parsed.genotypes[rsid] ? { g: parsed.genotypes[rsid] } : { none: true };
    var map = parsed.vendor === '23andMe' && parsed.indel23 ? parsed.indel23[rsid] : null;
    if (!map) return parsed.genotypes[rsid] ? { skip: true } : { none: true };
    var rows = map.ids.filter(function (id) { return parsed.genotypes[id]; });
    if (!rows.length) return parsed.genotypes[rsid] ? { skip: true } : { none: true };
    if (rows.some(function (id) { return parsed.genotypes[id].conflict; })) return { g: { conflict: true } };
    var calls = rows.filter(function (id) { return !parsed.genotypes[id].noCall; });
    if (!calls.length) return { g: { noCall: true } };
    var keys = {}, first = null;
    calls.forEach(function (id) {
      var a = parsed.genotypes[id].alleles.map(function (x) { return map.swap ? SWAP[x] || x : x; });
      if (a.some(function (x) { return x !== 'D' && x !== 'I'; })) { keys['bad'] = 1; return; }
      keys[sortedKey(a)] = 1;
      if (!first) first = { alleles: a, sourceId: id };
    });
    if (keys.bad || Object.keys(keys).length !== 1) return { skip: true };
    return { g: first, rareTwoCopy: !!map.rareTwoCopy };
  }
  function join(a, b) { return a ? (b ? a + ' ' + b : a) : (b || ''); }
  var WITHHELD = 'Two copies of a rare variant were reported here, which is far more likely to be a chip error than a real result, so it is not shown. A clinical test can check this marker.';
  function scoreMarker(m, parsed) {
    var base = { id: m.id, kind: 'marker', category: m.category, name: m.name, gene: m.gene, rsid: m.rsid,
      caveat: m.caveat, about: m.about, verifyLevel: m.verify.level, tier: m.tier };
    var g = parsed.genotypes[m.rsid], indel = isIndel([m.alleles.normal, m.alleles.variant]), x = null;
    if (indel) {
      x = indelCall(parsed, m.rsid);
      if (x.none) return Object.assign(base, { coverage: 'not_on_file' });
      if (x.skip) return Object.assign(base, { coverage: 'not_read' });
      g = x.g;
    }
    if (!g) return Object.assign(base, { coverage: 'not_on_file' });
    if (g.conflict) return Object.assign(base, { coverage: 'conflicting' });
    if (g.noCall) return Object.assign(base, { coverage: 'no_call' });
    var r = resolve(g.alleles, [m.alleles.normal, m.alleles.variant], m.palindromic);
    if (!r) return Object.assign(base, { coverage: 'unrecognized', genotype: g.alleles.join('') });
    var e = m.genotypes[r.key];
    if (x && x.rareTwoCopy && r.key === m.alleles.variant + m.alleles.variant)
      return Object.assign(base, { coverage: 'withheld', genotype: g.alleles.join(''), caveat: WITHHELD });
    if (g.sourceId && !g.byPosition) base.caveat = join(base.caveat, 'Read from 23andMe marker ' + g.sourceId + '.');
    if (g.byPosition) base.caveat = join(base.caveat, 'Read from 23andMe marker ' + g.sourceId + ' at the same DNA position.');
    return Object.assign(base, { coverage: 'ok', genotype: g.alleles.join(''), flipped: r.flipped, byPosition: !!g.byPosition,
      hemizygous: !!g.hemizygous, status: e.status, text: e.text });
  }

  function scoreComposite(c, parsed) {
    var base = { id: c.id, kind: 'composite', category: c.category, name: c.name, gene: c.gene,
      rsid: c.rsids.join('+'), caveat: c.caveat, about: c.about, verifyLevel: c.verify.level, tier: c.tier };
    var keys = [], any = false, noCall = false, bad = false, skipped = false, conflict = false;
    c.rsids.forEach(function (rs) {
      var g = parsed.genotypes[rs], al = c.alleleSets[rs];
      if (isIndel(al)) {
        var x = indelCall(parsed, rs);
        if (x.none) { keys.push(null); return; }
        if (x.skip) { skipped = true; keys.push(null); return; }
        g = x.g;
        /* a rare two-copy call is treated as missing, as for single markers */
        if (x.rareTwoCopy && !g.noCall && g.alleles[0] === g.alleles[1] && g.alleles[0] === al[1]) { skipped = true; keys.push(null); return; }
      }
      if (!g) { keys.push(null); return; }
      if (g.conflict) { keys.push(null); conflict = true; return; }
      if (g.noCall) { keys.push(null); noCall = true; return; }
      var r = resolve(g.alleles, al, isPal(al));
      if (!r) { bad = true; keys.push(null); return; }
      keys.push(r.key); any = true;
    });
    /* a combined reading is never given from part of the data when one of its positions has conflicting calls */
    if (conflict) return Object.assign(base, { coverage: 'conflicting' });
    if (bad) return Object.assign(base, { coverage: 'unrecognized' });
    if (!any) return Object.assign(base, { coverage: skipped ? 'not_read' : (noCall ? 'no_call' : 'not_on_file') });
    /* Rules are keyed by every position's sorted genotype joined with "|" (2 or more positions).
       "<first>|*" matches whatever the other positions are; `partial` covers files that only have the first position. */
    /* Combined readings may also list rules with "?" for a position that is missing from the file,
       and may store a rule as a number pointing into `texts` (to keep the library small). */
    function val(v) { return typeof v === 'number' ? (c.texts || [])[v] || null : v || null; }
    var full = keys.every(Boolean), e = null;
    if (full) e = val(c.rules[keys.join('|')]) || val(c.rules[keys[0] + '|*']);
    if (!e && !full) e = val(c.rules[keys.map(function (k) { return k || '?'; }).join('|')]);
    if (!e && keys[0] && c.partial && c.partial[c.rsids[0]]) e = c.partial[c.rsids[0]][keys[0]] || null;
    if (!e && keys[0] && !full && c.rules[keys[0] + '|*'] !== undefined) e = val(c.rules[keys[0] + '|*']);
    if (!e) return Object.assign(base, { coverage: skipped ? 'not_read' : 'partial_unresolved' });
    return Object.assign(base, { coverage: 'ok', genotype: keys.map(function (k) { return k || '?'; }).join(' / '), status: e[0], text: e[1],
      partial: !full && c.rules[(keys[0] || '') + '|*'] === undefined });
  }

  /* ---------- Wider ClinVar scan (strict) ----------
     A variant counts only on an EXACT match: same rsID, same chromosome and GRCh37 position, and every letter in the
     file is exactly ClinVar's reference or variant letter (no strand flipping). Two copies of a variant rarer than the
     cutoff are withheld as a likely chip error. Variants not in the file are not listed at all. */
  function normChr(c) { c = String(c || '').toUpperCase().replace(/^CHR/, ''); return { '23': 'X', '24': 'Y', '25': 'XY', '26': 'MT', 'M': 'MT' }[c] || c; }
  function carriers(af) { var n = 1 / (2 * af); n = n >= 100 ? Math.round(n / 10) * 10 : Math.round(n); return 'About 1 in ' + n.toLocaleString('en-US') + ' people carry one copy (lowest estimate across population databases).'; }
  var SCAN_ONE = 'One copy of a variant that ClinVar lists as pathogenic. Many such conditions are recessive, so one copy often means you are a carrier, but some cause disease with one copy. A genetic counselor can explain what it means for you.';
  var SCAN_TWO = 'Two copies of a variant that ClinVar lists as pathogenic. Confirm with a clinical test and see a genetic counselor.';
  function scanClinvar(lib, parsed) {
    var sc = lib.clinvarScan, out = [];
    if (!sc || parsed.build36 || parsed.build38) return out;
    sc.variants.forEach(function (v) {
      var g = parsed.genotypes[v.rs];
      if (!g) return;
      var base = { id: 'CV_' + v.rs, kind: 'scan', category: 'clinvar_scan', name: v.name, gene: v.gene, rsid: v.rs, about: v.about, verifyLevel: 'clinvar', tier: 'high',
        caveat: 'ClinVar: Pathogenic, ' + v.stars + ' stars, snapshot ' + sc.meta.snapshot + '. Listed for: ' + (v.conditions.join('; ') || 'see ClinVar') + '. ' + carriers(v.af) +
          ' A finding should be confirmed with a clinical test before you act on it.' };
      if (g.conflict) { out.push(Object.assign(base, { coverage: 'conflicting' })); return; }
      if (g.noCall) { out.push(Object.assign(base, { coverage: 'no_call' })); return; }
      var al = g.alleles, exact = normChr(g.chr) === v.chr && Number(g.pos) === v.pos &&
        al.every(function (a) { return a === v.ref || a === v.alt; });
      if (!exact) { out.push(Object.assign(base, { coverage: 'unrecognized', genotype: al.join('') })); return; }
      var n = al.filter(function (a) { return a === v.alt; }).length;
      if (n === 2 && v.af < sc.meta.homozygousRareCutoff) { out.push(Object.assign(base, { coverage: 'unreliable', genotype: al.join('') })); return; }
      out.push(Object.assign(base, { coverage: 'ok', genotype: al.join(''), status: n ? 'notable' : 'normal',
        text: n === 0 ? 'Not found: you do not carry this variant.' : (n === 1 ? (v.note || SCAN_ONE) : SCAN_TWO) }));
    });
    return out;
  }

  function score(lib, parsed) {
    parsed.indel23 = lib.indel23andMe || null;
    var out = lib.markers.map(function (m) { return scoreMarker(m, parsed); });
    lib.composites.forEach(function (c) { out.push(scoreComposite(c, parsed)); });
    /* A marker missing from the file is expected when the library says this vendor's chip does not carry it
       (`notOn`, e.g. "AncestryDNA" or "23andMe v5"). Older libraries without `notOn` are handled as before. */
    var notOn = {};
    lib.markers.concat(lib.composites).forEach(function (x) { (x.notOn || []).forEach(function (chip) {
      if (parsed.vendor && parsed.vendor !== 'Unknown' && chip.indexOf(parsed.vendor) === 0) notOn[x.id] = chip; }); });
    out.forEach(function (r) { if (r.coverage === 'not_on_file' && notOn[r.id]) r.notOnChip = notOn[r.id]; });
    return out.concat(scanClinvar(lib, parsed));
  }

  /* ---------- report ---------- */
  function buildReport(lib, scored, opts) {
    opts = opts || {};
    var reveal = new Set(opts.revealCategories || []);
    var cats = lib.categories, byCat = {};
    cats.forEach(function (c) { byCat[c.id] = []; });
    scored.forEach(function (r) { byCat[r.category].push(r); });
    /* Categories with group "traits" (looks, food, ancestry clues, fun facts) are reported separately:
       they never count toward the health summary or the doctor list. */
    var summary = { checked: 0, notable: 0, common_variant: 0, lower_risk: 0, normal: 0, info: 0, traits: 0 };
    var sections = [], brief = [];
    cats.forEach(function (c) {
      var items = byCat[c.id], analyzed = items.filter(function (r) { return r.coverage === 'ok'; });
      var group = c.group || 'health';
      if (!items.length) return;
      if (c.sensitive && !reveal.has(c.id)) {
        var tc = {}; analyzed.forEach(function (r) { tc[r.tier] = (tc[r.tier] || 0) + 1; });
        sections.push({ categoryId: c.id, name: c.name, group: group, sensitive: true, hidden: true, analyzedCount: analyzed.length, tierCounts: tc, items: [] });
        return;
      }
      var shown = analyzed.map(function (r) {
        if (group === 'traits') summary.traits++;
        else { summary.checked++; summary[r.status]++; }
        var it = { id: r.id, name: r.name, gene: r.gene, rsid: r.rsid, genotype: r.genotype, status: r.status, text: r.text, caveat: r.caveat, about: r.about, combined: r.kind === 'composite', tier: r.tier };
        if (opts.includeDevInfo) { it.verifyLevel = r.verifyLevel; it.flipped = r.flipped; }
        if (r.status === 'notable' && group !== 'traits') brief.push({ id: r.id, category: c.name, name: r.name, text: r.text, verifyLevel: r.verifyLevel, tier: r.tier });
        return it;
      });
      if (group !== 'traits') shown.sort(function (a, b) { return ORDER[a.status] - ORDER[b.status]; });
      sections.push({ categoryId: c.id, name: c.name, group: group, sensitive: c.sensitive, hidden: false, items: shown });
    });
    /* Health results grouped by meaningfulness tier first (high, medium, low), then by category inside each tier.
       A hidden sensitive category shows a placeholder in every tier where it has results. */
    var tiers = TIERS.map(function (t) {
      var secs = [];
      sections.forEach(function (s) {
        if (s.group === 'traits') return;
        if (s.hidden) { if (s.tierCounts[t]) secs.push(Object.assign({}, s, { analyzedCount: s.tierCounts[t] })); return; }
        var its = s.items.filter(function (it) { return it.tier === t; });
        if (its.length) secs.push(Object.assign({}, s, { items: its }));
      });
      return { tier: t, sections: secs };
    });
    brief.sort(function (a, b) { return TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier); });
    function ids(cov, chipOnly) { return scored.filter(function (r) { return r.coverage === cov && (!chipOnly || r.notOnChip) && (!lib.categories.find(function (c) { return c.id === r.category; }).sensitive || reveal.has(r.category)); }).map(function (r) { return r.name; }); }
    return { libraryVersion: lib.meta.libraryVersion, summary: summary, sections: sections, tiers: tiers, doctorBrief: brief,
      coverage: { notOnFile: ids('not_on_file'), notOnChip: ids('not_on_file', true), noCall: ids('no_call'), unrecognized: ids('unrecognized'), unreliable: ids('unreliable'), notRead: ids('not_read'), withheld: ids('withheld') },
      notCovered: lib.notCovered, scan: lib.clinvarScan ? { snapshot: lib.clinvarScan.meta.snapshot, variants: lib.clinvarScan.variants.length } : null };
  }

  /* Adds report.coverage.conflicting: results not given because the file lists the same marker twice with
     different calls. Hidden sensitive categories stay hidden, as for the other coverage lists. */
  function reportWithChecks(lib, scored, opts) {
    var report = buildReport(lib, scored, opts), reveal = new Set((opts || {}).revealCategories || []);
    var sensitive = new Set(lib.categories.filter(function (c) { return c.sensitive; }).map(function (c) { return c.id; }));
    report.coverage.conflicting = scored.filter(function (r) { return r.coverage === 'conflicting' && (!sensitive.has(r.category) || reveal.has(r.category)); })
      .map(function (r) { return r.name; });
    return report;
  }

  function analyze(lib, text, opts) {
    var parsed = parse(text, libraryRsids(lib), positionIndex(lib));
    var scored = score(lib, parsed);
    var report = reportWithChecks(lib, scored, opts);
    report.file = { vendor: parsed.vendor, format: parsed.format, rowsRead: parsed.rowsRead, build36: !!parsed.build36, build38: !!parsed.build38 };
    return { parsed: parsed, scored: scored, report: report };
  }

  return { parse: parse, positionIndex: positionIndex, score: score, buildReport: reportWithChecks, analyze: analyze, libraryRsids: libraryRsids };
});
