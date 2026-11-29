// Pure validation of the retarget result and the newstate stage evidence consumed by hits.
import { gateEvidenceErrors, slotVerdict } from './slot-verdict.mjs';

const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const uint32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

// result.json is { pairs }, with one result for every submitted case pair. A shared row is evidence only when it
// follows a valid written source for the same GU motion; it has no independent gates or measurements of its own.
export function retargetResultErrors(casePairs, res, { allowShared = false } = {}) {
  const errors = [];
  const requested = new Map();
  if (!Array.isArray(casePairs) || casePairs.length === 0) errors.push('case.pairs must be a nonempty array');
  else for (const [i, p] of casePairs.entries()) {
    if (!plainObject(p) || !uint32(p.slotId)) { errors.push(`case.pairs[${i}] has invalid uint32 slotId`); continue; }
    if (requested.has(p.slotId)) errors.push(`duplicate requested slotId ${p.slotId}`);
    else requested.set(p.slotId, p);
  }
  if (!plainObject(res) || !Array.isArray(res.pairs) || res.pairs.length === 0) {
    errors.push('result.pairs must be a nonempty array');
    return errors;
  }
  const seen = new Set(), written = new Map();
  for (const [i, p] of res.pairs.entries()) {
    if (!plainObject(p) || !uint32(p.slotId)) { errors.push(`result.pairs[${i}] has invalid uint32 slotId`); continue; }
    const id = p.slotId;
    const duplicate = seen.has(id);
    if (duplicate) errors.push(`duplicate result slotId ${id}`);
    seen.add(id);
    const request = requested.get(id);
    if (!request) errors.push(`extra result slotId ${id}`);
    if (p.status === 'written') {
      const gateErrors = gateEvidenceErrors(p.gates);
      errors.push(...gateErrors.map((e) => `slot ${id}: ${e}`));
      if (!duplicate && request && gateErrors.length === 0) written.set(id, p);
    } else if (p.status === 'shared') {
      if (!allowShared) errors.push(`slot ${id}: shared is not allowed`);
      const source = requested.get(p.sharedWith);
      const sourceResult = written.get(p.sharedWith);
      if (!uint32(p.sharedWith) || p.sharedWith === id || !written.has(p.sharedWith))
        errors.push(`slot ${id}: sharedWith must name an earlier valid written slot`);
      if (!Number.isSafeInteger(p.sharedPayload) || p.sharedPayload < 0 ||
          !Number.isSafeInteger(sourceResult?.payload) || p.sharedPayload !== sourceResult.payload)
        errors.push(`slot ${id}: sharedPayload must match the earlier written payload`);
      if (typeof p.gu !== 'string' || !p.gu || p.gu !== sourceResult?.gu ||
          !request || !p.gu.endsWith(`/${request.guLmt}/${request.guMotion}`))
        errors.push(`slot ${id}: shared result GU identity does not match its source and request`);
      if (!request || !source || !Object.hasOwn(request, 'guLmt') || !Object.hasOwn(source, 'guLmt')
          || !Object.hasOwn(request, 'guMotion') || !Object.hasOwn(source, 'guMotion')
          || request.guLmt == null || request.guMotion == null
          || request.guLmt !== source.guLmt || request.guMotion !== source.guMotion)
        errors.push(`slot ${id}: shared source GU lmt/motion does not match the request`);
    } else errors.push(`slot ${id}: status must be written${allowShared ? ' or shared' : ''} (got ${typeof p.status === 'string' ? JSON.stringify(p.status) : p.status === undefined ? 'missing' : 'invalid'})`);
  }
  for (const id of requested.keys()) if (!seen.has(id)) errors.push(`missing result slotId ${id}`);
  return errors;
}

// Extra NEW-slot evidence: no shared payload, one unique job per case slot, and no defaulting missing facts to zero.
// Numeric rows/frames failures are input completeness failures; threshold and HARD-gate failures are policy failures.
export function newstateRetargetEvidence(casePairs, res, jobs) {
  const errors = retargetResultErrors(casePairs, res);
  const jobBySlot = new Map();
  if (!Array.isArray(jobs) || jobs.length === 0) errors.push('bankJobs must be a nonempty array');
  else for (const [i, j] of jobs.entries()) {
    if (!plainObject(j) || !uint32(j.slot)) { errors.push(`bankJobs[${i}] has invalid uint32 slot`); continue; }
    if (jobBySlot.has(j.slot)) errors.push(`duplicate job slot ${j.slot}`);
    else jobBySlot.set(j.slot, j);
    if (!Number.isFinite(j.guFrames)) errors.push(`job ${j.slot}: guFrames must be finite`);
  }
  if (Array.isArray(casePairs)) {
    const ids = new Set(casePairs.filter((p) => plainObject(p) && uint32(p.slotId)).map((p) => p.slotId));
    for (const id of ids) if (!jobBySlot.has(id)) errors.push(`missing job slot ${id}`);
    for (const id of jobBySlot.keys()) if (!ids.has(id)) errors.push(`extra job slot ${id}`);
  }
  const pairs = plainObject(res) && Array.isArray(res.pairs) ? res.pairs : [];
  for (const p of pairs) {
    if (!plainObject(p)) continue;
    if (!Array.isArray(p.rowsUnexpected)) errors.push(`slot ${p.slotId}: rowsUnexpected must be an array`);
    if (!Number.isFinite(p.footBelowPlane)) errors.push(`slot ${p.slotId}: footBelowPlane must be finite`);
    if (!Number.isFinite(p.framesBack)) errors.push(`slot ${p.slotId}: framesBack must be finite`);
  }
  if (errors.length) return { errors, pairs: [], checks: [] };
  const checks = pairs.map((p) => {
    const job = jobBySlot.get(p.slotId);
    return { pair: p, job, verdict: slotVerdict(p.gates), framesOk: p.framesBack === job.guFrames - 1 };
  });
  return { errors, pairs, checks };
}

// gate() writes boolean ok and optional boolean soft; stage.ok is every(ok || soft), not every(ok).
export function newstateStageEvidence(ns) {
  const errors = [], hard = [], soft = [];
  if (!plainObject(ns)) return { errors: ['stage must be a plain object'], hard, soft };
  if (typeof ns.ok !== 'boolean') errors.push('stage.ok must be boolean');
  if (!plainObject(ns.gates) || Object.keys(ns.gates).length === 0) {
    errors.push('stage.gates must be a nonempty plain object');
    return { errors, hard, soft };
  }
  for (const [name, g] of Object.entries(ns.gates)) {
    if (!plainObject(g)) { errors.push(`gate ${name} must be a plain object`); continue; }
    if (typeof g.ok !== 'boolean') errors.push(`gate ${name}.ok must be boolean`);
    if (Object.hasOwn(g, 'soft') && typeof g.soft !== 'boolean') errors.push(`gate ${name}.soft must be boolean when present`);
    if (g.ok === false && (g.soft === true || g.soft === false || !Object.hasOwn(g, 'soft'))) {
      (g.soft === true ? soft : hard).push(name);
    }
  }
  if (!errors.length && ns.ok && hard.length) errors.push('stage.ok is true despite hard gate failure');
  if (!errors.length && !ns.ok && hard.length === 0 && soft.length === 0)
    errors.push('stage.ok is false but no failed gate is recorded');
  return { errors, hard, soft };
}
