import {
  CONVERSATION_PERMISSIONS,
  type ConversationPermission,
  ORGANIZATION_PERMISSIONS,
  type OrganizationPermission,
  WORKSPACE_PERMISSIONS,
  type WorkspacePermission,
} from "@syncspace/contracts";

/**
 * The decision rules of PERMISSIONS.md §3, §4.1, §4.2, §4.4 and §5, as one pure
 * function over facts. Facts are loaded from PostgreSQL per decision
 * (`facts.ts`); tests drive this function directly
 * (`test/matrix.test.ts`). Nothing outside this package compares roles.
 */

export type OrgRole = "owner" | "member";
export type WorkspaceRole = "owner" | "admin" | "member" | "guest";

/** PERMISSIONS.md §4.4 implemented so far. */
export const SELF_SERVICE_PERMISSIONS = [
  "account.read",
  "account.update",
  "session.list",
  "session.revoke",
  "org.create",
  "invitation.preview",
  "invitation.accept",
  "realtime.connect",
] as const;

export type SelfServicePermission = (typeof SELF_SERVICE_PERMISSIONS)[number];
export type Permission =
  SelfServicePermission | OrganizationPermission | WorkspacePermission | ConversationPermission;

export const ALL_PERMISSIONS: readonly Permission[] = [
  ...SELF_SERVICE_PERMISSIONS,
  ...ORGANIZATION_PERMISSIONS,
  ...WORKSPACE_PERMISSIONS,
  ...CONVERSATION_PERMISSIONS,
];

/**
 * Why a request is refused, and how it maps (PERMISSIONS §1, API §1.3):
 * `not_found` → 404, `forbidden` → 403, `last_owner` → 409 LAST_OWNER,
 * `last_member` → 409 LAST_MEMBER, `default_channel` → 409 DEFAULT_CHANNEL,
 * `conversation_archived` → 409 CONVERSATION_ARCHIVED;
 * `unknown_permission` is a programming error and is never allowed.
 */
export type DenyReason =
  | "unknown_permission"
  | "not_found"
  | "forbidden"
  | "last_owner"
  | "last_member"
  | "default_channel"
  | "conversation_archived";

export type Decision = { allowed: true } | { allowed: false; reason: DenyReason };

export interface SelfFacts {
  kind: "self";
  actorId: string;
  /** Owner of the account or session; equal to the actor for `org.create`. */
  ownerId: string;
}

export interface OrganizationFacts {
  kind: "organization";
  actorId: string;
  /** Null: not a member, or the organization does not exist or is deleted. */
  actorRole: OrgRole | null;
  /** Organization owners now, read under the organization row lock for changes. */
  ownerCount: number;
  target?: { userId: string; role: OrgRole | null };
  newRole?: OrgRole;
}

export interface WorkspaceFacts {
  kind: "workspace";
  actorId: string;
  /** Null: not a member, or the workspace (or its organization) is gone. */
  actorRole: WorkspaceRole | null;
  /** The actor's role in the organization that owns the workspace. */
  actorOrgRole: OrgRole | null;
  /** Workspace owners now, read under the workspace row lock for changes. */
  ownerCount: number;
  target?: { userId: string; role: WorkspaceRole | null };
  newRole?: WorkspaceRole;
}

export type ConversationKind = "channel" | "dm" | "group_dm";

export interface ConversationFacts {
  kind: "conversation";
  actorId: string;
  /** Null: not a workspace member, or the workspace (or its organization) is gone. */
  actorRole: WorkspaceRole | null;
  /** Null: the conversation does not exist in that workspace, or is deleted. */
  conversation: {
    kind: ConversationKind;
    visibility: "public" | "private";
    isDefault: boolean;
    archived: boolean;
    createdBy: string;
  } | null;
  /** The actor has a `conversation_members` row. */
  isMember: boolean;
  /** Members now; read under the conversation row lock for leave and removal. */
  memberCount: number;
  /** The member an add or remove acts on. */
  target?: { userId: string; role: WorkspaceRole | null; isMember: boolean };
  /** The message an edit or delete acts on. */
  message?: { authorId: string; deleted: boolean };
  /** `channel.update` makes the channel private. */
  makesPrivate?: boolean;
}

