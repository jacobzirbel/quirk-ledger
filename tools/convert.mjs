#!/usr/bin/env node
// One-time converter: legacy plaintext quirk ledgers -> ledger.json
//
//   node tools/convert.mjs <in.txt...> --out ledger.json --run "legacy" [--found-by agent|human] [--dry]
//
// Reuses prototype.html's parser rather than reimplementing it, so there is exactly one
// definition of the text format. Runs in MIGRATE semantics: `Resolved:` becomes verdict and
// `USER NOTES:` becomes notes, because in the legacy files those are JZ's own writing.
// A hunt import must never do this.
//
// The whole point of this script is the accounting at the end. With thousands of lines the
// danger is not failure, it is silent partial success — so every input header is counted
// independently of the parser and any shortfall is reported per file and exits non-zero.

import {readFileSync, writeFileSync} from 'node:fs';
import {basename} from 'node:path';

const VERDICTS = ['BUG', 'QUIRK', 'DEAD', 'UNKNOWN'];

/* ---------- args ---------- */
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i < 0 ? fallback : argv[i + 1];
};
const has = name => argv.includes('--' + name);

const inputs  = argv.filter((a, i) => !a.startsWith('--') && !String(argv[i - 1] || '').startsWith('--'));
const outPath = flag('out', 'ledger.json');
const runFlag = flag('run', null);
const foundBy = flag('found-by', 'agent');
const dry     = has('dry');
const html    = flag('parser', 'prototype.html');

if (!inputs.length){
  console.error('usage: node tools/convert.mjs <in.txt...> --out ledger.json [--run NAME] [--found-by agent|human] [--dry]');
  process.exit(2);
}
if (!['agent', 'human'].includes(foundBy)){
  console.error(`--found-by must be agent or human, got ${foundBy}`);
  process.exit(2);
}

/* ---------- borrow the app's parser ---------- */
function loadParser(file){
  const src = readFileSync(file, 'utf8');
  const slice = (a, b) => {
    const i = src.indexOf(a), j = src.indexOf(b, i);
    if (i < 0 || j < 0) throw new Error(`could not locate "${a}" in ${file} — parser markers moved`);
    return src.slice(i, j);
  };
  return new Function(
    slice('const VERDICTS =', 'document.addEventListener') + '\n' +
    slice('function hydrate(o){', 'const SAMPLE =') +
    '\nreturn {parseFindings, hydrate, strip};'
  )();
}
const P = loadParser(html);

/* ---------- convert ---------- */
const byId    = new Map();   // id -> finding
const origin  = new Map();   // id -> input file it first came from
const clashes = [];
const perFile = [];
let dropped   = 0;

for (const path of inputs){
  const text = readFileSync(path, 'utf8');

  // Counted from the raw text, NOT from the parser. This is the check, so it must not
  // share code with the thing it is checking.
  const headers = new Set(
    text.split(/\r?\n/)
        .map(l => l.match(/^\s*(Q-\d+)\s+(?!USER\s+NOTES:)\S/))
        .filter(Boolean).map(m => m[1])
  );

  const parsed = P.parseFindings(text);
  const run = runFlag || `legacy ${basename(path).replace(/\.[^.]+$/, '')}`;
  let added = 0;

  for (const p of parsed){
    if (byId.has(p.id)){
      clashes.push({id: p.id, first: origin.get(p.id), again: path});
      continue;                                    // never destroy: first sighting wins
    }
    const verdict = VERDICTS.includes(p._verdict) ? p._verdict : null;
    if (p._verdict && !verdict) dropped++;         // e.g. Resolved: MAYBE

    byId.set(p.id, P.strip(P.hydrate({
      id: p.id, file: p.file, symbol: p.symbol,
      expected: p.expected, found: p.found, guess: p.guess,
      reason: p.reason, extra: p.extra,
      verdict,                                     // migrate: trusted from the file
      notes: p._notes || '',                       // migrate: trusted from the file
      tags: [], run, foundBy,
    })));
    origin.set(p.id, path);
    added++;
  }

  const missing = [...headers].filter(id => !byId.has(id));
  perFile.push({path, headers: headers.size, parsed: parsed.length, added, missing});
}

const findings = [...byId.values()];

/* ---------- accounting ---------- */
const say = (...a) => console.log(...a);
say('');
for (const f of perFile){
  const ok = f.missing.length === 0;
  say(`${ok ? '  ok ' : ' MISS'} ${f.path}`);
  say(`       ${f.headers} Q- headers in source · ${f.parsed} parsed · ${f.added} new`);
  if (f.missing.length) say(`       NOT CONVERTED: ${f.missing.join(', ')}`);
}

const dist = {};
for (const f of findings) dist[f.verdict || 'untriaged'] = (dist[f.verdict || 'untriaged'] || 0) + 1;
const files = new Set(findings.map(f => f.file));
const noted = findings.filter(f => f.notes).length;
const extras = [...new Set(findings.flatMap(f => Object.keys(f.extra)))];

say('');
say(`${findings.length} findings · ${files.size} files · ${noted} with notes`);
say(`verdicts: ${Object.entries(dist).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
if (extras.length) say(`unrecognised labels kept in extra: ${extras.join(', ')}`);
if (dropped)       say(`WARN  ${dropped} entries had a Resolved: value outside the four verdicts — set to untriaged`);
for (const c of clashes) say(`WARN  duplicate ${c.id}: kept from ${c.first}, skipped in ${c.again}`);

const shortfall = perFile.reduce((n, f) => n + f.missing.length, 0);

if (dry){
  say(`\n--dry: nothing written`);
} else {
  writeFileSync(outPath, JSON.stringify({version: 1, findings}, null, 2) + '\n');
  say(`\nwrote ${outPath}`);
}

if (shortfall){
  say(`\nFAILED: ${shortfall} finding(s) present in the source were not converted. Do not delete the originals.`);
  process.exit(1);
}
say('every Q- header in every input is accounted for.');
