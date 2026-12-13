// Reading a command line the way the guards need it: the simple commands it runs, with quotes taken off.
//
// This is not a shell. It is a lexer that follows the parts of the syntax which change what a word is: quotes, escapes,
// comments, the operators that start a new command, redirections, here-documents, and the commands inside `$( )`, backquotes
// and `sh -c`. What it does not follow (variables, globs, functions, aliases) stays text. It never throws and it reads
// its input once, so a hostile line costs time in proportion to its length.
//
//   const { commands, loop } = parseCommandLine('while true; do sleep 60; done > log');
//   commands[1] is { words: ['do', 'sleep', '60'], writes: [] }; loop is true.
import path from 'node:path';

/** How deep a command line inside another one (`$( )`, `sh -c`) is read; below this it is left as text. */
const MAX_DEPTH = 4;

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const DIGITS = /^\d+$/;

// Words that stand in front of a command and run nothing themselves, and the words that start a loop.
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
const LOOPS = new Set(['while', 'until', 'for', 'select']);
// A line that starts with one of these runs no program: a loop header, the end of a block, a case.
const HEADERS = new Set(['for', 'select', 'case', 'function', 'done', 'fi', 'esac', '}', 'in']);

/**
 * Programs that run another program given after their own options: {name: the options that take a value}. `positional` is
 * how many plain words they take before that program (`timeout 60 cmd`).
 */
const WRAPPERS = {
  env: { values: ['-u', '-C', '-S'] },
  sudo: { values: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '-R'] },
  doas: { values: ['-u', '-C'] },
  command: {},
  builtin: {},
  exec: { values: ['-a'] },
  nohup: {},
  setsid: {},
  time: {},
  stdbuf: {},
  caffeinate: {},
  nice: { values: ['-n', '--adjustment'] },
  ionice: { values: ['-c', '-n', '-p'] },
  timeout: { values: ['-s', '-k', '--signal', '--kill-after'], positional: 1 },
  npx: { values: ['-p', '--package'] },
  pnpx: { values: ['-p', '--package'] },
  bunx: {},
};

const baseName = (program) => program.slice(program.lastIndexOf('/') + 1);

// ===================================================================================== the lexer

/** The index of the `)` that closes a `(` that was opened just before `from`, or the length of `text` when none does. */
function closingParen(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\') i += 1;
    else if (c === '(') depth += 1;
    else if (c === ')' && --depth === 0) return i;
  }
  return text.length;
}

/** The index of the backquote that closes one opened just before `from`, or the length of `text` when none does. */
function closingBackquote(text, from) {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '`') return i;
  }
  return text.length;
}

/**
 * Read the here-documents that were waiting when the line at `at` ended. Each one runs from the next line to the line that
 * holds its delimiter (one that is never closed runs to the end of the text). Returns where reading continues, and for each
 * here-document the command it was given to and where its body lies: {next, bodies: [{words, from, to}]}.
 */
function readHeredocs(text, at, heredocs) {
  let pos = at + 1;
  const bodies = [];
  for (const { delimiter, stripTabs, words } of heredocs) {
    const from = pos;
    let to = text.length;
    while (pos < text.length) {
      const end = text.indexOf('\n', pos);
      const line = text.slice(pos, end < 0 ? text.length : end).replace(/\r$/, '');
      const next = end < 0 ? text.length : end + 1;
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
        to = pos;
        pos = next;
        break;
      }
      pos = next;
    }
    bodies.push({ words, from, to });
  }
  return { next: pos, bodies };
}

const RUNS_TEXT_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/;

/** True when the command is a shell that reads its script from standard input: `bash`, `sh -s`, `sudo zsh`, without -c. */
function readsScript(words) {
  const run = invocation(words);
  return run !== null && SHELLS.has(run.name) && !run.args.some((arg) => RUNS_TEXT_OPTION.test(arg));
}

/** True when the words begin a loop (past assignments and the keywords that stand in front of a command). */
function startsLoop(words) {
  for (const word of words) {
    if (LOOPS.has(word)) return true;
    if (!ASSIGNMENT.test(word) && !KEYWORDS.has(word)) return false;
  }
  return false;
}

/** The text of `sh -c '<text>'` or `eval <text>` in a command, or null. */
function payloadOf(words) {
  const run = invocation(words);
  if (!run) return null;
  if (run.name === 'eval') return run.args.join(' ');
  if (!SHELLS.has(run.name)) return null;
  const at = run.args.findIndex((arg) => RUNS_TEXT_OPTION.test(arg));
  return at >= 0 && typeof run.args[at + 1] === 'string' ? run.args[at + 1] : null;
}