export type Facts = SelfFacts | OrganizationFacts | WorkspaceFacts | ConversationFacts;

const ALLOW: Decision = { allowed: true };
const deny = (reason: DenyReason): Decision => ({ allowed: false, reason });

const ORG_OWNER_ONLY: readonly OrganizationPermission[] = [
  "org.update",
  "org.delete",
  "org.member.list",
  "org.workspace.create",
  "org.workspace.claim",
  "org.audit.read",
];

const WORKSPACE_ROLE_SETS: Record<
  Exclude<WorkspacePermission, "member.role.update" | "member.remove" | "workspace.leave">,
  readonly WorkspaceRole[]
> = {
  "workspace.read": ["owner", "admin", "member", "guest"],
  "workspace.update": ["owner"],
  "workspace.delete": ["owner"],
  // Guests: filtered to people they share a conversation or document with.
  "member.list": ["owner", "admin", "member", "guest"],
  "invitation.create": ["owner", "admin"],
  "invitation.list": ["owner", "admin"],
  "invitation.revoke": ["owner", "admin"],
  "audit.read": ["owner", "admin"],
  // Guests: only for people visible under member.list.
  "presence.read": ["owner", "admin", "member", "guest"],
  // PERMISSIONS §4.2: guests create nothing and do not browse.
  "channel.create": ["owner", "admin", "member"],
  "channel.browse": ["owner", "admin", "member"],
  "dm.create": ["owner", "admin", "member"],
  "realtime.subscribe.workspace": ["owner", "admin", "member", "guest"],
};

/** Roles an admin may assign and act on (PERMISSIONS §5 rule 4). */
const ADMIN_MANAGEABLE: readonly WorkspaceRole[] = ["member", "guest"];

/**
 * Any authenticated user may create an organization, or preview and accept
 * an invitation: holding a valid credential is the authorization, checked by
 * the invitation service (an invalid one is 410, never a policy denial).
 */
const ANY_AUTHENTICATED: readonly string[] = [
  "org.create",
  "invitation.preview",
  "invitation.accept",
];

function decideSelf(permission: string, facts: SelfFacts): Decision {
  if (ANY_AUTHENTICATED.includes(permission)) return ALLOW;
  return facts.actorId === facts.ownerId ? ALLOW : deny("not_found");
}

function decideOrganization(
  permission: OrganizationPermission,
  facts: OrganizationFacts,
): Decision {
  if (facts.actorRole === null) return deny("not_found");
  if (permission === "org.read" || permission === "org.workspace.list") return ALLOW;
  if (facts.actorRole !== "owner") return deny("forbidden");
  if (ORG_OWNER_ONLY.includes(permission)) return ALLOW;

  // org.member.update and org.member.remove: an owner acting on a member.
  const target = facts.target;
  if (target === undefined) return ALLOW; // capability check (no target yet)
  if (target.role === null) return deny("not_found");
  const removesAnOwner =
    target.role === "owner" && (permission === "org.member.remove" || facts.newRole !== "owner");
  if (removesAnOwner && facts.ownerCount <= 1) return deny("last_owner");
  return ALLOW;
}

