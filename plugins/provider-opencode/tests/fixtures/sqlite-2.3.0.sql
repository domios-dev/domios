-- Captured from isolated OpenCode 2.3.0 server; synthetic payload, paths redacted.
CREATE TABLE `project` (
          `id` text PRIMARY KEY,
          `worktree` text NOT NULL,
          `vcs` text,
          `name` text,
          `icon_url` text,
          `icon_url_override` text,
          `icon_color` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_initialized` integer,
          `sandboxes` text NOT NULL,
          `commands` text
        );
INSERT INTO project (id, worktree, vcs, name, icon_url, icon_url_override, icon_color, time_created, time_updated, time_initialized, sandboxes, commands)
VALUES ('project_v2_fixture', '/fixture', 'git', NULL, NULL, NULL, NULL, 1796553695000, 1796553696979, NULL, '[]', NULL);
CREATE TABLE `session_v2` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `fork_session_id` text,
          `fork_boundary` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_busy` integer,
          `time_idle` integer,
          `time_viewed` integer,
          `idle_outcome` text,
          `time_compacting` integer,
          `time_archived` integer,
          `time_suspended` integer,
          `resume_attempts` integer DEFAULT 0 NOT NULL,
          CONSTRAINT `fk_session_v2_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_v2 (id, project_id, workspace_id, parent_id, fork_session_id, fork_boundary, slug, directory, path, title, version, share_url, summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, permission, agent, model, time_created, time_updated, time_busy, time_idle, time_viewed, idle_outcome, time_compacting, time_archived, time_suspended, resume_attempts)
VALUES ('ses_fixture_owned', 'project_v2_fixture', NULL, NULL, NULL, NULL, 'fixture-v2', '/fixture', '', 'fixture-v2-title', '2.3.0', NULL, NULL, NULL, NULL, NULL, NULL, 0.0, 22, 14, 0, 0, 0, NULL, NULL, NULL, '{"id":"fixture-model","providerID":"fixture"}', 1000, 2000, 1500, 2000, NULL, 'succeeded', NULL, NULL, NULL, 0),
       ('ses_v2_foreign', 'project_v2_fixture', NULL, NULL, NULL, NULL, 'foreign-v2', '/foreign', '', 'foreign-v2-title', '2.3.0', NULL, NULL, NULL, NULL, NULL, NULL, 0.0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '{"id":"other-model","providerID":"other"}', 1100, 2100, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0);
CREATE TABLE `session_message` (
          `id` text PRIMARY KEY,
          `session_id` text NOT NULL,
          `type` text NOT NULL,
          `seq` integer NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_session_message_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
VALUES ('msg_v2_user', 'ses_fixture_owned', 'user', 4, 1000, 1001, '{"time":{"created":1000},"text":"opaque-user-turn"}'),
       ('msg_v2_assistant', 'ses_fixture_owned', 'assistant', 5, 2000, 2001, '{"time":{"created":2000,"firstToken":2000,"streamed":2001,"completed":2001},"agent":"build","model":{"id":"fixture-model","providerID":"fixture","variant":"default"},"content":[{"type":"text","text":"opaque-assistant-turn"}],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}'),
       ('msg_v2_idle', 'ses_fixture_owned', 'idle', 11, 2002, 2002, '{"time":{"created":2002},"outcome":"succeeded"}'),
       ('msg_v2_foreign', 'ses_v2_foreign', 'user', 1, 3000, 3001, '{"time":{"created":3000},"text":"foreign-v2-turn"}');
CREATE TABLE `session_part` (
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `ordinal` integer NOT NULL,
          `type` text NOT NULL,
          `call_id` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
          CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
          CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
