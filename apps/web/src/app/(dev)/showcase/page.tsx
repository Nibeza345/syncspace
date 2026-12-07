import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Showcase } from "@/features/showcase/showcase";
import { getServerResources } from "@/lib/server/resources";

export const metadata: Metadata = { title: "Design system", robots: { index: false } };

/** Every core component in every state. Development and test only. */
export default function ShowcasePage() {
  if (getServerResources().env.APP_ENV === "production") notFound();
  return <Showcase />;
}