function decideRoleUpdate(facts: WorkspaceFacts, actor: WorkspaceRole): Decision {
  // Members and guests hold no form of this permission.
  if (actor !== "owner" && actor !== "admin") return deny("forbidden");
  const target = facts.target;
  if (target === undefined) return ALLOW; // capability check (no target yet)
  if (target.role === null) return deny("not_found");
  const newRole = facts.newRole;

  if (target.userId === facts.actorId) {
    // Rule 2: only an owner lowering their own role, while another owner exists.
    if (actor !== "owner" || newRole === undefined || newRole === "owner") {
      return deny("forbidden");
    }
    return facts.ownerCount > 1 ? ALLOW : deny("last_owner");
  }
  if (actor === "owner") {
    // Rule 3; rule 5 still guards the last owner.
    if (target.role === "owner" && newRole !== "owner" && facts.ownerCount <= 1) {
      return deny("last_owner");
    }
    return ALLOW;
  }
  // Rule 4 (admin): member ↔ guest only, never touching owners or admins.
  const targetOk = ADMIN_MANAGEABLE.includes(target.role);
  const roleOk = newRole === undefined || ADMIN_MANAGEABLE.includes(newRole);
  return targetOk && roleOk ? ALLOW : deny("forbidden");
}

function decideRemove(facts: WorkspaceFacts, actor: WorkspaceRole): Decision {
  if (actor !== "owner" && actor !== "admin") return deny("forbidden");
  const target = facts.target;
  if (target === undefined) return ALLOW;
  if (target.role === null) return deny("not_found");
  // Removing yourself is leaving (workspace.leave), not removal.
  if (target.userId === facts.actorId) return deny("forbidden");
  if (actor === "admin" && !ADMIN_MANAGEABLE.includes(target.role)) return deny("forbidden");
  if (target.role === "owner" && facts.ownerCount <= 1) return deny("last_owner");
  return ALLOW;
}

function decideWorkspace(permission: WorkspacePermission, facts: WorkspaceFacts): Decision {
  const actor = facts.actorRole;
  if (actor === null) return deny("not_found");
  switch (permission) {
    case "workspace.leave":
      return actor !== "owner" || facts.ownerCount > 1 ? ALLOW : deny("last_owner");
    case "member.role.update":
      return decideRoleUpdate(facts, actor);
    case "member.remove":
      return decideRemove(facts, actor);
    default:
      return WORKSPACE_ROLE_SETS[permission].includes(actor) ? ALLOW : deny("forbidden");
  }
}

/** `org.workspace.claim` is checked against a workspace: the organization role decides. */
function decideClaim(facts: WorkspaceFacts): Decision {
  if (facts.actorOrgRole === "owner") return ALLOW;
  // An organization member who is in the workspace sees it: 403. Otherwise 404.
  return facts.actorRole === null ? deny("not_found") : deny("forbidden");
}

// ---- §4.2 conversations and messages ------------------------------------------

/** Owners and admins moderate channels they can read (PERMISSIONS §4.2). */
const MODERATORS: readonly WorkspaceRole[] = ["owner", "admin"];

/**
 * "Can read" (`conversation.read`): a conversation member; or, for a public
 * channel, anyone with a role of member or above (preview without joining).
 * Owners and admins have no implicit access to private conversations.
 */
function canRead(facts: ConversationFacts, actor: WorkspaceRole): boolean {
  const c = facts.conversation;
  if (c === null) return false;
  if (facts.isMember) return true;
  return c.kind === "channel" && c.visibility === "public" && actor !== "guest";
}

/** `channel.update`, `.archive`, `.delete`, `.member.remove`: a moderator who can read, or the creator while a member. */
function managesChannel(facts: ConversationFacts, actor: WorkspaceRole): boolean {
  const c = facts.conversation;
  if (c === null || c.kind !== "channel" || actor === "guest") return false;
  return MODERATORS.includes(actor) || (c.createdBy === facts.actorId && facts.isMember);
}

