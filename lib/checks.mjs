// Sorting the checks of a change into buckets, and deciding which of them take part in the commands
// that wait for CI, tell the next step, push, or guard.
import { reasonOf } from './provider.mjs';

/** The five lists a set of checks falls into, by bucket. */
const LIST_OF_BUCKET = { fail: 'failed', cancel: 'cancelled', pending: 'pending', pass: 'passed', skipping: 'skipped' };

/** True for something that can be a check: an object with a name that is text. */
export const isCheck = (value) => value !== null && typeof value === 'object' && typeof value.name === 'string';

const NOT_CHECKS = 'cannot read checks: the provider gave a list that is not made of checks (objects with a name)';

/**
 * What the provider's checks() answered, as {snapshot: {all, required}} when it is a snapshot made of checks (a missing
 * `required` is an empty list), else {message, transient}: the text for the reader, and whether a later look may do
 * better. An answer that says `ok: false` is transient (the host may be busy); no answer, an answer that is not ok, and
 * a list that holds anything but checks are bugs of the provider and stay as they are. classify and selectRelevant skip
 * such entries without a word, so this is the one place that turns them into an error.
 */
export function readSnapshot(answer) {
  if (answer?.ok !== true) {
    return { message: `cannot read checks: ${reasonOf(answer?.error ?? 'the provider gave no answer')}`, transient: answer?.ok === false };
  }
  const required = answer.required ?? [];
  if (!Array.isArray(answer.all) || !Array.isArray(required) || !answer.all.every(isCheck) || !required.every(isCheck)) {
    return { message: NOT_CHECKS, transient: false };
  }
  return { snapshot: { all: answer.all, required } };
}

/** `list` when it is an array, with the entries that are no checks left out; otherwise an empty list. */
const checksIn = (list) => (Array.isArray(list) ? list.filter(isCheck) : []);

/**
 * Sort checks into {failed, cancelled, pending, passed, skipped} by their bucket.
 * A bucket nobody defined counts as pending, never as passed: a provider that gets one wrong makes a wait
 * run into its timeout, where a wrong "passed" would call the change green.
 * What is not a list of checks, or not a check, is skipped: a malformed answer must not throw here.
 */
export function classify(checks) {
  const lists = { failed: [], cancelled: [], pending: [], passed: [], skipped: [] };
  for (const check of checksIn(checks)) {
    const known = Object.hasOwn(LIST_OF_BUCKET, check.bucket);
    lists[known ? LIST_OF_BUCKET[check.bucket] : 'pending'].push(check);
  }
  return lists;
}

/**
 * A check name pattern as a test of whole names. Names are not paths: `*` stands for any text, a slash
 * included ("ci / lint" is one name), case does not matter, and every other character means itself.
 * Anything that is not a non-empty string gives no pattern.
 */
function namePattern(pattern) {
  if (typeof pattern !== 'string' || pattern === '') return null;
  const source = pattern
    .split('*')
    .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 'is');
}

/** The settings' scope value as 'required', 'all' or 'auto'. true and false force required-only and all. */
function scopeMode(value) {
  if (value === true || value === 'required') return 'required';
  if (value === 'auto') return 'auto';
  return 'all'; // false, 'all' and anything unknown
}

/**
 * Choose which checks of one snapshot {all, required} take part.
 * Names that match `checks.ignore` are dropped first. What is left is either every check or only the
 * required ones, depending on the scope: the argument when there is one, else the setting
 * `checks.required_only`. 'required' (or true) takes the required ones, 'all' (or false) takes everything,
 * and 'auto' takes the required ones only when the snapshot has some.
 * Entries of the snapshot that are no checks are skipped.
 * Returns {list, scope, optionalFailed}: the checks that take part, the scope that applied ('required' or
 * 'all'), and, when only required checks were taken, the names of the failed checks that were left out.
 */
export function selectRelevant(cfg, snap, scope) {
  const all = checksIn(snap?.all);
  const required = checksIn(snap?.required);
  const mode = scopeMode(scope ?? cfg?.checks?.required_only);
  const useRequired = mode === 'required' || (mode === 'auto' && required.length > 0);

  const ignored = (Array.isArray(cfg?.checks?.ignore) ? cfg.checks.ignore : []).map(namePattern).filter(Boolean);
  const counts = (check) => !ignored.some((pattern) => pattern.test(String(check.name ?? '')));

  const requiredNames = new Set(required.map((check) => check.name));
  const optionalFailed = useRequired
    ? [...new Set(all.filter((check) => check.bucket === 'fail' && counts(check) && !requiredNames.has(check.name)).map((check) => check.name))]
    : [];
  return { list: (useRequired ? required : all).filter(counts), scope: useRequired ? 'required' : 'all', optionalFailed };
}
