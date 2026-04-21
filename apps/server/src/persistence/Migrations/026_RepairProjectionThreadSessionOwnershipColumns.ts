import { ensureProjectionThreadSessionOwnershipColumns } from "./025_ProjectionThreadSessionOwnership.ts";

const RepairProjectionThreadSessionOwnershipColumnsMigration =
  ensureProjectionThreadSessionOwnershipColumns();

export default RepairProjectionThreadSessionOwnershipColumnsMigration;
