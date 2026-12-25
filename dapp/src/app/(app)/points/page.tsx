import type { Metadata } from "next";
import { Points } from "@/components/Points";

export const metadata: Metadata = { title: "Points · Dynamous" };

export default function PointsPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Points</h1>
          <p className="muted">A score for trading, providing liquidity and inviting others.</p>
        </div>
      </div>
      <Points />
    </>
  );
}
