CREATE TABLE signal_snapshots (
  user_id TEXT NOT NULL,
  observed_date TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  signal_json TEXT NOT NULL,
  inputs_json TEXT NOT NULL,
  PRIMARY KEY (user_id, observed_date)
);
