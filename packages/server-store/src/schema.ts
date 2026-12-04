import type { Write } from "./database.js";
import { JournalUnusableError } from "./errors.js";
import { convertKeys, createKeyTables, recordKeyRules } from "./key-conversion.js";
import {
  runSteps,
  type SchemaSteps,
  stepsLead,
  type UpdatePoint,
  versionOf,
} from "./schema-steps.js";

/**
 * Rises by one with each forward-only migration. Version 1 held no runtime records and was never
 * released, so there is no migration from it. Version 4 holds the keys of the real path rules, and
 * says which rules made them (spec 004, rule 13).
 */
export const SCHEMA_VERSION = 4;

/**
 * Tables of short rows that are found by their key alone. They keep no rowid, so a new row is written
 * to one place and not to a table and an index.
 */
const KEYED_TABLES = {
  entry_revisions: `(
    vault TEXT NOT NULL,
    seq INTEGER NOT NULL,
    position INTEGER NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (vault, seq, position)
  ) WITHOUT ROWID`,
  positions: `(
    vault TEXT NOT NULL,
    seq INTEGER NOT NULL,
    check_value TEXT NOT NULL,
    PRIMARY KEY (vault, seq)
  ) WITHOUT ROWID`,
  blobs: `(
    vault TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (vault, hash)
  ) WITHOUT ROWID`,
  // The key begins with the hash, because a commit ends the uploads of a content by any device.
  uploads: `(
    vault TEXT NOT NULL,
    hash TEXT NOT NULL,
    device TEXT NOT NULL,
    epoch TEXT NOT NULL,
    complete INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (vault, hash, device, epoch)
  )`,
} as const;

/** Only a move has a source, so most changes are in neither index of sources. */
const INDEXES = [
  "CREATE INDEX entry_revisions_by_revision ON entry_revisions (vault, revision, seq)",
  "CREATE INDEX uploads_unfinished ON uploads (device) WHERE complete = 0",
  `CREATE INDEX plain_changes_pending_source ON plain_changes (vault, from_path)
     WHERE state = 'pending' AND from_path IS NOT NULL`,
  `CREATE INDEX plain_changes_by_source ON plain_changes (vault, from_path)
     WHERE from_path IS NOT NULL`,
];

/**
 * Sequences, counts and sizes are `INTEGER`, read as `bigint`. A record that no query looks inside
 * is one JSON column (codec.ts). These tables keep their rowid, which is the order records were added
 * in.
 */
const TABLES = `
CREATE TABLE server_meta (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL);

CREATE TABLE secret (
  generation INTEGER PRIMARY KEY,
  key BLOB NOT NULL
);

CREATE TABLE epochs (epoch TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL);

CREATE TABLE vaults (
  vault TEXT PRIMARY KEY NOT NULL,
  next_seq INTEGER NOT NULL,
  head INTEGER NOT NULL,
  head_check TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  retention_floor INTEGER NOT NULL DEFAULT 0,
  snapshot_floor INTEGER NOT NULL DEFAULT 0,
  quota INTEGER
);

CREATE TABLE files (
  vault TEXT NOT NULL,
  file TEXT NOT NULL,
  path TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  state TEXT NOT NULL,
  latest TEXT NOT NULL,
  latest_content TEXT NOT NULL,
  latest_path TEXT NOT NULL,
  copy_of_file TEXT,
  copy_of_key TEXT,
  last_applied TEXT,
  PRIMARY KEY (vault, file)
);
CREATE INDEX files_by_path ON files (vault, path) WHERE state = 'live';
CREATE INDEX files_by_key ON files (vault, canonical_key) WHERE state = 'live';
CREATE INDEX files_by_copied_file ON files (vault, copy_of_file) WHERE copy_of_file IS NOT NULL;
CREATE INDEX files_by_copied_key ON files (vault, copy_of_key) WHERE copy_of_key IS NOT NULL;

CREATE TABLE revisions (
  vault TEXT NOT NULL,
  revision TEXT NOT NULL,
  file TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  state TEXT NOT NULL,
  operation TEXT NOT NULL,
  parents TEXT NOT NULL,
  changes TEXT NOT NULL,
  origin TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (vault, revision)
);
CREATE INDEX revisions_by_file ON revisions (vault, file, ordinal, seq, state);
CREATE INDEX revisions_by_hash ON revisions (vault, hash);
CREATE INDEX revisions_by_operation ON revisions (vault, operation);

CREATE TABLE entries (
  vault TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  record TEXT NOT NULL,
  member_count INTEGER NOT NULL,
  revision_count INTEGER NOT NULL,
  committed_at INTEGER NOT NULL,
  PRIMARY KEY (vault, seq)
);

CREATE TABLE entry_members (
  vault TEXT NOT NULL,
  seq INTEGER NOT NULL,
  position INTEGER NOT NULL,
  file TEXT NOT NULL,
  revision TEXT NOT NULL,
  from_path TEXT NOT NULL,
  to_path TEXT NOT NULL,
  PRIMARY KEY (vault, seq, position)
);

CREATE TABLE operations (
  vault TEXT NOT NULL,
  operation TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (vault, operation)
);

CREATE TABLE devices (
  vault TEXT NOT NULL,
  device TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (vault, device)
);

CREATE TABLE lineages (lineage TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL);

CREATE TABLE cold_starts (
  device TEXT NOT NULL,
  cold_start TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (device, cold_start)
);

CREATE TABLE holds (
  hold TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  operation TEXT NOT NULL,
  file TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX holds_by_operation ON holds (vault, operation);
CREATE INDEX holds_by_file ON holds (vault, file);

CREATE TABLE findings (
  finding TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  path TEXT NOT NULL,
  category TEXT NOT NULL,
  hash TEXT,
  state TEXT NOT NULL,
  occurrence INTEGER NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX findings_by_path ON findings (vault, path);
CREATE INDEX findings_open ON findings (vault, hash) WHERE state IN ('held', 'flagged');

CREATE TABLE undo_points (
  undo_point TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  position INTEGER NOT NULL,
  record TEXT NOT NULL
);

CREATE TABLE jobs (
  job TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  state TEXT NOT NULL,
  record TEXT NOT NULL
);

CREATE TABLE plain_changes (
  vault TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  file TEXT NOT NULL,
  action TEXT NOT NULL,
  from_path TEXT,
  to_path TEXT,
  hash TEXT,
  state TEXT NOT NULL,
  preserved TEXT NOT NULL,
  last_result TEXT,
  PRIMARY KEY (vault, seq, ordinal, file)
);
CREATE INDEX plain_changes_pending_target ON plain_changes (vault, to_path)
  WHERE state = 'pending';
CREATE INDEX plain_changes_by_target ON plain_changes (vault, to_path);

CREATE TABLE steps_in_flight (
  vault TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  file TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (vault, seq, ordinal, file)
);

CREATE TABLE pins (vault TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (vault, hash));

CREATE TABLE tokens (
  device TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  hash BLOB NOT NULL,
  issued_under_epoch TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  record TEXT NOT NULL
);

CREATE TABLE token_lineages (
  device TEXT NOT NULL,
  lineage TEXT NOT NULL,
  PRIMARY KEY (device, lineage)
);

CREATE TABLE pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault TEXT NOT NULL,
  device_name TEXT,
  long_hash BLOB NOT NULL,
  short_hash BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  wrong_tries INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE guard_deletes (
  name TEXT PRIMARY KEY NOT NULL,
  vault TEXT NOT NULL,
  device TEXT NOT NULL,
  at INTEGER NOT NULL,
  hold TEXT
);
CREATE INDEX guard_deletes_recent ON guard_deletes (vault, at);

CREATE TABLE guard_batches (
  vault TEXT NOT NULL,
  batch TEXT NOT NULL,
  answer TEXT NOT NULL,
  edited INTEGER NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (vault, batch)
);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  record TEXT NOT NULL
);
`;