/**
 * The simple commands of a command line, in the order they stand, and whether a loop (while, until, for, select) starts
 * one of them: {commands: [{words, writes, runsText}], loop}. `words` are the words of a command with quotes taken off,
 * `writes` the targets of its output redirections (`> file`, `2>> file`, `&> file`), and `runsText` is true for a
 * command that hands text to a shell (`sh -c`, `eval`): the commands of that text follow it in the list.
 * A command inside `$( )`, a backquote, a parenthesis or such text follows the command that holds it. The body of a
 * here-document is not a command, unless it is given to a shell (`bash <<EOF`), when its commands follow. A comment
 * ends at the line.
 */
export function parseCommandLine(line, depth = 0) {
  const { commands, loop } = scan(typeof line === 'string' ? line : '', 0, depth, null);
  return { commands, loop };
}

/**
 * Read `text` from index `from`. With `stopAt` set (')' or a backquote) it reads the inside of a `$( )` or a backquote and
 * stops at the character that closes it, which the quotes, comments and here-documents inside it cannot fake.
 * Returns {commands, loop, end}, where `end` is the index of that character (the length of the text when there is none).
 */
function scan(text, from, depth, stopAt) {
  const result = { commands: [], loop: false, end: text.length };

  let words = [];
  let writes = [];
  let nested = []; // the commands found inside this one, put after it when it ends
  let word = null; // the word being read; null while none has begun
  let plain = true; // no quote or escape in the word so far
  let pending = null; // what the next word is: 'write' (a redirection target), 'skip' (data we ignore) or 'heredoc' (its delimiter)
  let stripTabs = false;
  let parens = 0; // open parentheses inside a substitution
  const heredocs = [];

  const begin = () => {
    word ??= '';
  };
  const mergeFound = (found, into) => {
    for (const command of found.commands) into.push(command);
    if (found.loop) result.loop = true;
  };
  /** The commands of the text a shell is given (`sh -c '...'`), read as a line of their own. */
  const addText = (inner) => {
    if (depth + 1 <= MAX_DEPTH) mergeFound(parseCommandLine(inner, depth + 1), nested);
  };
  /** The commands inside a `$( )` or a backquote that starts at `start`; returns the index of its closing character. */
  const inline = (start, closer) => {
    if (depth + 1 > MAX_DEPTH) return closer === ')' ? closingParen(text, start) : closingBackquote(text, start);
    const found = scan(text, start, depth + 1, closer);
    mergeFound(found, nested);
    return found.end;
  };
  const endWord = () => {
    if (word === null) return;
    const value = word;
    word = null;
    plain = true;
    if (pending === 'write') writes.push(value);
    else if (pending === 'heredoc') heredocs.push({ delimiter: value, stripTabs, words });
    else if (pending === null) words.push(value);
    pending = null;
  };
  const endCommand = () => {
    endWord();
    pending = null;
    if (words.length > 0 || writes.length > 0) {
      const payload = payloadOf(words);
      result.commands.push({ words, writes, runsText: payload !== null });
      if (startsLoop(words)) result.loop = true;
      if (payload !== null) addText(payload);
    }
    for (const command of nested) result.commands.push(command);
    words = [];
    writes = [];
    nested = [];
  };
  /** A descriptor that touches an operator (`2>`) is not a word. */
  const dropDescriptor = () => {
    if (word !== null && plain && DIGITS.test(word)) word = null;
    else endWord();
  };

  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i += 1;
    } else if (c === '\n') {
      endCommand();
      if (heredocs.length === 0) i += 1;
      else {
        const read = readHeredocs(text, i, heredocs.splice(0));
        for (const { words: owner, from: bodyFrom, to } of read.bodies) {
          if (depth + 1 <= MAX_DEPTH && readsScript(owner)) mergeFound(parseCommandLine(text.slice(bodyFrom, to), depth + 1), result.commands);
        }
        i = read.next;
      }
    } else if (c === '#' && word === null) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
    } else if (c === ')' && stopAt === ')' && parens === 0) {
      endCommand();
      result.end = i;
      return result;
    } else if (c === '`' && stopAt === '`') {
      endCommand();
      result.end = i;
      return result;
    } else if (c === ';' || c === '|' || c === '(' || c === ')') {
      if (c === '(' && stopAt === ')') parens += 1;
      else if (c === ')' && parens > 0) parens -= 1;
      endCommand();
      i += 1;
    } else if (c === '&') {
      if (text[i + 1] === '>') {
        endWord();
        pending = 'write';
        i += text[i + 2] === '>' ? 3 : 2;
      } else {
        endCommand();
        i += 1;
      }
    } else if (c === '>') {
      dropDescriptor();
      i += text[i + 1] === '>' ? 2 : 1;
      if (text[i] === '|') {
        i += 1;
        pending = 'write';
      } else if (text[i] === '&') {
        i += 1;
        pending = 'skip'; // a copy of one descriptor onto another
      } else pending = 'write';
    } else if (c === '<') {
      dropDescriptor();
      if (text.startsWith('<<<', i)) {
        pending = 'skip';
        i += 3;
      } else if (text.startsWith('<<', i)) {
        stripTabs = text[i + 2] === '-';
        pending = 'heredoc';
        i += stripTabs ? 3 : 2;
      } else if (text[i + 1] === '(') {
        i += 1; // process substitution: the parenthesis starts a command
      } else {
        pending = 'skip';
        i += 1;
      }
    } else if (c === '\\') {
      if (text[i + 1] === '\n') i += 2; // a line continuation
      else {
        begin();
        plain = false;
        if (i + 1 < text.length) word += text[i + 1];
        i += 2;
      }
    } else if (c === "'") {
      begin();
      plain = false;
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end + 1;
    } else if (c === '"') {
      begin();
      plain = false;
      i += 1;
      while (i < text.length && text[i] !== '"') {
        const d = text[i];
        if (d === '\\') {
          const next = text[i + 1];
          if (next === '\n') i += 2;
          else if (next === '$' || next === '`' || next === '"' || next === '\\') {
            word += next;
            i += 2;
          } else {
            word += d;
            i += 1;
          }
        } else if (d === '$' && text[i + 1] === '(') {
          i = inline(i + 2, ')') + 1;
        } else if (d === '`') {
          i = inline(i + 1, '`') + 1;
        } else {
          word += d;
          i += 1;
        }
      }
      i += 1;
    } else if (c === '$' && text[i + 1] === '(') {
      i = inline(i + 2, ')') + 1;
    } else if (c === '`') {
      i = inline(i + 1, '`') + 1;
    } else {
      begin();
      word += c;
      i += 1;
    }
  }
  endCommand();
  return result;
}

