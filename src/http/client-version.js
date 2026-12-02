// The version of the client the server hands out (stage 9, step 6; R-208 e):
// a tab whose code is older than the server's is asked to reload the page.
//
// The version is a hash of what a browser runs or reads - public/,
// languages/, each extension's ui/ and languages/ - by their paths from the
// project's root and their contents, not the time the web started: nodemon
// restarts the web on every save of src/, and a tab whose code did not change
// must not be told to reload. Two servers with the same files give the same
// version, wherever they are installed.
//
// In production the files do not change: they are hashed once. In
// development a save of public/ restarts nothing, so the hash follows the
// files: their names, sizes and change times are looked at again at most once
// in `everyMs`, and the contents hashed again only when those changed.

import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';

export const VERSION_HEADER = 'X-SBE-Client-Version';
const RECHECK_MS = 2_000;

// The folders of the client: the core's and those of the extensions given
// (their directories).
export function clientDirs(root, extensionDirs = []) {
  return [
    path.join(root, 'public'),
    path.join(root, 'languages'),
    ...extensionDirs.flatMap((dir) => [path.join(dir, 'ui'), path.join(dir, 'languages')]),
  ];
}

function filesOf(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, {withFileTypes: true});
  } catch {
    // An extension without ui/ or languages/.
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) filesOf(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// A function that answers the current version: 16 hex digits.
export function clientVersionKeeper({root, dirs, production = false, everyMs = RECHECK_MS, now = Date.now}) {
  let signature = null;
  let version = null;
  let checkedAt = -Infinity;
  return () => {
    if (version !== null && (production || now() - checkedAt < everyMs)) return version;
    checkedAt = now();
    try {
      version = hashed();
    } catch {
      // A file removed while it was read: the version is asked again soon.
      checkedAt = -Infinity;
    }
    return version;
  };

  function hashed() {
    const files = dirs.flatMap((dir) => filesOf(dir)).map((file) => ({file, name: path.relative(root, file).split(path.sep).join('/')}))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const stats = files.map(({file, name}) => {
      const stat = statSync(file);
      return `${name}\0${stat.size}\0${stat.mtimeMs}`;
    }).join('\n');
    if (stats === signature) return version;
    const hash = createHash('sha256');
    for (const {file, name} of files) {
      hash.update(`${name}\0`);
      hash.update(readFileSync(file));
      hash.update('\0');
    }
    signature = stats;
    return hash.digest('hex').slice(0, 16);
  }
}

// Every /api answer says which client version the server has.
export function clientVersionHeader(current) {
  return (req, res, next) => {
    res.setHeader(VERSION_HEADER, current());
    next();
  };
}
