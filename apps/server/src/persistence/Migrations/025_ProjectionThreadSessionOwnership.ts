import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { buildSessionOwnership } from "../../provider/sessionOwnership.ts";

export const ensureProjectionThreadSessionOwnershipColumns = Effect.fn(
  "ensureProjectionThreadSessionOwnershipColumns",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_thread_sessions)
  `;

  if (!columns.some((column) => column.name === "owner")) {
    yield* sql`
      ALTER TABLE projection_thread_sessions
      ADD COLUMN owner TEXT NOT NULL DEFAULT 'web'
    `;
  }

  if (!columns.some((column) => column.name === "tui_resume_command")) {
    yield* sql`
      ALTER TABLE projection_thread_sessions
      ADD COLUMN tui_resume_command TEXT
    `;
  }

  yield* sql`
    UPDATE projection_thread_sessions
    SET owner = 'web'
    WHERE owner IS NULL OR trim(owner) = ''
  `;

  const sessions = yield* sql<{
    readonly threadId: string;
    readonly owner: string;
    readonly providerName: string | null;
    readonly tuiResumeCommand: string | null;
    readonly resumeCursorJson: string | null;
    readonly runtimePayloadJson: string | null;
    readonly worktreePath: string | null;
    readonly workspaceRoot: string | null;
  }>`
    SELECT
      pts.thread_id AS threadId,
      pts.owner AS owner,
      pts.provider_name AS providerName,
      pts.tui_resume_command AS tuiResumeCommand,
      psr.resume_cursor_json AS resumeCursorJson,
      psr.runtime_payload_json AS runtimePayloadJson,
      pt.worktree_path AS worktreePath,
      pp.workspace_root AS workspaceRoot
    FROM projection_thread_sessions pts
    LEFT JOIN provider_session_runtime psr
      ON psr.thread_id = pts.thread_id
    LEFT JOIN projection_threads pt
      ON pt.thread_id = pts.thread_id
    LEFT JOIN projection_projects pp
      ON pp.project_id = pt.project_id
    WHERE (pts.provider_name = 'everyCode' OR psr.provider_name = 'everyCode')
      AND (pts.tui_resume_command IS NULL OR trim(pts.tui_resume_command) = '')
  `;

  for (const session of sessions) {
    const resumeCursor = session.resumeCursorJson
      ? JSON.parse(session.resumeCursorJson)
      : undefined;
    const runtimePayload = session.runtimePayloadJson
      ? JSON.parse(session.runtimePayloadJson)
      : null;
    const ownership = buildSessionOwnership({
      owner: session.owner === "tui" ? "tui" : "web",
      provider: "everyCode",
      ...(session.worktreePath
        ? { cwd: session.worktreePath }
        : session.workspaceRoot
          ? { cwd: session.workspaceRoot }
          : typeof runtimePayload?.cwd === "string" && runtimePayload.cwd.trim().length > 0
            ? { cwd: runtimePayload.cwd.trim() }
            : {}),
      ...(resumeCursor !== undefined ? { resumeCursor } : {}),
    });

    if (!ownership.tuiResumeCommand) {
      continue;
    }

    yield* sql`
      UPDATE projection_thread_sessions
      SET tui_resume_command = ${ownership.tuiResumeCommand}
      WHERE thread_id = ${session.threadId}
    `;
  }
});

export const ProjectionThreadSessionOwnershipMigration =
  ensureProjectionThreadSessionOwnershipColumns();

export default ProjectionThreadSessionOwnershipMigration;
