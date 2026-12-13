// Reduce a CI log to the few lines that explain the failure, and to a signature that stays the same when
// the same failure happens again. The log is read once, line by line. Memory depends on the settings, not on
// the log: each line is cut at MAX_LINE_CHARS before it is looked at, and what is kept is a few dozen such
// lines (the failure site being read, the last lines, a window for the failed-task list). A file above
// STREAM_ABOVE_BYTES is also read in chunks of CHUNK_BYTES. A text, or a file below that size, is held
// whole by the caller or by readFileSync, as it must be.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { sha1, stripAnsi, truncate } from './util.mjs';

// ======================================================================= what counts as an error

// A line that matches one of these is an error line, unless it also matches a NOISE entry.
const ERROR_PATTERNS = [
  /##\[error\]/,
  /\berror TS\d+\b/,
  /\bERROR in\b/,
  /\bERROR\b[:\]]/,
  /^\s*(?:✖|✘|×|✗)\s/,
  /\bFAIL(?:ED|URE)?\b[ :]/,
  /^\s*●\s.+›/,
  /\b(?:Assertion|Type|Reference|Syntax|Range|Eval)Error\b/,
  /(?:^|\s)Error: /,
  /\bnpm (?:ERR!|error)\b/,
  /\bERR_PNPM_|\bELIFECYCLE\b/,
  /\bCannot find (?:module|name)\b/,
  /\bNG\d{3,5}:/,
  /^\s*\d+:\d+\s+error\s/,
  /Failed tasks:/,
  /\bNX\b.*\bfailed\b/,
  /Process completed with exit code [1-9]/,
  /\bexit(?:ed)?(?: with)?(?: status| code)? [1-9]\d*\b/i,
  /\bscript returned exit code [1-9]/,
  /\btimed? ?out\b/i,
  /\bFATAL\b|\bfatal: /,
  /Traceback \(most recent call last\)/,
  /\bBUILD FAILED\b|\bBUILD FAILURE\b/,
  /\bExpected\b.+\b(?:to (?:be|equal|have|contain|match)|but (?:got|received|was))\b/i,
  /\bUnhandled(?:PromiseRejection| rejection| exception)\b/i,
  /\bSegmentation fault\b|\bOut of memory\b|\bheap out of memory\b|\bOOMKilled\b/i,
];

// Lines that name an error without being one: a count of zero, a setting, a pipeline step, a shell trace.
const NOISE_PATTERNS = [
  /\b0 errors?\b/i,
  /\bno errors?\b/i,
  /\berrors?: 0\b/i,
  /continue-on-error/,
  /\bon[-_ ]error\b/i,
  /--(?:no-)?error/,
  /\bwithout errors?\b/i,
  /\[Pipeline\] /,
  /^\s*(?:shell|env|with): /,
];

// ============================================================================== limits and shapes

const DEFAULT_MAX_LINES = 14;
const MAX_LINES_CEILING = 1000; // a larger budget would keep too much of a huge log in memory
const TAIL_LINES = 12; // what a log with no error line shows
const SIGNATURE_CAUSES = 5; // error lines a signature is made of
const SIGNATURE_TAIL = 3; // last lines it is made of when there is no error line
const SITE_GAP = 3; // errors at most this many lines apart belong to the same failure site
const SITE_SHARE = 7; // a site that is not the last one gets at most this many lines
const LAST_SITE_RESERVE = 4; // part of the budget no earlier site may touch, so the last site fits
const LAST_SITE_MIN = 3; // the last site gets at least this many lines, even when that is over the budget
const LINES_AFTER = 2; // context after a site; the one line before it is always shown
const LINE_WIDTH = 220; // a line of the excerpt is cut here
const MAX_LINE_CHARS = 64 * 1024; // a line is looked at up to here; the rest of it is dropped as it is read
const TASK_LIST_REACH = 59; // lines after "Failed tasks:" in which its items are looked for

const STREAM_ABOVE_BYTES = 50 * 1024 * 1024; // a bigger file is read in chunks, a smaller one in one go
const CHUNK_BYTES = 4 * 1024 * 1024;

// ======================================================================================= cleaning

const ACTIONS_STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s?/;
const JENKINS_STAMP = /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\]\s?/;
const SECTION_MARK = /^##\[(?:group|endgroup|command|debug|section)\]/;

