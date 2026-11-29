#!/usr/bin/env node
// Clone materials inside a Rise .mdf2.23 (Monster Hunter Rise): duplicate a source
// material, give it a new name, repoint its texture slots and set its float
// parameters. This is the operation `MHRS/tools/mdf2.mjs patch` cannot do: that
// tool only patches slots of materials that already exist, while the m19d port
// needs one new material per GU material class.
//
// Layout facts come from MHRS/tools/mdf2.mjs (re-used by import, the shared tool
// is not modified): 16 B header, 80 B material records, 32 B texture entries,
// 24 B param entries, a UTF-16LE string pool and per-material value blocks.
// A material name hash is murmur3_32(UTF-16LE name, seed 0xFFFFFFFF) and a slot
// hash is murmur3_32(ASCII, seed 0xFFFFFFFF) << 32 | murmur3_32(UTF-16LE name);
// both are recomputed here, so renaming and adding slots is deterministic.
//
//   node mdf2-clone.mjs <in.mdf2.23> <out.mdf2.23> --from <mat> --name <new>
//        [--set <slot>=<path>]... [--param <name>=<value>]... [--keep-src]
//   node mdf2-clone.mjs <in.mdf2.23> <out.mdf2.23> --plan <plan.json> [--keep-src]
//
// plan.json: { "clones": [ { "from": "<mat>", "name": "<new>",
//                            "set": { "<slot>": "<path>", ... },
//                            "params": { "<param>": <number>, ... } } ] }
// Without --keep-src the output contains exactly the clones (a clean stage mdf2);
// with it the source materials stay and the clones are appended.
//
// Every clone is verified by re-parsing the written file: name, name hash, every
// texture path, every parameter value, and (when materials are kept) that the
// untouched materials re-parse byte-identical.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseMdf2, writeMdf2, nameHash, slotHash } from 'file:///G:/omp%20works/MHRS/tools/mdf2.mjs';

const cloneMaterial = (m) => ({
  name: m.name, nameHash: m.nameHash, valueSize: m.valueSize, flags: m.flags, mmtr: m.mmtr,
  reserved: Buffer.from(m.reserved), values: Buffer.from(m.values),
  textures: m.textures.map((t) => ({ ...t })),
  params: m.params.map((p) => ({ ...p })),
});

// Sets a numeric parameter of a cloned material inside its value block.
function setParam(m, name, value) {
  const p = m.params.find((x) => x.name === name);
  if (!p) throw new Error(`${m.name}: no parameter ${name} (have ${m.params.map((x) => x.name).join(', ')})`);
  const bytes = 4 * p.components;
  if (p.offset + bytes > m.values.length) throw new Error(`${m.name}: parameter ${name} at ${p.offset} exceeds the ${m.values.length} B value block`);
  for (let c = 0; c < p.components; c++) m.values.writeFloatLE(value, p.offset + 4 * c);
}

function setTexture(m, slot, path) {
  const t = m.textures.find((x) => x.slot === slot);
  if (t) { t.path = path; return 'repointed'; }
  m.textures.push({ slot, hash: slotHash(slot), path, tail: 0n });
  return 'added';
}

export function applyPlan(doc, plan, keepSrc) {
  const out = keepSrc ? doc.materials.map(cloneMaterial) : [];
  const log = [];
  for (const c of plan.clones) {
    const src = doc.materials.find((m) => m.name === c.from);
    if (!src) throw new Error(`no source material ${c.from} (have ${doc.materials.map((m) => m.name).join(', ')})`);
    const m = cloneMaterial(src);
    m.name = c.name;
    m.nameHash = nameHash(c.name);
    for (const [slot, path] of Object.entries(c.set || {})) log.push({ name: c.name, slot, action: setTexture(m, slot, path), path });
    for (const [p, v] of Object.entries(c.params || {})) { setParam(m, p, v); log.push({ name: c.name, param: p, value: v }); }
    out.push(m);
  }
  return { materials: out, log };
}

