import type { Metadata } from "next";
import { AccountSettings } from "@/features/account/account-settings";
import { requirePageSession } from "@/lib/server/page-session";

export const metadata: Metadata = { title: "Account settings" };

export default async function AccountSettingsPage() {
  const { user } = await requirePageSession();
  return <AccountSettings user={{ name: user.name, email: user.email }} />;
}
