import { notFound } from "next/navigation";
import { ListingRoute } from "@/components/ListingRoute";
import { getListingView } from "@/lib/db/listings";
import { idParam } from "@/lib/validation";

export default async function DrivePage({ params }: PageProps<"/listing/[id]/drive">) {
  const id = idParam.safeParse((await params).id);
  if (!id.success) notFound();
  const listing = await getListingView(id.data);
  if (!listing) notFound();
  return <ListingRoute key={listing.id} listing={listing} mode="drive" />;
}
