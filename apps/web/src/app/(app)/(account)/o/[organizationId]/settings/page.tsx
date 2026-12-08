import type { Metadata } from "next";
import { OrganizationSettings } from "@/features/tenancy/organization-settings";
import { loadOrganizationPage } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Organization settings" };

export default async function OrganizationSettingsPage({
  params,
}: {
  params: Promise<{ organizationId: string }>;
}) {
  const { organizationId } = await params;
  const { organization, current } = await loadOrganizationPage(organizationId);
  return (
    <OrganizationSettings
      organization={{
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        permissions: organization.permissions,
      }}
      currentUserId={current.user.id}
    />
  );
}