// ============================================================================ what a command runs

/** The index just past the wrapper at `at` and its options. */
function pastWrapper(words, at) {
  const { values = [], positional = 0 } = WRAPPERS[baseName(words[at])];
  let i = at + 1;
  for (;;) {
    const word = words[i];
    if (word === undefined) return i;
    if (values.includes(word)) i += 2;
    else if (word.startsWith('-') || (baseName(words[at]) === 'env' && ASSIGNMENT.test(word))) i += 1;
    else break;
  }
  return i + positional;
}

/**
 * The program that a command runs, past assignments, `sudo`-like wrappers and loop keywords: {name, args}, where `name` is the
 * program without its folder. Null when the command runs no program (only assignments, a loop header, the end of a block).
 */
export function invocation(words) {
  let i = 0;
  for (;;) {
    const word = words[i];
    if (word === undefined) return null;
    if (ASSIGNMENT.test(word) || KEYWORDS.has(word)) i += 1;
    else if (HEADERS.has(word)) return null;
    else if (Object.hasOwn(WRAPPERS, baseName(word))) i = pastWrapper(words, i);
    else return { name: baseName(word), args: words.slice(i + 1) };
  }
}

/** The git command in a run, past git's own options: {sub, args} (`git -C . push -f` is push, ['-f']); null for any other program. */
export function gitCall(run) {
  if (run?.name !== 'git') return null;
  const valued = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  let i = 0;
  while (i < run.args.length && run.args[i].startsWith('-')) i += valued.has(run.args[i]) ? 2 : 1;
  return i < run.args.length ? { sub: run.args[i], args: run.args.slice(i + 1) } : null;
}

/** The cikit command in a run (`cikit`, a path that ends in it, or `node <path>/cikit`): {sub, args}; null for any other program. */
export function cikitCall(run) {
  if (!run) return null;
  let words = null;
  if (run.name === 'cikit') words = run.args;
  else if (run.name === 'node' && typeof run.args[0] === 'string' && /^cikit(?:\.mjs)?$/.test(baseName(run.args[0]))) words = run.args.slice(1);
  return words ? { sub: words[0], args: words.slice(1) } : null;
}

/**
 * True when `arg` is a cluster of short options (`-am`) that holds `letter`. A letter in `valued` takes the rest of the
 * cluster as its value (`-mfixall`), so what follows it is not read as options.
 */
export function hasShortFlag(arg, letter, valued = '') {
  if (typeof arg !== 'string' || !/^-[A-Za-z]+$/.test(arg)) return false;
  for (const c of arg.slice(1)) {
    if (c === letter) return true;
    if (valued.includes(c)) return false;
  }
  return false;
}
