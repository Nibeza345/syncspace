import { type AuditEntryInput, findWorkspace, type Transaction } from "@syncspace/db";
import { recordAudit } from "../tenancy/audit.js";

/**
 * Audit entries for conversation changes, in the change's transaction.
 * IDs and names only: never message bodies (SCHEMA §4.20). The organization
 * is looked up from the workspace when the caller does not have it.
 */
export async function recordConversationAudit(
  tx: Transaction,
  entry: Omit<AuditEntryInput, "id" | "ip" | "organizationId" | "targetType" | "workspaceId"> & {
    workspaceId: string;
    organizationId?: string | null;
  },
): Promise<void> {
  const organizationId =
    entry.organizationId ?? (await findWorkspace(tx, entry.workspaceId))?.organizationId ?? null;
  await recordAudit(tx, { ...entry, organizationId, targetType: "conversation" });
}
