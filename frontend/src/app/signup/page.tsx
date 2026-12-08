import { redirect } from "next/navigation";

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const params = await searchParams;
  const rawNext = typeof params?.next === "string" ? params.next : "";
  const safeNext = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "";
  const suffix = safeNext ? `&next=${encodeURIComponent(safeNext)}` : "";
  redirect(`/login?mode=signup${suffix}`);
}
