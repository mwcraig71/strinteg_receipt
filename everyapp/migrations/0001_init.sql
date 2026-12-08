-- Receipt Sorter on D1. Same tables as the Render (Postgres) version; JSON is stored as text,
-- dates as 'YYYY-MM-DD' text and timestamps as ISO-8601 text. user_id is the Gateway user id.
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT,
  name          TEXT,
  inbound_token TEXT UNIQUE NOT NULL,
  settings      TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE submissions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  date_from     TEXT NOT NULL,
  date_to       TEXT NOT NULL,
  receipt_count INTEGER NOT NULL,
  total         REAL NOT NULL,
  status        TEXT NOT NULL DEFAULT 'submitted',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  withdrawn_at  TEXT
);
CREATE INDEX submissions_user ON submissions(user_id, created_at);

CREATE TABLE receipts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  source        TEXT NOT NULL,
  original_name TEXT NOT NULL,
  file_key      TEXT NOT NULL,
  thumb_key     TEXT,
  mime          TEXT NOT NULL,
  email_subject TEXT,
  status        TEXT NOT NULL DEFAULT 'queued',
  read_error    TEXT,
  read_mode     TEXT NOT NULL DEFAULT 'standard',
  result        TEXT,
  purpose       TEXT NOT NULL DEFAULT 'project',
  project       TEXT NOT NULL DEFAULT '',
  edits         TEXT NOT NULL DEFAULT '{"rot":0,"crop":null,"trim":true,"enhance":true,"boost":false}',
  receipt_date  TEXT,
  total         REAL,
  vendor        TEXT,
  model         TEXT,
  tokens        TEXT,
  cost_usd      REAL NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  submission_id TEXT REFERENCES submissions(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX receipts_user_date ON receipts(user_id, receipt_date);
CREATE INDEX receipts_status ON receipts(status);
CREATE INDEX receipts_submission ON receipts(submission_id);

CREATE TABLE inbound_log (
  id          TEXT PRIMARY KEY,
  user_id     TEXT,
  sender      TEXT,
  subject     TEXT,
  outcome     TEXT NOT NULL,
  receipt_ids TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX inbound_log_user ON inbound_log(user_id, created_at);
