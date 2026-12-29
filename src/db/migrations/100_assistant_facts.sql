-- Facts a user asked Autolink to remember. Shown to the assistant in later conversations.
CREATE TABLE assistant_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fact text NOT NULL CHECK (length(fact) BETWEEN 1 AND 240),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_facts_user ON assistant_facts(user_id, created_at DESC);

ALTER TABLE assistant_facts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_facts FROM PUBLIC,anon,authenticated;
