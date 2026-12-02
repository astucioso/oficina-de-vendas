PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('admin','operator')), device_id TEXT, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_seen_at TEXT);
CREATE TABLE IF NOT EXISTS pair_codes (code_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL, replace_device INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS auth_failures (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS print_requests (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('printing','print_requested','uncertain')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, lease_until TEXT, error TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_print_request ON print_requests((1)) WHERE status='printing';
CREATE TABLE IF NOT EXISTS jobs (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, filename TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0 AND bytes<=20971520),
 pages INTEGER NOT NULL CHECK(pages>0 AND pages<=500), sha256 TEXT NOT NULL UNIQUE, due_at TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','printing','print_requested','uncertain','failed','cancelled')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempt_id TEXT NOT NULL, request_id TEXT REFERENCES print_requests(id),
 requested_at TEXT, error TEXT, purged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS jobs_status_due ON jobs(status,due_at);
CREATE INDEX IF NOT EXISTS jobs_created_desc ON jobs(created_at DESC);
CREATE TABLE IF NOT EXISTS pdf_chunks (job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(job_id,part));
CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, request_id TEXT NOT NULL REFERENCES print_requests(id), status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS attempts_job_id ON attempts(job_id);
CREATE INDEX IF NOT EXISTS attempts_status_request ON attempts(status,request_id);
CREATE TRIGGER IF NOT EXISTS limit_private_pdf_storage BEFORE INSERT ON jobs
 WHEN NEW.purged=0 AND COALESCE((SELECT SUM(bytes) FROM jobs WHERE purged=0),0)+NEW.bytes>314572800
 BEGIN SELECT RAISE(ABORT,'storage_capacity'); END;
CREATE TRIGGER IF NOT EXISTS limit_restored_pdf_storage BEFORE UPDATE OF bytes,purged ON jobs
 WHEN NEW.purged=0 AND COALESCE((SELECT SUM(bytes) FROM jobs WHERE purged=0 AND id!=NEW.id),0)+NEW.bytes>314572800
 BEGIN SELECT RAISE(ABORT,'storage_capacity'); END;
CREATE TRIGGER IF NOT EXISTS prevent_pair_during_print BEFORE INSERT ON devices
 WHEN EXISTS(SELECT 1 FROM print_requests WHERE status='printing')
 BEGIN SELECT RAISE(ABORT,'print_in_progress'); END;
CREATE TRIGGER IF NOT EXISTS prevent_current_insert_during_print BEFORE INSERT ON settings
 WHEN NEW.key='current_job_id' AND EXISTS(SELECT 1 FROM print_requests WHERE status='printing')
 BEGIN SELECT RAISE(ABORT,'print_in_progress'); END;
CREATE TRIGGER IF NOT EXISTS prevent_current_change_during_print BEFORE UPDATE OF value ON settings
 WHEN NEW.key='current_job_id' AND NEW.value IS NOT OLD.value AND EXISTS(SELECT 1 FROM print_requests WHERE status='printing')
 BEGIN SELECT RAISE(ABORT,'print_in_progress'); END;
