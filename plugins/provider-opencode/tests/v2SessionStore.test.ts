import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ioTestContext } from "../../provider-shared/tests/hostIo";
import { ocHost, withAsyncSqlite } from "./hostFixture.testdata";

function loadPluginWithSqlite(db: DatabaseSync, version = "2.3.0") {
  const dbPath = "/fixture/opencode.db";
  const pluginPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugin.js");
  const source = fs.readFileSync(pluginPath, "utf8");
  const query = (_path: string, sql: string, args: unknown[]) => {
    try {
      const statement = db.prepare(sql);
      statement.setAllowBareNamedParameters(true);
      return statement.all(Object.fromEntries(args.map((value, index) => [String(index + 1), value])));
    } catch {
      return null;
    }
  };
  const host = ocHost({
    providerVersionJson: () => JSON.stringify({ version, status: "detected" }),
    envGet: (name: string) => (name === "OPENCODE_DB" ? dbPath : null),
    fs: withAsyncSqlite({
      fileExists: (candidate: string) => candidate === dbPath,
      sqliteQuery: (p: string, sql: string, args: unknown[]) => query(p, sql, args) ?? [],
    }),
    sqliteQueryAllJson: (p: string, sql: string, paramsJson: string) => {
      const rows = query(p, sql, JSON.parse(paramsJson) as unknown[]);
      return rows === null ? null : JSON.stringify(rows);
    },
  });
  const context = { host, console, module: { exports: {} as { default?: any } }, exports: {} };
  new vm.Script(source, { filename: pluginPath }).runInNewContext(ioTestContext(context));
  return { plugin: context.module.exports.default, dbPath };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test("OpenCode v2 SQLite store supports findSession, sessionExists, enumerate, model, usage and content", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(new URL("./fixtures/sqlite-2.3.0.sql", import.meta.url), "utf8"));
  const { plugin, dbPath } = loadPluginWithSqlite(db, "2.3.0");

  assert.equal(plugin.sessionExists("/fixture", "ses_fixture_owned"), true);
  assert.equal(plugin.sessionExists("/fixture", "ses_missing"), false);

  assert.deepEqual(plain(plugin.findSession("ses_fixture_owned")), {
    sessionId: "ses_fixture_owned",
    provider: "opencode",
    projectPath: "/fixture",
    title: "fixture-v2-title",
    summary: null,
    filePath: dbPath,
    createdTs: 1,
    modifiedTs: 2,
  });
  assert.equal(plugin.findSession("ses_missing"), null);

  const listed = plain(plugin.enumerateSessions()) as Array<{ sessionId: string; title: string }>;
  assert.deepEqual(
    listed.map((item) => item.sessionId),
    ["ses_v2_foreign", "ses_fixture_owned"],
  );

  assert.equal(plugin.sessionCreatedMs("/fixture", "ses_fixture_owned"), 1000);
  assert.equal(plugin.detectSessionModel("/fixture", "ses_fixture_owned"), "fixture/fixture-model");
  assert.deepEqual(plain(plugin.usageSources("/fixture", "ses_fixture_owned")), [
    { path: dbPath, sessionId: "ses_fixture_owned" },
  ]);

  const content = plain(plugin.readSessionContent("ses_fixture_owned", { maxBytes: 4096 }));
  assert.equal(content.truncated, false);
  assert.deepEqual(
    content.messages.map((m: { role: string; text: string }) => [m.role, m.text]),
    [
      ["user", "opaque-user-turn"],
      ["assistant", "opaque-assistant-turn"],
    ],
  );

  const chat = plain(plugin.readStructuredChat("/fixture", "ses_fixture_owned", null));
  assert.deepEqual(
    chat.messages.map((m: { type: string; content: string }) => [m.type, m.content]),
    [
      ["user", "opaque-user-turn"],
      ["assistant", "opaque-assistant-turn"],
    ],
  );
  assert.equal(plugin.readStructuredChat("/fixture", "ses_fixture_owned", chat.cursor).messages.length, 0);

  // Model switch confirmation against v2 session_message rows.
  const boundary = plugin.sessionModelTranscriptBoundary("/fixture", "ses_fixture_owned");
  assert.equal(plugin.detectSessionModelAfterBoundary("/fixture", "ses_fixture_owned", boundary), null);
  db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "msg_v2_switched",
    "ses_fixture_owned",
    "assistant",
    12,
    2500,
    2500,
    JSON.stringify({
      time: { created: 2500 },
      model: { providerID: "qa-blackstar", id: "qwen4-35b-a3b" },
      content: [{ type: "text", text: "switched" }],
      finish: "stop",
    }),
  );
  assert.equal(
    plugin.detectSessionModelAfterBoundary("/fixture", "ses_fixture_owned", boundary),
    "qa-blackstar/qwen4-35b-a3b",
  );
  db.close();
});

test("OpenCode migrated SQLite store with both session and session_v2 resolves sessions from either table", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(new URL("./fixtures/sqlite-1.19.0.sql", import.meta.url), "utf8"));
  // Add v2 tables with a new v2-only session alongside the legacy v1 session.
  db.exec(
    fs
      .readFileSync(new URL("./fixtures/sqlite-2.3.0.sql", import.meta.url), "utf8")
      .replace(/CREATE TABLE `project`[\s\S]*?INSERT INTO project[\s\S]*?;/, "")
      .replaceAll("ses_fixture_owned", "ses_v2_only")
      .replaceAll("project_v2_fixture", "project_fixture"),
  );
  const { plugin } = loadPluginWithSqlite(db, "2.3.0");

  assert.equal(plugin.sessionExists("/fixture", "ses_v2_only"), true);
  assert.equal(plugin.sessionExists("/fixture", "ses_fixture_owned"), true);
  assert.equal(plugin.findSession("ses_v2_only")?.sessionId, "ses_v2_only");
  assert.equal(plugin.findSession("ses_fixture_owned")?.sessionId, "ses_fixture_owned");
  const ids = (plugin.enumerateSessions() as Array<{ sessionId: string }>).map((item) => item.sessionId);
  assert.ok(ids.includes("ses_v2_only"));
  assert.ok(ids.includes("ses_fixture_owned"));

  const v2Chat = plain(plugin.readStructuredChat("/fixture", "ses_v2_only", null));
  assert.deepEqual(
    v2Chat.messages.map((m: { type: string; content: string }) => [m.type, m.content]),
    [
      ["user", "opaque-user-turn"],
      ["assistant", "opaque-assistant-turn"],
    ],
  );
  const v1Chat = plain(plugin.readStructuredChat("/fixture", "ses_fixture_owned", null));
  assert.ok(v1Chat.messages.some((m: { type: string; content: string }) => m.type === "user" && m.content === "opaque-user-turn"));
  assert.ok(v1Chat.messages.some((m: { type: string; content: string }) => m.type === "assistant" && m.content === "opaque-assistant-turn"));
  db.close();
});
