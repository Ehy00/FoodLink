import { notFound } from "next/navigation";
import { ListingDetail } from "@/components/ListingDetail";
import { NORTH_ALABAMA_LISTINGS } from "@/data/north-alabama-listings";
import { getListingView } from "@/lib/db/listings";
import { idParam } from "@/lib/validation";

export default async function ListingPage({ params }: PageProps<"/listing/[id]">) {
  const id = idParam.safeParse((await params).id);
  if (!id.success) notFound();
  const listing = await getListingView(id.data);
  if (!listing) notFound();
  const source = NORTH_ALABAMA_LISTINGS.find((entry) =>
    entry.id === listing.id && entry.sourceUrl === listing.sourceUrl,
  );
  const sourceCheck = source ? {
    checkedOn: source.checkedOn,
    eligibilityUrl: source.eligibilitySourceUrl,
    addressUrl: source.placeSourceUrl,
  } : undefined;
  return <ListingDetail listing={listing} sourceCheck={sourceCheck} />;
}
