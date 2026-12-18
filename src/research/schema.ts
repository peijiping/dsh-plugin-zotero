export const schemaV2 = `
CREATE TABLE scope (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  selector TEXT CHECK(json_valid(selector)) NOT NULL,
  termination TEXT CHECK(termination IN ('end','cancel','limit','error')) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,id)
) STRICT;

CREATE TABLE paper (
  library TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,scope_id,item_key),
  UNIQUE(library,scope_id,ordinal),
  FOREIGN KEY(library,scope_id) REFERENCES scope(library,id)
) STRICT;

CREATE TABLE material (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  digest TEXT NOT NULL,
  coverage TEXT NOT NULL,
  locator TEXT CHECK(json_valid(locator)) NOT NULL,
  PRIMARY KEY(library,id),
  UNIQUE(library,scope_id,id),
  FOREIGN KEY(library,scope_id,item_key) REFERENCES paper(library,scope_id,item_key)
) STRICT;

CREATE TABLE run (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  kind TEXT CHECK(kind IN ('card','matrix')) NOT NULL,
  state TEXT CHECK(state IN ('queued','running','paused','partial','done','cancelled','failed')) NOT NULL,
  epoch INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  config TEXT CHECK(json_valid(config)) NOT NULL,
  updated INTEGER NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,id),
  UNIQUE(library,request_key),
  UNIQUE(library,id,scope_id),
  FOREIGN KEY(library,scope_id) REFERENCES scope(library,id)
) STRICT;

CREATE TABLE job (
  library TEXT NOT NULL,
  run_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  lease_until INTEGER,
  detail TEXT CHECK(json_valid(detail)) NOT NULL,
  PRIMARY KEY(library,run_id,item_key,signature),
  FOREIGN KEY(library,run_id,scope_id) REFERENCES run(library,id,scope_id),
  FOREIGN KEY(library,scope_id,item_key) REFERENCES paper(library,scope_id,item_key)
) STRICT;

CREATE TABLE passage (
  library TEXT NOT NULL,
  run_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  code TEXT NOT NULL,
  material_id TEXT NOT NULL,
  quote TEXT NOT NULL,
  trace TEXT CHECK(json_valid(trace)) NOT NULL,
  PRIMARY KEY(library,run_id,code),
  FOREIGN KEY(library,run_id,scope_id) REFERENCES run(library,id,scope_id),
  FOREIGN KEY(library,scope_id,material_id) REFERENCES material(library,scope_id,id)
) STRICT;

CREATE TABLE field (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER CHECK(rev>0) NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  unit TEXT NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,id,rev)
) STRICT;

CREATE TABLE template (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER CHECK(rev>0) NOT NULL,
  name TEXT NOT NULL,
  instruction TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,id,rev)
) STRICT;

CREATE TABLE template_field (
  library TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_rev INTEGER NOT NULL,
  field_id TEXT NOT NULL,
  field_rev INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY(library,template_id,template_rev,field_id),
  FOREIGN KEY(library,template_id,template_rev) REFERENCES template(library,id,rev),
  FOREIGN KEY(library,field_id,field_rev) REFERENCES field(library,id,rev)
) STRICT;

CREATE TABLE finding (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER CHECK(rev>0) NOT NULL,
  item_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  field_id TEXT NOT NULL,
  field_rev INTEGER NOT NULL,
  signature TEXT NOT NULL,
  run_id TEXT,
  status TEXT CHECK(status IN ('pending','confirmed','rejected','personal','missing')) NOT NULL,
  raw TEXT,
  numeric_value REAL,
  missing_reason TEXT,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,id,rev),
  CHECK((status='missing' AND missing_reason IS NOT NULL AND raw IS NULL AND numeric_value IS NULL) OR (status!='missing' AND raw IS NOT NULL AND missing_reason IS NULL)),
  FOREIGN KEY(library,field_id,field_rev) REFERENCES field(library,id,rev),
  FOREIGN KEY(library,run_id) REFERENCES run(library,id)
) STRICT;

CREATE TABLE finding_evidence (
  library TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  evidence_id TEXT NOT NULL,
  evidence_rev INTEGER NOT NULL,
  PRIMARY KEY(library,finding_id,rev,evidence_id,evidence_rev),
  FOREIGN KEY(library,finding_id,rev) REFERENCES finding(library,id,rev),
  FOREIGN KEY(library,evidence_id,evidence_rev) REFERENCES evidence(library,id,version)
) STRICT;

CREATE TABLE artifact (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER CHECK(rev>0) NOT NULL,
  kind TEXT CHECK(kind IN ('card','matrix')) NOT NULL,
  name TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  template_id TEXT,
  template_rev INTEGER,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,id,rev),
  CHECK((template_id IS NULL)=(template_rev IS NULL)),
  FOREIGN KEY(library,scope_id) REFERENCES scope(library,id),
  FOREIGN KEY(library,template_id,template_rev) REFERENCES template(library,id,rev)
) STRICT;

CREATE TABLE axis_row (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,artifact_id,rev,row_id),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES artifact(library,id,rev)
) STRICT;

CREATE TABLE axis_col (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  col_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  field_rev INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,artifact_id,rev,col_id),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES artifact(library,id,rev),
  FOREIGN KEY(library,field_id,field_rev) REFERENCES field(library,id,rev)
) STRICT;

CREATE TABLE cell (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  col_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  finding_id TEXT NOT NULL,
  finding_rev INTEGER NOT NULL,
  locked INTEGER CHECK(locked IN (0,1)) NOT NULL,
  PRIMARY KEY(library,artifact_id,rev,row_id,col_id,slot),
  FOREIGN KEY(library,artifact_id,rev,row_id) REFERENCES axis_row(library,artifact_id,rev,row_id),
  FOREIGN KEY(library,artifact_id,rev,col_id) REFERENCES axis_col(library,artifact_id,rev,col_id),
  FOREIGN KEY(library,finding_id,finding_rev) REFERENCES finding(library,id,rev)
) STRICT;

CREATE TABLE view_pref (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  opened_at INTEGER NOT NULL DEFAULT 0 CHECK(opened_at>=0),
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,artifact_id,user_id),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES artifact(library,id,rev)
) STRICT;

CREATE TABLE note_write (
  library TEXT NOT NULL,
  request_key TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  note_key TEXT,
  remote_version INTEGER,
  digest TEXT NOT NULL,
  state TEXT NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library,request_key),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES artifact(library,id,rev)
) STRICT;

CREATE INDEX run_recent ON run(library,updated DESC);
CREATE INDEX job_queue ON job(library,state,lease_until);
CREATE INDEX material_item ON material(library,item_key,revision);
CREATE INDEX finding_reuse ON finding(library,item_key,signature,rev DESC);
CREATE INDEX evidence_reverse ON finding_evidence(library,evidence_id,evidence_rev);
CREATE INDEX cell_reverse ON cell(library,finding_id,finding_rev);
CREATE INDEX artifact_recent ON artifact(library,kind,created DESC);
CREATE INDEX axis_row_item ON axis_row(library,item_key,artifact_id,rev);
CREATE INDEX view_recent ON view_pref(library,user_id,opened_at DESC,artifact_id);
-- Resolve the latest revision before hiding archived artifacts.
CREATE VIEW artifact_current AS
SELECT a.* FROM artifact a
WHERE a.rev=(SELECT max(b.rev) FROM artifact b
             WHERE b.library=a.library AND b.id=a.id)
  AND coalesce(json_extract(a.body,'$.archived'),0)=0;
CREATE INDEX note_target ON note_write(library,artifact_id,created DESC);
CREATE TEMP TABLE fk_guard(n INTEGER CHECK(n=0));
INSERT INTO fk_guard SELECT count(*) FROM pragma_foreign_key_check;
DROP TABLE fk_guard;
PRAGMA user_version=2;
`