/** A log line as a person reads it: no colour, line end, byte order mark, timestamp or section mark. */
function tidy(raw) {
  let line = raw.includes('\x1b') ? stripAnsi(raw) : raw;
  if (line.endsWith('\r')) line = line.slice(0, -1);
  if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
  if (line.includes('\t')) {
    // A log saved per job puts "<job><tab><step><tab>" before each timestamped text; only the text matters.
    const columns = line.split('\t');
    if (columns.length >= 3 && ACTIONS_STAMP.test(columns[2])) line = columns.slice(2).join('\t');
  }
  return line.replace(ACTIONS_STAMP, '').replace(JENKINS_STAMP, '').replace(SECTION_MARK, '');
}

const HAS_TEXT = /\S/;

/**
 * Regular expressions from the settings, ready for `test`. A pattern is a string or a RegExp; an empty one
 * (it would match every line), one of another type, and one that does not compile are left out.
 */
function compileExtras(patterns) {
  const compiled = [];
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    const isRegExp = pattern instanceof RegExp;
    const source = isRegExp ? pattern.source : pattern;
    if (typeof source !== 'string' || source === '' || source === '(?:)') continue;
    try {
      // Without g and y a pattern gives the same answer for every line instead of remembering where it stopped.
      compiled.push(isRegExp ? new RegExp(source, pattern.flags.replace(/[gy]/g, '')) : new RegExp(source));
    } catch {
      // A broken pattern in the settings must not stop the digest of a log.
    }
  }
  return compiled;
}

const anyMatch = (patterns, line) => patterns.some((pattern) => pattern.test(line));

function isErrorLine(line, extras) {
  if (!anyMatch(ERROR_PATTERNS, line) && !anyMatch(extras, line)) return false;
  return HAS_TEXT.test(line) && !anyMatch(NOISE_PATTERNS, line);
}

// ==================================================================================== signature

const HEX_ID = /\b[0-9a-f]{7,64}\b/g; // from a short commit id (7) to a sha256 (64)
const DURATION = /\d+(?:\.\d+)?\s*(?:ms|s|sec|m|min)\b/g;
const NUMBER = /\d+/g;
const SPACES = /\s+/g;

/** An error line without what changes between two runs of the same failure: ids, durations and numbers. */
function steady(line) {
  return line.toLowerCase().replace(HEX_ID, 'H').replace(DURATION, 'T').replace(NUMBER, 'N').replace(SPACES, ' ').trim();
}

const signatureOf = (name, material) => sha1(`${name}\n${material.join('\n')}`).slice(0, 10);

// ================================================================================ failed Nx tasks

const CROSSED_TASK = /(?:✖|✘|×)\s+(?:nx run\s+)?([\w@./-]+:[\w:.-]+)/;
const LISTED_TASK = /^\s*[-•*]\s+([\w@./-]+:[\w:.-]+)\s*$/;
const TASK_LIST_TITLE = 'Failed tasks:';

/**
 * Finds the tasks Nx reports as failed: a line with a cross and `project:target`, or an item of the list
 * under "Failed tasks:". A title looks ahead, so a line is looked at only once the lines after it have come;
 * the scanner holds the last TASK_LIST_REACH + 1 lines and nothing else.
 */
class FailedTaskScanner {
  #size = TASK_LIST_REACH + 1;
  #ring = new Array(this.#size);
  #arrived = 0;
  #looked = 0;
  #tasks = new Set();