function verify(origDoc, plan, written, keepSrc) {
  const problems = [];
  const back = parseMdf2(written);
  const expected = plan.clones.length + (keepSrc ? origDoc.materials.length : 0);
  if (back.materials.length !== expected) problems.push(`material count ${back.materials.length} != ${expected}`);
  // untouched source materials must round-trip exactly when they are kept
  if (keepSrc) {
    for (let i = 0; i < origDoc.materials.length; i++) {
      const a = origDoc.materials[i], b = back.materials[i];
      if (!b || a.name !== b.name) { problems.push(`kept material ${i} lost (${a.name})`); continue; }
      if (Buffer.compare(a.values, b.values) !== 0) problems.push(`kept material ${a.name}: value block changed`);
      const at = a.textures.map((t) => `${t.slot}=${t.path}`).join('|'), bt = b.textures.map((t) => `${t.slot}=${t.path}`).join('|');
      if (at !== bt) problems.push(`kept material ${a.name}: textures changed`);
    }
  }
  const base = keepSrc ? origDoc.materials.length : 0;
  plan.clones.forEach((c, idx) => {
    const m = back.materials[base + idx];
    if (!m) { problems.push(`clone ${c.name} missing`); return; }
    if (m.name !== c.name) problems.push(`clone ${idx}: name ${m.name} != ${c.name}`);
    if (m.nameHash !== nameHash(c.name)) problems.push(`clone ${c.name}: name hash ${m.nameHash.toString(16)} != ${nameHash(c.name).toString(16)}`);
    if (m.mmtr !== (origDoc.materials.find((x) => x.name === c.from)?.mmtr)) problems.push(`clone ${c.name}: mmtr changed`);
    for (const [slot, path] of Object.entries(c.set || {})) {
      const t = m.textures.find((x) => x.slot === slot);
      if (!t) problems.push(`clone ${c.name}: slot ${slot} missing`);
      else {
        if (t.path !== path) problems.push(`clone ${c.name}: slot ${slot} path ${t.path} != ${path}`);
        if (t.hash !== slotHash(slot)) problems.push(`clone ${c.name}: slot ${slot} hash mismatch`);
      }
    }
    for (const [p, v] of Object.entries(c.params || {})) {
      const pp = m.params.find((x) => x.name === p);
      if (!pp) { problems.push(`clone ${c.name}: param ${p} missing`); continue; }
      const got = m.values.readFloatLE(pp.offset);
      if (Math.abs(got - v) > 1e-6) problems.push(`clone ${c.name}: param ${p} ${got} != ${v}`);
    }
  });
  return { problems, materials: back.materials.map((m) => `${m.name} [${m.mmtr.split('/').pop()}] ${m.textures.map((t) => `${t.slot}=${t.path}`).join(', ')}`) };
}

export function cloneMdf2(origBuf, plan, { keepSrc = false } = {}) {
  const doc = parseMdf2(origBuf);
  const applied = applyPlan(doc, plan, keepSrc);
  const out = writeMdf2({ ...doc, materials: applied.materials });
  const v = verify(doc, plan, out, keepSrc);
  return { buf: out, problems: v.problems, materials: v.materials, log: applied.log };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const take = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const keepSrc = argv.includes('--keep-src');
  const all = (name) => { const out = []; for (let i = 0; i < argv.length; i++) if (argv[i] === name) out.push(argv[i + 1]); return out; };
  const planFile = take('--plan');
  const pos = argv.filter((a, i) => !a.startsWith('--') && !['--plan', '--from', '--name', '--set', '--param'].includes(argv[i - 1] ?? ''));
  if (pos.length !== 2) {
    console.error('usage: node mdf2-clone.mjs <in.mdf2.23> <out.mdf2.23> --from <mat> --name <new> [--set slot=path]... [--param name=value]... [--keep-src]');
    console.error('       node mdf2-clone.mjs <in.mdf2.23> <out.mdf2.23> --plan <plan.json> [--keep-src]');
    process.exit(2);
  }
  let plan;
  if (planFile) plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  else {
    const from = take('--from'), name = take('--name');
    if (!from || !name) { console.error('--from and --name are required (or --plan)'); process.exit(2); }
    const set = {}, params = {};
    for (const kv of all('--set')) { const i = kv.indexOf('='); set[kv.slice(0, i)] = kv.slice(i + 1); }
    for (const kv of all('--param')) { const i = kv.indexOf('='); params[kv.slice(0, i)] = Number(kv.slice(i + 1)); }
    plan = { clones: [{ from, name, set, params }] };
  }
  try {
    const orig = fs.readFileSync(pos[0]);
    const r = cloneMdf2(orig, plan, { keepSrc });
    fs.writeFileSync(pos[1], r.buf);
    for (const l of r.log) console.log(`  ${l.name}: ${l.slot ? l.slot + ' ' + l.action + ' -> ' + l.path : l.param + ' = ' + l.value}`);
    console.log(r.problems.length ? `FAIL ${pos[1]} ${r.problems.join('; ')}` : `PASS mdf2-clone ${pos[1]} ${r.buf.length}B ${r.materials.length} material(s)`);
    for (const m of r.materials) console.log('  ' + m);
    if (r.problems.length) process.exitCode = 1;
  } catch (e) { console.error(e.message); process.exit(1); }
}
