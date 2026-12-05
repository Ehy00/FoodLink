import { HomeScreen } from "@/components/HomeScreen";
import { FOOD_LINE } from "@/data/seed-listings";
import { getListingViews } from "@/lib/db/listings";

export default async function HomePage() {
  const listings = await getListingViews(null).catch(() => []);
  const samples = new Map<string, typeof listings>();
  for (const listing of listings) {
    if (listing.underReview || !["pantry", "meal", "food_bank"].includes(listing.type) || listing.audiences.includes("students")) continue;
    const city = listing.city.trim().toLowerCase();
    const pins = samples.get(city) ?? [];
    if (pins.length < 2) pins.push(listing);
    samples.set(city, pins);
  }
  return <HomeScreen foodLinePhone={FOOD_LINE.phone} mapListings={[...samples.values()].flat().slice(0, 8)} />;
}
