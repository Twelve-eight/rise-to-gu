// slot-verdict.mjs -- one definition of the per-slot gate verdict, shared by every producer and consumer.
//
// retarget-x.mjs computes the gates of one retargeted slot; the `motions` stage of port-monster.mjs turns them into
// `slotGates` (G:/tmp/Port/<gu>/motions/stage.json), newstate.mjs records them as `motion.retargetQuality`, and
// helpers/final-status.mjs counts them. A gate that could not be formed is recorded as 'SKIP': headRms without a
// bonemap head row, yawEnd without a yaw bone, footRms without a leg-height series, and footRms+feetFk for a clip
// with no planted-foot span.
//
// Until 2026-11-08 `gateAll` was `every(v => v !== 'FAIL')`, so SKIP read as PASS and the pass count did not depend on
// the feet at all. Gore Magala 100:432 counts as `written, all gates pass` with `metrics.footDeviation` 5.3865 m
// (G:/tmp/Port/em071_00/newstate/_work/retarget-b100/result.json: footRms/feetFk SKIP, plantRuns {L:[],R:[]}), and so
// does Rathian motions 09:72 with 1.0791 m, while a MEASURED 0.0777 m fails `feetFk` (Rathian 00:1, plantRuns 1/1).
// The same hole hides clips whose series were never formed: Rathian motions 00:134 counts 120/120 planted frames but
// has no plant run, so both foot gates are SKIP.
//
// So a slot whose FOOT metrics were not measured gets its own verdict, neither PASS nor FAIL:
//   PASS          the foot gates were measured and passed, and no gate failed (other gates may be SKIP)
//   FAIL          at least one gate failed (a failure stays a failure even when another gate is unmeasured)
//   NOT MEASURED  no gate failed, but footRms/feetFk were not evaluated: the feet of this clip were never scored.
//                 It must not enter a pass count, and must not be reported as a defect either (nothing is known to
//                 be wrong, the clip is unjudged).
// NOT MEASURED stays non-blocking, exactly like the quality gates it comes from: retarget-x's exit code and the
// stages' `ok` do not change, only what the counts mean. Thresholds, the ground reference and the retarget maths are
// untouched by this file.
export const NOT_MEASURED = 'NOT MEASURED';
// The gates that score the feet. footRms = mean-removed RMS of the GU vs host foot-height series; feetFk = FK foot
// deviation from the host foot plane over the clip's planted frames. Both are SKIP only when the measurement could
// not be formed, so either one being unmeasured makes the foot verdict unmeasured.
const FOOT_GATES = ['footRms', 'feetFk'];
// Validate the producer's complete evidence before interpreting it. feetPlaneShiftHard is conditional on a finite
// plane-shift ratio, but all ordinary gates are present even when their measurement is SKIP.
const REQUIRED_GATES = [
  'nan', 'boneLen', 'cogRms', 'headRms', 'footRms', 'yawEnd', 'feetFk', 'ikTargetHeld',
  'ikTargetSlide', 'ikReach', 'ikTargetBelow', 'seam', 'angErr', 'dirErr', 'angleInv', 'feetPlaneShift',
];
export function gateEvidenceErrors(gates) {
  if (!gates || typeof gates !== 'object' || Array.isArray(gates)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(gates))) return ['gates must be a plain object'];
  const errors = [];
  for (const k of REQUIRED_GATES) if (!Object.hasOwn(gates, k)) errors.push(`missing gate ${k}`);
  for (const k of Reflect.ownKeys(gates)) {
    if (!['PASS', 'FAIL', 'SKIP'].includes(gates[k])) errors.push(`invalid gate ${String(k)}: expected PASS, FAIL or SKIP`);
  }
  return errors;
}
// The foot gates that were not measured as PASS. Callers validating a slot must first check the complete gate set.
export const notMeasuredFeet = (gates) => FOOT_GATES.filter((k) => (gates ?? {})[k] !== 'PASS');
export function slotVerdict(gates) {
  const errors = gateEvidenceErrors(gates);
  if (errors.length) throw new Error(`invalid slot gate evidence: ${errors.join('; ')}`);
  if (Reflect.ownKeys(gates).some((k) => gates[k] === 'FAIL')) return 'FAIL';
  if (notMeasuredFeet(gates).length) return NOT_MEASURED;
  return 'PASS';
}
