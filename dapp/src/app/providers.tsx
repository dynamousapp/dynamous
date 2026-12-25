"use client";

import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { CommunityLoader } from "@/components/Community";
import { InviteCapture } from "@/components/Points";
import { config } from "@/lib/wagmi";

export function Providers({ children }: { children: ReactNode }) {
  // The transport already retries a failed request three times. One more round on top is enough:
  // the default of three made an unreachable network look like loading for the best part of a minute.
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1000 } } }));
  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <InviteCapture />
        <CommunityLoader />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
}
