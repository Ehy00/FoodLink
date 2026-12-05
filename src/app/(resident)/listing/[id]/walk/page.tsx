import { notFound } from "next/navigation";
import { LiveWalk } from "@/components/LiveWalk";
import { getListingView } from "@/lib/db/listings";
import { idParam } from "@/lib/validation";

export default async function WalkPage({ params, searchParams }: PageProps<"/listing/[id]/walk">) {
  const id = idParam.safeParse((await params).id);
  if (!id.success) notFound();
  const listing = await getListingView(id.data);
  if (!listing) notFound();
  const canDemo = process.env.VERCEL_ENV === "preview" || process.env.NODE_ENV === "development";
  const demo = canDemo && (await searchParams).demo === "1";
  return <LiveWalk key={`${listing.id}:${demo}`} listing={listing} demoEnabled={demo} />;
}
