import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export const ProjectionThreadSessionOwnershipMigration = Effect.gen(function* () {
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
});

export default ProjectionThreadSessionOwnershipMigration;
