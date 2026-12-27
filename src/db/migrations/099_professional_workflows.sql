-- Persistent, stage-based professional work: one objective from start to a recorded outcome.
-- Stage definitions live in code; rows store progress, reviewed values and linked records.
CREATE TABLE professional_workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  persona text NOT NULL,
  template text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  objective text NOT NULL DEFAULT '' CHECK (length(objective) <= 4000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','waiting','completed','cancelled')),
  current_stage text NOT NULL,
  stages jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(stages)='object'),
  waiting_reason text,
  waiting_until date,
  outcome text,
  last_error text,
  due_at date,
  parent_id uuid REFERENCES professional_workflows(id) ON DELETE SET NULL,
  -- Every accepted change increments this; stale screens cannot overwrite newer work.
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX professional_workflows_user ON professional_workflows(user_id,persona,status,updated_at DESC);
CREATE INDEX professional_workflows_parent ON professional_workflows(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE professional_workflow_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES professional_workflows(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  record_type text NOT NULL,
  record_id text NOT NULL,
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workflow_id,record_type,record_id)
);
CREATE INDEX professional_workflow_links_record ON professional_workflow_links(user_id,record_type,record_id);

CREATE TABLE professional_workflow_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES professional_workflows(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stage text,
  kind text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX professional_workflow_events_workflow ON professional_workflow_events(workflow_id,created_at DESC);
CREATE INDEX professional_workflow_events_user ON professional_workflow_events(user_id);

ALTER TABLE professional_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE professional_workflow_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE professional_workflow_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON professional_workflows,professional_workflow_links,professional_workflow_events FROM PUBLIC,anon,authenticated;
