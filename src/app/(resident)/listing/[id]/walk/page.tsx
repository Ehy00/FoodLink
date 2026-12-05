import { notFound } from "next/navigation";
import { LiveWalk } from "@/components/LiveWalk";
import { getListingView } from "@/lib/db/listings";
import { idParam } from "@/lib/validation";

export default async function WalkPage({ params }: PageProps<"/listing/[id]/walk">) {
  const id = idParam.safeParse((await params).id);
  if (!id.success) notFound();
  const listing = await getListingView(id.data);
  if (!listing) notFound();
  return <LiveWalk key={listing.id} listing={listing} />;
}
