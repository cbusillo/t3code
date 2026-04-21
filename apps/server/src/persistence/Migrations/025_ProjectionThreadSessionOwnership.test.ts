import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import ProjectionThreadSessionOwnershipMigration from "./025_ProjectionThreadSessionOwnership.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("025_ProjectionThreadSessionOwnership", (it) => {
  it.effect(
    "backfills ownership columns and Every Code resume commands for legacy projection rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`
        CREATE TABLE projection_projects (
          project_id TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL
        )
      `;

        yield* sql`
        CREATE TABLE projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          worktree_path TEXT
        )
      `;

        yield* sql`
        CREATE TABLE provider_session_runtime (
          thread_id TEXT PRIMARY KEY,
          provider_name TEXT NOT NULL,
          resume_cursor_json TEXT,
          runtime_payload_json TEXT
        )
      `;

        yield* sql`
        CREATE TABLE projection_thread_sessions (
          thread_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          provider_name TEXT,
          runtime_mode TEXT NOT NULL,
          active_turn_id TEXT,
          last_error TEXT,
          updated_at TEXT NOT NULL
        )
      `;

        yield* sql`
        INSERT INTO projection_projects (project_id, workspace_root)
        VALUES ('project-1', '/tmp/project-root')
      `;

        yield* sql`
        INSERT INTO projection_threads (thread_id, project_id, worktree_path)
        VALUES ('thread-1', 'project-1', '/tmp/project-worktree')
      `;

        yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES (
          'thread-1',
          'everyCode',
          '{"conversationId":"conv-ownership"}',
          '{"cwd":"/tmp/runtime-cwd"}'
        )
      `;

        yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES (
          'thread-1',
          'running',
          'everyCode',
          'full-access',
          NULL,
          NULL,
          '2026-04-20T00:00:00.000Z'
        )
      `;

        yield* ProjectionThreadSessionOwnershipMigration;

        const rows = yield* sql<{
          readonly owner: string;
          readonly tuiResumeCommand: string | null;
        }>`
        SELECT
          owner,
          tui_resume_command AS "tuiResumeCommand"
        FROM projection_thread_sessions
        WHERE thread_id = 'thread-1'
      `;

        assert.deepStrictEqual(rows, [
          {
            owner: "web",
            tuiResumeCommand: "code resume conv-ownership -C /tmp/project-worktree",
          },
        ]);
      }),
  );
});
