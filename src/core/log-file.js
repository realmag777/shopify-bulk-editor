// A log file a day, beside the console (D-076, D-078).
//
// Why at all: the 8.4 s write of step 7 was only in the scrollback of a
// console window, and a production server has no window. So every line the
// console gets also goes to <dir>/<name>-YYYY-MM-DD.log - `name` is the
// process, web or worker, so two processes never write one file.
//
// The day is the UTC day of the line. Files are kept `retentionDays` days,
// today included; older ones of this process are removed when it starts a
// day. The day in the file name decides, not the file's mtime: a copied or
// touched file keeps its day.
//
// Written synchronously. A log is read after something went wrong, often
// after the process died - a buffered stream would lose exactly the last
// lines. A line is a few hundred bytes appended to an open file: microseconds.
//
// A file that cannot be written is reported once on stderr, and the process
// goes on without it: the console still has every line, and losing a log is
// never a reason to stop serving.

import * as nodeFs from 'node:fs';
import {join, resolve} from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

// Owner reads and writes, the group reads, nobody else. On Windows the mode is
// ignored and the folder's rights apply.
const FILE_MODE = 0o640;

const utcDay = (date) => date.toISOString().slice(0, 10);
const dayBefore = (day, days) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function logFileName(name, day) {
  return `${name}-${day}.log`;
}

export function createDailyLogFile({
  dir,
  name,
  retentionDays,
  now = () => new Date(),
  fs = nodeFs,
  onError = (error) => process.stderr.write(`Log file not written, going on without it: ${error?.code ?? ''} ${error?.message ?? error}\n`),
}) {
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError(`A log file name is a lowercase word, got "${name}"`);
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new TypeError('retentionDays is a whole number, 1 or more');

  const folder = resolve(dir);
  const ownFile = new RegExp(`^${escapeRegExp(name)}-(\\d{4}-\\d{2}-\\d{2})\\.log$`);
  let day = null;
  let fd = null;
  let broken = false;

  function closeCurrent() {
    if (fd === null) return;
    try {
      fs.closeSync(fd);
    } catch {
      // Closing is best effort; the next open does not depend on it.
    }
    fd = null;
  }

  // Keeps today and the retentionDays - 1 days before it.
  function prune(today) {
    const oldestKept = dayBefore(today, retentionDays - 1);
    for (const entry of fs.readdirSync(folder)) {
      const match = ownFile.exec(entry);
      if (match && match[1] < oldestKept) fs.unlinkSync(join(folder, entry));
    }
  }

  function openFor(today) {
    closeCurrent();
    fs.mkdirSync(folder, {recursive: true});
    fd = fs.openSync(join(folder, logFileName(name, today)), 'a', FILE_MODE);
    day = today;
    prune(today);
  }

  return {
    path: () => (day === null ? null : join(folder, logFileName(name, day))),

    write(line) {
      if (broken) return;
      try {
        const today = utcDay(now());
        if (today !== day) openFor(today);
        fs.writeSync(fd, `${line}\n`);
      } catch (error) {
        broken = true;
        closeCurrent();
        onError(error);
      }
    },

    close: closeCurrent,
  };
}
