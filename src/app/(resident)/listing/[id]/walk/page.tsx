import { notFound } from "next/navigation";
import { ListingRoute } from "@/components/ListingRoute";
import { getListingView } from "@/lib/db/listings";
import { idParam } from "@/lib/validation";

export default async function WalkPage({ params }: PageProps<"/listing/[id]/walk">) {
  const id = idParam.safeParse((await params).id);
  if (!id.success) notFound();
  const listing = await getListingView(id.data);
  if (!listing) notFound();
  return <ListingRoute key={listing.id} listing={listing} mode="walk" />;
}