  add(line) {
    this.#ring[this.#arrived % this.#size] = line;
    this.#arrived++;
    if (this.#arrived - this.#looked > TASK_LIST_REACH) this.#lookAtNext();
  }

  /** The tasks found, in the order of the lines that name them. */
  done() {
    while (this.#looked < this.#arrived) this.#lookAtNext();
    return [...this.#tasks];
  }

  #lookAtNext() {
    const at = this.#looked++;
    const line = this.#ring[at % this.#size];
    const crossed = CROSSED_TASK.exec(line);
    if (crossed) this.#tasks.add(crossed[1]);
    if (!line.includes(TASK_LIST_TITLE)) return;
    let listed = false;
    const end = Math.min(this.#arrived, at + TASK_LIST_REACH + 1);
    for (let next = at + 1; next < end; next++) {
      const text = this.#ring[next % this.#size];
      const item = LISTED_TASK.exec(text);
      if (item) {
        this.#tasks.add(item[1]);
        listed = true;
      } else if (listed && HAS_TEXT.test(text)) {
        break; // the list is over
      }
    }
  }
}

// ======================================================================================= excerpt

/** The last few lines that have text, for a log with no error line and for its signature. */
class RecentLines {
  #capacity;
  #indexes;
  #texts;
  #count = 0;

  constructor(capacity) {
    this.#capacity = capacity;
    this.#indexes = new Array(capacity);
    this.#texts = new Array(capacity);
  }

  add(index, text) {
    const slot = this.#count % this.#capacity;
    this.#indexes[slot] = index;
    this.#texts[slot] = text;
    this.#count++;
  }

  /** The last `wanted` lines, oldest first, as {index, text}. */
  last(wanted) {
    const rows = [];
    for (let k = this.#count - Math.min(wanted, this.#count, this.#capacity); k < this.#count; k++) {
      rows.push({ index: this.#indexes[k % this.#capacity], text: this.#texts[k % this.#capacity] });
    }
    return rows;
  }
}

/**
 * Picks the lines of the excerpt as the log goes by. Errors at most SITE_GAP lines apart make one failure
 * site. Which site is the last cannot be known before the log ends, so a site is settled when the next one
 * begins: it then takes lines only while LAST_SITE_RESERVE of the budget stays free. The site still open at
 * the end is the last and takes what is left, but never fewer than LAST_SITE_MIN lines. Only the open site
 * keeps line text, so memory does not grow with the number of sites.
 */
class ExcerptPicker {
  #budget;
  #reach; // how far into a site its lines are kept: the most any site may be given
  #picked = [];
  #shown = new Set();
  #site = null;
  #previous = null;

  constructor(budget) {
    this.#budget = budget;
    this.#reach = Math.max(SITE_SHARE, budget);
  }

  /** Called for every line, in order. */
  see(index, line, isError) {
    if (isError) {
      if (this.#site && index - this.#site.last <= SITE_GAP) {
        this.#site.last = index;
      } else {
        if (this.#site) this.#settle(this.#site, false);
        this.#site = { first: index, last: index, rows: [this.#previous] }; // rows[k] is line first - 1 + k
      }
    }
    if (this.#site && index <= this.#site.first + this.#reach - 2) this.#site.rows[index - this.#site.first + 1] = line;
    this.#previous = line;
  }

  /** The excerpt, once every line has been seen; `recent` shows the tail when no line was an error. */
  finish(recent) {
    if (this.#site) this.#settle(this.#site, true);
    else for (const { index, text } of recent.last(Math.min(TAIL_LINES, this.#budget))) this.#take(index, text);
    return this.#render();
  }

  #settle(site, isLast) {
    let room;
    if (isLast) {
      room = Math.max(LAST_SITE_MIN, this.#budget - this.#picked.length);
    } else {
      const open = this.#budget - LAST_SITE_RESERVE - this.#picked.length;
      if (open <= 0) return;
      room = Math.min(SITE_SHARE, open);
    }
    const from = site.first - 1;
    const to = Math.min(site.last + LINES_AFTER, from + room - 1);
    const before = this.#picked.length;
    for (let index = from; index <= to && this.#picked.length - before < room; index++) {
      this.#take(index, site.rows[index - from]);
    }
  }

  #take(index, text) {
    const shown = typeof text === 'string' ? text.trim() : '';
    if (!shown || this.#shown.has(shown)) return;
    this.#shown.add(shown);
    this.#picked.push({ index, text: `L${index + 1}: ${truncate(shown, LINE_WIDTH)}` });
  }

  #render() {
    const rows = [];
    let before = null;
    for (const { index, text } of this.#picked.sort((a, b) => a.index - b.index)) {
      if (before !== null && index - before > 1) rows.push('…');
      rows.push(text);
      before = index;
    }
    return rows;
  }
}

// ========================================================================================= digest

/** A budget in lines: a positive number (or text of one), else the default; never more than the ceiling. */
function lineBudget(wanted) {
  const lines = Math.floor(Number(wanted));
  return lines >= 1 ? Math.min(lines, MAX_LINES_CEILING) : DEFAULT_MAX_LINES;
}

/** The digest of the lines of a log; `lines` is any iterable of raw lines, read once. */
function digestLines(lines, opts) {
  opts = opts ?? {};
  const budget = lineBudget(opts.maxLines);
  const extras = compileExtras(opts.extraPatterns);
  const recent = new RecentLines(Math.max(SIGNATURE_TAIL, Math.min(TAIL_LINES, budget)));
  const picker = new ExcerptPicker(budget);
  const tasks = new FailedTaskScanner();
  const causes = [];
  let errorCount = 0;
  let totalLines = 0;

  for (const raw of lines) {
    const line = tidy(raw);
    const isError = isErrorLine(line, extras);
    tasks.add(line);
    if (HAS_TEXT.test(line)) recent.add(totalLines, line);
    if (isError) {
      errorCount++;
      if (causes.length < SIGNATURE_CAUSES) {
        const cause = steady(line);
        if (cause && !causes.includes(cause)) causes.push(cause);
      }
    }
    picker.see(totalLines, line, isError);
    totalLines++;
  }

  const material = causes.length ? causes : ['no-error-lines', ...recent.last(SIGNATURE_TAIL).map((row) => steady(row.text))];
  return {
    signature: signatureOf(opts.name || '', material),
    failedTasks: tasks.done(),
    excerpt: picker.finish(recent),
    errorCount,
    totalLines,
  };
}

// ======================================================================================== sources

/**
 * The lines of a text, split at "\n" (so a final newline gives a last, empty line). A line longer than
 * MAX_LINE_CHARS is cut there.
 */
function* linesOfText(text) {
  let from = 0;
  for (;;) {
    const end = text.indexOf('\n', from);
    if (end < 0) break;
    yield text.slice(from, Math.min(end, from + MAX_LINE_CHARS));
    from = end + 1;
  }
  yield text.slice(from, from + MAX_LINE_CHARS);
}

/**
 * The same lines as linesOfText(readFileSync(file, 'utf8')), read `chunkBytes` at a time. What a line has
 * beyond MAX_LINE_CHARS is dropped as it arrives, so a line of any length costs at most one chunk.
 */
function* linesOfFile(file, chunkBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    const decoder = new StringDecoder('utf8'); // keeps a character that a chunk cuts in two
    let open = ''; // the start of the line that goes on in the next chunk, at most MAX_LINE_CHARS of it
    const room = () => MAX_LINE_CHARS - open.length;
    for (let got = fs.readSync(fd, chunk, 0, chunkBytes, null); got > 0; got = fs.readSync(fd, chunk, 0, chunkBytes, null)) {
      const text = decoder.write(chunk.subarray(0, got));
      let from = 0;
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', from)) {
        yield open + text.slice(from, Math.min(end, from + room()));
        open = '';
        from = end + 1;
      }
      open += text.slice(from, from + room());
    }
    yield (open + decoder.end()).slice(0, MAX_LINE_CHARS);
  } finally {
    fs.closeSync(fd);
  }
}

// ============================================================================================ API

/**
 * Digest a log.
 * @param {string} text
 * @param {{name?: string, maxLines?: number, extraPatterns?: Array<string|RegExp>}} [opts]
 *   name: what the log belongs to (a check's name); part of the signature.
 *   maxLines: lines of excerpt, 14 by default. It is a budget, not a hard cap: the last failure site is
 *     always given at least 3 lines, so `maxLines: 1` can still give 3.
 *   extraPatterns: more lines to count as errors (a string or a RegExp each).
 * A line is looked at only up to its first 64 KiB.
 * @returns {{signature: string, failedTasks: string[], excerpt: string[], errorCount: number, totalLines: number}}
 */
export function digestLog(text, opts = {}) {
  return digestLines(linesOfText(text == null ? '' : String(text)), opts);
}

/**
 * Digest a log file. A file above 50 MB is read in chunks, never as one string; the result is the same
 * either way. A file that cannot be read (an error with a system code, such as ENOENT) gives an excerpt that
 * says so and a signature of its own; any other error is thrown.
 * Besides the options of digestLog: `streamAbove` (bytes; a negative number reads every file in chunks)
 * and `chunkBytes` move those two limits.
 */
export function digestFile(file, opts) {
  opts = opts ?? {};
  try {
    const above = typeof opts.streamAbove === 'number' ? opts.streamAbove : STREAM_ABOVE_BYTES;
    if (fs.statSync(file).size <= above) return digestLog(fs.readFileSync(file, 'utf8'), opts);
    const chunkBytes = Number.isInteger(opts.chunkBytes) && opts.chunkBytes > 0 ? opts.chunkBytes : CHUNK_BYTES;
    return digestLines(linesOfFile(file, chunkBytes), opts);
  } catch (e) {
    if (!e?.code) throw e; // only a failure of the file system is "not readable"; anything else is a bug
    return {
      signature: signatureOf(opts.name || '', ['unreadable']),
      failedTasks: [],
      excerpt: [`(log not readable: ${e.code || e.message})`],
      errorCount: 0,
      totalLines: 0,
    };
  }
}
