// A provider module for a test of the command line: the fake provider with members of its own, for calls that never settle.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FAKE_FILE } from './next-world.mjs';

/** The fake provider with members of its own, in a module; `before` is code placed ahead of the export (a top-level await, say). */
export function writeWrapped(w, members, { name = 'wrapped-provider.mjs', before = '' } = {}) {
  const file = path.join(w.repo.dir, name);
  fs.writeFileSync(file, `${before}\nimport fake from ${JSON.stringify(pathToFileURL(FAKE_FILE).href)};\nexport default { ...fake, id: 'probe', ${members} };\n`);
  return file;
}

export const NEVER = 'new Promise(() => {})';
export const TINY = { CIKIT_PROVIDER_TIMEOUT_SECONDS: '0.3' };
/** The time a command may take when its deadline is 0.3 s: far less than the default 300 s, with room for a loaded machine. */
export const WELL_UNDER_DEFAULT = 60000;
