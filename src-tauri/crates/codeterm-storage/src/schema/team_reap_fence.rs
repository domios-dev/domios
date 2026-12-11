pub(crate) const SCHEMA: &str = r#"
CREATE TABLE team_reap_fences (
    team_id TEXT PRIMARY KEY NOT NULL CHECK (length(team_id) > 0),
    generation TEXT NOT NULL CHECK (length(generation) > 0),
    revision INTEGER NOT NULL CHECK (revision > 0)
) STRICT;
"#;