function decideConversation(
  permission: ConversationPermission,
  facts: ConversationFacts,
): Decision {
  const actor = facts.actorRole;
  const c = facts.conversation;
  // Outside the actor's view: other tenant, private conversation, or a
  // public channel seen by a guest who is not in it. Never 403.
  if (actor === null || c === null || !canRead(facts, actor)) return deny("not_found");
  const isChannel = c.kind === "channel";

  switch (permission) {
    case "conversation.read":
      return ALLOW;
    case "realtime.subscribe.conversation":
      // Previewing a public channel does not allow subscribing.
      return facts.isMember ? ALLOW : deny("forbidden");
    case "conversation.mark_read":
      return facts.isMember ? ALLOW : deny("forbidden");
    case "channel.join":
      if (!isChannel || c.visibility !== "public" || actor === "guest") return deny("forbidden");
      return c.archived ? deny("conversation_archived") : ALLOW;
    case "channel.leave":
      // DMs and group DMs cannot be left (PRD A-06).
      if (!isChannel || !facts.isMember) return deny("forbidden");
      if (c.isDefault) return deny("default_channel");
      if (c.visibility === "private" && facts.memberCount <= 1) return deny("last_member");
      return ALLOW;
    case "channel.update":
      if (!managesChannel(facts, actor)) return deny("forbidden");
      return c.isDefault && facts.makesPrivate === true ? deny("default_channel") : ALLOW;
    case "channel.archive":
    case "channel.delete":
      if (!managesChannel(facts, actor)) return deny("forbidden");
      return c.isDefault ? deny("default_channel") : ALLOW;
    case "channel.member.add": {
      if (!isChannel || actor === "guest") return deny("forbidden");
      const mayAdd = facts.isMember || (c.visibility === "public" && MODERATORS.includes(actor));
      if (!mayAdd) return deny("forbidden");
      if (c.archived) return deny("conversation_archived");
      if (facts.target !== undefined && facts.target.role === null) return deny("not_found");
      return ALLOW;
    }
    case "channel.member.remove": {
      if (!managesChannel(facts, actor)) return deny("forbidden");
      const target = facts.target;
      if (target === undefined) return ALLOW; // capability check
      if (target.role === null || !target.isMember) return deny("not_found");
      // The default channel keeps every non-guest member.
      if (c.isDefault && target.role !== "guest") return deny("default_channel");
      if (c.visibility === "private" && facts.memberCount <= 1) return deny("last_member");
      return ALLOW;
    }
    case "message.send":
      if (!facts.isMember) return deny("forbidden");
      return c.archived ? deny("conversation_archived") : ALLOW;
    case "message.edit": {
      const message = facts.message;
      if (message === undefined) return facts.isMember ? ALLOW : deny("forbidden");
      // Author only, still a member, the message not deleted. Never an admin.
      if (message.authorId !== facts.actorId || !facts.isMember || message.deleted) {
        return deny("forbidden");
      }
      return c.archived ? deny("conversation_archived") : ALLOW;
    }
    case "message.delete.own": {
      const message = facts.message;
      if (!facts.isMember) return deny("forbidden");
      return message === undefined || message.authorId === facts.actorId
        ? ALLOW
        : deny("forbidden");
    }
    case "message.delete.any":
      // Channels only: nobody deletes another person's message in a DM.
      return isChannel && MODERATORS.includes(actor) ? ALLOW : deny("forbidden");
  }
}

const isOrganizationPermission = (p: string): p is OrganizationPermission =>
  (ORGANIZATION_PERMISSIONS as readonly string[]).includes(p);
const isWorkspacePermission = (p: string): p is WorkspacePermission =>
  (WORKSPACE_PERMISSIONS as readonly string[]).includes(p);
const isSelfPermission = (p: string): p is SelfServicePermission =>
  (SELF_SERVICE_PERMISSIONS as readonly string[]).includes(p);
const isConversationPermission = (p: string): p is ConversationPermission =>
  (CONVERSATION_PERMISSIONS as readonly string[]).includes(p);

