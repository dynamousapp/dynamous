import { Suspense } from "react";
import { notFound } from "next/navigation";
import { CommunityMarket } from "@/components/Community";
import { MarketDetail } from "@/components/MarketDetail";
import { findMarket, markets } from "@/lib/dex";

export function generateStaticParams() {
  return markets.map((market) => ({ base: market.base.toLowerCase() }));
}

async function Market({ params }: { params: Promise<{ base: string }> }) {
  const { base } = await params;
  // A token address is a community market. Those are only known once the page has read the chain.
  if (/^0x[0-9a-fA-F]{40}$/.test(base)) return <CommunityMarket token={base} />;
  if (!findMarket(base)) notFound();
  return <MarketDetail base={base} />;
}

export default function MarketPage({ params }: PageProps<"/markets/[base]">) {
  return (
    <Suspense fallback={<p className="muted">Loading market…</p>}>
      <Market params={params} />
    </Suspense>
  );
}
