import Link from "next/link";
import { BuyLink, SocialLink } from "@/components/SocialLink";
import { MarketsTable } from "@/components/MarketsTable";
import { Trending } from "@/components/Trending";

export default function MarketsPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Markets</h1>
          <p className="muted">
            Each market&apos;s swap fee moves with its asset: market hours, volatility, or distance from the peg.
          </p>
        </div>
        <div className="title-links">
          <Link href="/community" className="button ghost small">
            Community tokens →
          </Link>
          <Link href="/analytics" className="button ghost small">
            Analytics →
          </Link>
          <Link href="/token" className="button ghost small">
            DYN token →
          </Link>
          <SocialLink label className="button ghost small narrow-only" />
          <BuyLink className="button small narrow-only" />
        </div>
      </div>
      <Trending />
      <MarketsTable />
    </>
  );
}