/** The policy. Default deny: an unknown permission or mismatched facts is refused. */
export function decide(permission: string, facts: Facts): Decision {
  if (facts.kind === "self") {
    return isSelfPermission(permission)
      ? decideSelf(permission, facts)
      : deny("unknown_permission");
  }
  if (facts.kind === "conversation") {
    return isConversationPermission(permission)
      ? decideConversation(permission, facts)
      : deny("unknown_permission");
  }
  if (facts.kind === "workspace") {
    if (permission === "org.workspace.claim") return decideClaim(facts);
    return isWorkspacePermission(permission)
      ? decideWorkspace(permission, facts)
      : deny("unknown_permission");
  }
  return isOrganizationPermission(permission)
    ? decideOrganization(permission, facts)
    : deny("unknown_permission");
}

/** The workspace permissions the actor holds (for the UI; the server re-checks). */
export function workspacePermissionsOf(facts: WorkspaceFacts): WorkspacePermission[] {
  const general: WorkspaceFacts = { ...facts };
  delete general.target;
  delete general.newRole;
  return WORKSPACE_PERMISSIONS.filter((permission) => decide(permission, general).allowed);
}

/** The organization permissions the actor holds (for the UI; the server re-checks). */
export function organizationPermissionsOf(facts: OrganizationFacts): OrganizationPermission[] {
  const general: OrganizationFacts = { ...facts };
  delete general.target;
  delete general.newRole;
  return ORGANIZATION_PERMISSIONS.filter((permission) => decide(permission, general).allowed);
}

const WORKSPACE_ROLES: readonly WorkspaceRole[] = ["owner", "admin", "member", "guest"];
const ORG_ROLES: readonly OrgRole[] = ["owner", "member"];

/** What the actor may do to one workspace member: roles they may set, and removal. */
export function workspaceMemberActions(
  facts: WorkspaceFacts,
  target: { userId: string; role: WorkspaceRole },
): { roles: WorkspaceRole[]; remove: boolean } {
  const roles = WORKSPACE_ROLES.filter(
    (newRole) =>
      newRole !== target.role &&
      decide("member.role.update", { ...facts, target, newRole }).allowed,
  );
  const remove = decide("member.remove", { ...facts, target }).allowed;
  return { roles, remove };
}

/** What the actor may do to one organization member. */
export function organizationMemberActions(
  facts: OrganizationFacts,
  target: { userId: string; role: OrgRole },
): { roles: OrgRole[]; remove: boolean } {
  const roles = ORG_ROLES.filter(
    (newRole) =>
      newRole !== target.role && decide("org.member.update", { ...facts, target, newRole }).allowed,
  );
  const remove = decide("org.member.remove", { ...facts, target }).allowed;
  return { roles, remove };
}

/** The conversation permissions the actor holds (for the UI; the server re-checks). */
export function conversationPermissionsOf(facts: ConversationFacts): ConversationPermission[] {
  const general: ConversationFacts = { ...facts };
  delete general.target;
  delete general.message;
  delete general.makesPrivate;
  return CONVERSATION_PERMISSIONS.filter((permission) => decide(permission, general).allowed);
}

/** Guests see a restricted member list (PERMISSIONS §4.1). */
/**
 * Owners, admins and members belong to the workspace's default channel;
 * guests join only the channels an invitation grants them (PERMISSIONS §5,
 * SCHEMA §4.12). Used when a membership starts or a role changes.
 */
export function joinsDefaultChannel(role: WorkspaceRole): boolean {
  return role !== "guest";
}

export function seesRestrictedMemberList(facts: WorkspaceFacts): boolean {
  return facts.actorRole === "guest";
}

/** Email addresses are returned to owners and admins only (PERMISSIONS §4.1). */
export function seesMemberEmails(facts: WorkspaceFacts): boolean {
  return facts.actorRole === "owner" || facts.actorRole === "admin";
}

/** Organization members see only their own workspaces in the list (PERMISSIONS §3). */
export function seesAllOrganizationWorkspaces(facts: OrganizationFacts): boolean {
  return facts.actorRole === "owner";
}
