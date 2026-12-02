// JSON columns: one way in and one way out, for the whole project (I-086).
//
// MariaDB keeps JSON as text, and every connection is set to hand it back as
// text: jsonStrings, in the main pool (pool.js) and in the migration
// connection (migrate.js). Left to itself the driver parses a JSON column on
// the way out - a JSON string arrives as a plain string - and parsing that
// once more, which the old parseJsonColumn did, turned "10.00" into 10 and a
// title into null without a word in the log (TROUBLESHOOTING item 26). Here the
// text is parsed once, and anything else is refused out loud.
//
// Every read of a JSON column goes through readJson, and
// tests/json-columns.test.js holds it for every JSON column the databases
// have: a column added without a round trip there fails that test.

// A JSON column as read: its text, or NULL.
//
// Anything else means the text never got here - a connection without
// jsonStrings, or a value parsed on the way - and guessing on from there is the
// silent error this module exists to end: TypeError. Text that is not JSON
// cannot come out of a JSON column at all: SyntaxError, not null.
export function readJson(text) {
  if (text === null || text === undefined) return null;
  if (typeof text !== 'string') {
    throw new TypeError(`A JSON column must be read as text, got ${Array.isArray(text) ? 'array' : typeof text}: is jsonStrings set on the connection?`);
  }
  return JSON.parse(text);
}

// A value for a JSON column: its JSON text. undefined is refused - JSON has no
// such value, and JSON.stringify would hand back undefined itself; say null
// when null is meant.
export function writeJson(value) {
  if (value === undefined) throw new TypeError('A JSON column takes a value, and undefined is not one');
  return JSON.stringify(value);
}
