// Wraps the built-in GitHub provider. A check whose link points at https://ci.example.com gets its log from
// there; every other check goes to GitHub. To use it, copy it, point the import at your cikit checkout, and
// set `provider` in .cikitrc.json (or CIKIT_PROVIDER) to its path from the repository root.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import github from '../../lib/providers/github.mjs';

/** The link as a URL when it points at https://ci.example.com and nowhere else, else null. */
function otherCiLink(link) {
  try {
    const url = new URL(link);
    return url.origin === 'https://ci.example.com' ? url : null;
  } catch {
    return null;
  }
}

async function failureFromOtherCi(check, url, { dir, digest }) {
  const signature = createHash('sha1').update(`${check.name}\n${check.description ?? ''}`).digest('hex').slice(0, 10);
  const failure = { name: check.name, link: check.link, kind: 'ci.example.com', signature, logFile: null, failedTasks: [], annotations: [], excerpt: [], notes: [] };
  try {
    // This made-up CI keeps the log of a build at <link>log.
    const response = await fetch(new URL('log', url.href.endsWith('/') ? url.href : `${url.href}/`), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`the log answered ${response.status}`);
    const file = path.join(dir, `ci-example-${check.name.replace(/[^A-Za-z0-9._-]+/g, '_')}.log`);
    fs.writeFileSync(file, await response.text()); // the whole body in memory: fine for a demo, cap it for a real CI
    const digested = digest(file, { name: check.name }); // cikit's own: error lines and a signature
    return { ...failure, signature: digested.signature, logFile: file, failedTasks: digested.failedTasks, excerpt: digested.excerpt };
  } catch (e) {
    return { ...failure, notes: [`could not read the log at ${check.link}: ${e.message}`] };
  }
}

export default {
  ...github,
  id: 'github-with-ci-example',
  async failure(check, context) {
    const url = otherCiLink(check.link);
    return url ? failureFromOtherCi(check, url, context) : github.failure(check, context);
  },
};