function addKeyedTables(write: Write): void {
  for (const [table, body] of Object.entries(KEYED_TABLES)) {
    write.run(`CREATE TABLE ${table} ${body}`);
  }
}

function addIndexes(write: Write): void {
  for (const statement of INDEXES) write.run(statement);
}

/** Version 3 holds the same records with less to write for each. */
function fromVersion2(write: Write): void {
  for (const index of ["pending", "pending_source", "by_source"]) {
    write.run(`DROP INDEX plain_changes_${index}`);
  }
  for (const table of Object.keys(KEYED_TABLES)) {
    write.run(`ALTER TABLE ${table} RENAME TO ${table}_2`);
  }
  addKeyedTables(write);
  for (const table of Object.keys(KEYED_TABLES)) {
    const columns = write.all(`SELECT name FROM pragma_table_info('${table}')`);
    const names = columns.map((column) => column.name).join(", ");
    write.run(`INSERT INTO ${table} (${names}) SELECT ${names} FROM ${table}_2`);
    write.run(`DROP TABLE ${table}_2`);
  }
  addIndexes(write);
}

/**
 * The step from each older version to the next. A change of the schema adds one step here, raises
 * `SCHEMA_VERSION` by one and adds a fixture of the version before it to the tests (spec 003, V10).
 */
export const SCHEMA_STEPS: SchemaSteps = { 2: fromVersion2, 3: convertKeys };

/**
 * Makes the schema on a new database, brings an older one up to date step by step, and refuses one a
 * newer server wrote. Returns true when new. All of it is in the caller's one transaction.
 */
export function prepareSchema(
  write: Write,
  point?: UpdatePoint,
  nowMs: number = Date.now(),
): boolean {
  const version = versionOf(write);
  if (version > SCHEMA_VERSION) {
    throw new JournalUnusableError(
      `this data was written by a newer version (schema ${version}, this server knows ${SCHEMA_VERSION})`,
    );
  }
  if (version === SCHEMA_VERSION) return false;
  if (version !== 0 && stepsLead(SCHEMA_STEPS, version, SCHEMA_VERSION)) {
    runSteps(write, SCHEMA_STEPS, SCHEMA_VERSION, point, nowMs);
    return false;
  }
  if (version !== 0) {
    throw new JournalUnusableError(
      `this data was written by an early test version (schema ${version}, this server needs ${SCHEMA_VERSION}), and nothing converts it`,
    );
  }
  if (write.get("SELECT name FROM sqlite_schema LIMIT 1") !== undefined) {
    throw new JournalUnusableError("the database is not a journal of this server");
  }
  for (const statement of TABLES.split(";")) {
    if (statement.trim() !== "") write.run(statement);
  }
  addKeyedTables(write);
  addIndexes(write);
  // A new journal is keyed by the rules this server runs from its first file on.
  createKeyTables(write);
  recordKeyRules(write);
  write.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return true;
}
