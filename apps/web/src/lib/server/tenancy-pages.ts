import type { OrganizationDetail, WorkspaceDetail } from "@syncspace/contracts";
import {
  DomainError,
  getOrganization,
  getWorkspace,
  listMyTenancy,
  type ServiceContext,
} from "@syncspace/core";
import { notFound } from "next/navigation";
import { requirePageSession } from "./page-session";
import { getServerResources } from "./resources";
import type { CurrentSession } from "./session";

/**
 * Server components read tenancy through the same services and policy as
 * the API. A workspace or organization the caller cannot see renders the
 * 404 page, exactly like an unknown ID.
 */

/** The non-HttpOnly cookie that remembers the last workspace (an ID, not a secret). */
export const LAST_WORKSPACE_COOKIE = "syncspace-last-workspace";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function pageService(): Promise<{ current: CurrentSession; service: ServiceContext }> {
  const current = await requirePageSession();
  return {
    current,
    service: { db: getServerResources().db, actor: { userId: current.user.id } },
  };
}

async function orNotFound<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof DomainError && error.code === "NOT_FOUND") notFound();
    throw error;
  }
}

export interface WorkspaceShellData {
  current: CurrentSession;
  service: ServiceContext;
  workspace: WorkspaceDetail;
  /** The caller's organization view, when they are a member of it. */
  organization: OrganizationDetail | null;
  tenancy: Awaited<ReturnType<typeof listMyTenancy>>;
}

export async function loadWorkspaceShell(workspaceId: string): Promise<WorkspaceShellData> {
  if (!UUID.test(workspaceId)) notFound();
  const { current, service } = await pageService();
  const workspace = await orNotFound(() => getWorkspace(service, workspaceId));
  const [organization, tenancy] = await Promise.all([
    getOrganization(service, workspace.organizationId).catch(() => null),
    listMyTenancy(service),
  ]);
  return { current, service, workspace, organization, tenancy };
}

export async function loadOrganizationPage(organizationId: string) {
  if (!UUID.test(organizationId)) notFound();
  const { current, service } = await pageService();
  const organization = await orNotFound(() => getOrganization(service, organizationId));
  return { current, service, organization };
}
