import { requestListingRoute } from "@/lib/route-request";

export function POST(request: Request): Promise<Response> {
  return requestListingRoute(request, "drive");
}
