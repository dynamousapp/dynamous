import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { listingsAddress, loadCommunity } from "./listings";

export * from "./listings";

/** The listed community markets, newest first. Loading them also makes them known to the rest of the app (portfolio, orders). */
export function useCommunity() {
  const client = usePublicClient();
  return useQuery({
    queryKey: ["community", client?.chain.id, listingsAddress],
    queryFn: () => loadCommunity(client!),
    enabled: !!client && !!listingsAddress,
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
}
