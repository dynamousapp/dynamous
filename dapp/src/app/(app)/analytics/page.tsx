import type { Metadata } from "next";
import { Analytics } from "@/components/Analytics";

export const metadata: Metadata = { title: "Analytics · Dynamous" };

export default function AnalyticsPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Analytics</h1>
          <p className="muted">Liquidity, swap volume and fees across every open market.</p>
        </div>
      </div>
      <Analytics />
    </>
  );
}
