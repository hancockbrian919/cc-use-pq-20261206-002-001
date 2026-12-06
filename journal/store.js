import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { insist } from '../protocol/value.js';

const APP = 0x54435031;
const VERSION = 2;
const schema = `
CREATE TABLE identity (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  directory TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  clock INTEGER NOT NULL
) STRICT;
CREATE TABLE rooms (
  name TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE cues (
  room TEXT NOT NULL REFERENCES rooms(name),
  cue TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK(latest > 0),
  published INTEGER,
  CHECK (published IS NULL OR (published > 0 AND published <= latest)),
  PRIMARY KEY(room,cue)
) STRICT;
CREATE TABLE editions (
  room TEXT NOT NULL,
  cue TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
  words TEXT NOT NULL,
  digest TEXT NOT NULL,
  author TEXT NOT NULL,
  owner TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(room,cue,revision),
  FOREIGN KEY(room,cue) REFERENCES cues(room,cue)
) STRICT;
CREATE TABLE reviews (
  room TEXT NOT NULL,
  cue TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  decided INTEGER NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('publish','reject')),
  PRIMARY KEY(room,cue,revision),
  FOREIGN KEY(room,cue,revision) REFERENCES editions(room,cue,revision)
) STRICT;
CREATE TABLE output (
  room TEXT NOT NULL REFERENCES rooms(name),
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  cue TEXT,
  revision INTEGER,
  occurred INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cue' CHECK(kind IN ('cue','movement')),
  payload TEXT,
  PRIMARY KEY(room,sequence),
  FOREIGN KEY(room,cue) REFERENCES cues(room,cue),
  FOREIGN KEY(room,cue,revision) REFERENCES editions(room,cue,revision)
) STRICT;
CREATE TABLE blocked (
  room TEXT NOT NULL REFERENCES rooms(name),
  principal TEXT NOT NULL,
  operator TEXT NOT NULL,
  occurred INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY(room,principal)
) STRICT;
CREATE TABLE movements (
  room TEXT NOT NULL REFERENCES rooms(name),
  movement TEXT NOT NULL,
  principal TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('prepared','applied','rejected')),
  plan TEXT NOT NULL,
  digest TEXT NOT NULL,
  created INTEGER NOT NULL,
  decided INTEGER,
  reviewer TEXT,
  decision TEXT CHECK(decision IS NULL OR decision IN ('publish','reject')),
  sequence INTEGER,
  result TEXT,
  PRIMARY KEY(room,movement)
) STRICT;
CREATE TABLE operations (
  principal TEXT NOT NULL,
  operation TEXT NOT NULL,
  room TEXT NOT NULL REFERENCES rooms(name),
  action TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  occurred INTEGER NOT NULL,
  PRIMARY KEY(principal,operation)
) STRICT;
CREATE TABLE audit (
  room TEXT NOT NULL REFERENCES rooms(name),
  number INTEGER NOT NULL CHECK(number > 0),
  occurred INTEGER NOT NULL,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  reference TEXT NOT NULL,
  details TEXT NOT NULL,
  previous TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY(room,number)
) STRICT;
CREATE INDEX published_cues ON cues(room,published) WHERE published IS NOT NULL;
CREATE INDEX programme_editions ON editions(room,start_ms,end_ms);
CREATE INDEX operation_evidence ON audit(room,actor,event,reference);
CREATE INDEX movement_queue ON movements(room,status,movement);
`;

const migrationV1toV2 = `
ALTER TABLE output ADD COLUMN kind TEXT NOT NULL DEFAULT 'cue' CHECK(kind IN ('cue','movement'));
ALTER TABLE output ADD COLUMN payload TEXT;
CREATE TABLE movements (
  room TEXT NOT NULL REFERENCES rooms(name),
  movement TEXT NOT NULL,
  principal TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('prepared','applied','rejected')),
  plan TEXT NOT NULL,
  digest TEXT NOT NULL,
  created INTEGER NOT NULL,
  decided INTEGER,
  reviewer TEXT,
  decision TEXT CHECK(decision IS NULL OR decision IN ('publish','reject')),
  sequence INTEGER,
  result TEXT,
  PRIMARY KEY(room,movement)
) STRICT;
CREATE INDEX movement_queue ON movements(room,status,movement);
PRAGMA user_version=2;
`;

function connect(path) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function view(db) {
  const prepared = new Map();
  function sql(source) {
    if (!prepared.has(source)) prepared.set(source, db.prepare(source));
    return prepared.get(source);
  }
  const query = {
    get: (source, ...arguments_) => sql(source).get(...arguments_),
    all: (source, ...arguments_) => sql(source).all(...arguments_),
    run: (source, ...arguments_) => sql(source).run(...arguments_),
  };
  function transaction(mode, action) {
    db.exec(mode);
    try {
      const result = action(query);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    read: action => transaction('BEGIN', action),
    write: action => transaction('BEGIN IMMEDIATE', action),
    close: () => db.close(),
  };
}

export function initialize(file, initializeData) {
  closeSync(openSync(file, 'wx', 0o600));
  const db = connect(file);
  const result = view(db);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    return result.write(q => {
      db.exec(`PRAGMA application_id=${APP}; PRAGMA user_version=${VERSION}; ${schema}`);
      return initializeData(q);
    });
  } finally {
    result.close();
  }
}

export function open(file) {
  closeSync(openSync(file, 'r+'));
  const db = connect(file);
  try {
    const applicationId = db.prepare('PRAGMA application_id').get().application_id;
    const userVersion = db.prepare('PRAGMA user_version').get().user_version;
    insist(applicationId === APP, 'database-version', 'This is not a supported caption service store', 500);
    if (userVersion === 1) {
      db.exec(migrationV1toV2);
    } else {
      insist(userVersion === VERSION, 'database-version', 'This is not a supported caption service store', 500);
    }
    return view(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export function identity(q) {
  const row = q.get('SELECT * FROM identity WHERE singleton=1');
  insist(row, 'database-identity', 'Service store is missing its identity', 500);
  return row;
}
