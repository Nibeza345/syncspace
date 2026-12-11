import type { AuditEntry } from "@syncspace/contracts";
import {
  type AuditEntryInput,
  type AuditEntryRow,
  type Executor,
  insertAuditEntry,
  newId,
} from "@syncspace/db";

/**
 * Audit entries are written in the same transaction as the change they
 * record. They hold IDs and before/after values only: no names, emails,
 * IP addresses or other personal data (the target and actor are IDs).
 */
export async function recordAudit(
  tx: Executor,
  entry: Omit<AuditEntryInput, "id" | "ip">,
): Promise<void> {
  await insertAuditEntry(tx, { id: newId(), ip: null, ...entry });
}

export function auditEntryView(row: AuditEntryRow): AuditEntry {
  return {
    id: row.id,
    actorId: row.actorId,
    actorName: row.actorName,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    targetName: row.targetName,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  };
}
