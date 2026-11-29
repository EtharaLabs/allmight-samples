CREATE TABLE IF NOT EXISTS sb_auth(employee_id integer PRIMARY KEY REFERENCES employees(id), password text, failures integer NOT NULL DEFAULT 0, locked_until timestamptz);
CREATE TABLE IF NOT EXISTS sb_sessions(hash text PRIMARY KEY, employee_id integer REFERENCES employees(id), csrf text NOT NULL, created timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sb_resets(hash text PRIMARY KEY, employee_id integer REFERENCES employees(id), requested timestamptz NOT NULL DEFAULT now(), valid boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS sb_devices(id bigserial PRIMARY KEY,location_id integer REFERENCES locations(id),label text NOT NULL,key_hash text NOT NULL,revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS sb_punches(punch_id text PRIMARY KEY,employee_id integer REFERENCES employees(id),kind text NOT NULL,at timestamptz NOT NULL,job_code text, UNIQUE(employee_id,at));
CREATE TABLE IF NOT EXISTS sb_approvals(employee_id integer REFERENCES employees(id),week_start date,approved boolean NOT NULL, approved_by integer REFERENCES employees(id),PRIMARY KEY(employee_id,week_start));
CREATE TABLE IF NOT EXISTS sb_runs(id bigserial PRIMARY KEY,period_start date UNIQUE NOT NULL,status text NOT NULL DEFAULT 'draft', version integer NOT NULL DEFAULT 1, data text NOT NULL);
CREATE TABLE IF NOT EXISTS sb_mail(id bigserial PRIMARY KEY, dedup text UNIQUE NOT NULL, recipient text NOT NULL, subject text NOT NULL, body text NOT NULL,claimed boolean NOT NULL DEFAULT false);
CREATE INDEX IF NOT EXISTS sb_punches_employee ON sb_punches(employee_id);
