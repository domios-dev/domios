pub(crate) const SCHEMA: &str = r#"
CREATE TABLE team_startup_reservations (
    team_id TEXT PRIMARY KEY NOT NULL REFERENCES desk_teams(id) ON DELETE CASCADE,
    generation TEXT NOT NULL CHECK (length(generation) > 0),
    creator_tab_id TEXT NOT NULL CHECK (length(creator_tab_id) > 0),
    member_tab_ids_json TEXT NOT NULL CHECK (json_valid(member_tab_ids_json)),
    retired INTEGER NOT NULL CHECK (retired IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0)
) STRICT;
"#;