// v2 artifacts and their cells remain immutable. An absent rule marks a legacy table.
export const schemaV3 = `
CREATE TABLE matrix_rule (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,artifact_id,rev),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES artifact(library,id,rev)
) STRICT;
CREATE TABLE comparison_record (
  library TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  id TEXT NOT NULL,
  created INTEGER NOT NULL,
  body TEXT CHECK(json_valid(body)) NOT NULL,
  PRIMARY KEY(library,artifact_id,id),
  FOREIGN KEY(library,artifact_id,rev) REFERENCES matrix_rule(library,artifact_id,rev)
) STRICT;
CREATE INDEX comparison_time ON comparison_record(library,artifact_id,created DESC);
CREATE INDEX proof_lookup ON finding_evidence(library,evidence_id,evidence_rev);
PRAGMA user_version=3;
`

// Template identity belongs to a card revision, never to a paper. A paper can have many cards.
// Old versions saved the effective fields and instruction, but not the original template name.
export const schemaV4 = `
CREATE TEMP TABLE legacy_card_template AS
SELECT library,id,rev,created,
  min(rev) OVER (PARTITION BY library,id,json_extract(body,'$.fields'),json_extract(body,'$.instruction')) AS template_rev,
  coalesce(json_extract(body,'$.instruction'),'') AS instruction
FROM artifact WHERE kind='card' AND template_id IS NULL;

INSERT INTO template(library,id,rev,name,instruction,created)
SELECT library,'legacy:'||id,rev,'历史卡片模板',instruction,created
FROM legacy_card_template WHERE rev=template_rev;

INSERT INTO template_field(library,template_id,template_rev,field_id,field_rev,ordinal)
SELECT t.library,'legacy:'||t.id,t.rev,c.field_id,c.field_rev,c.ordinal
FROM legacy_card_template t JOIN axis_col c
  ON c.library=t.library AND c.artifact_id=t.id AND c.rev=t.rev
WHERE t.rev=t.template_rev;

UPDATE artifact AS a SET template_id='legacy:'||t.id,template_rev=t.template_rev
FROM legacy_card_template t WHERE a.library=t.library AND a.id=t.id AND a.rev=t.rev;
DROP TABLE legacy_card_template;

CREATE INDEX IF NOT EXISTS card_template_lookup ON artifact(library,template_id,template_rev,id)
  WHERE kind='card';
PRAGMA user_version=4;
`
