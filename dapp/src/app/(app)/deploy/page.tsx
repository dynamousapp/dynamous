import type { Metadata } from "next";
import { Deploy } from "@/components/Deploy";

export const metadata: Metadata = { title: "Deploy · Dynamous", robots: { index: false } };

export default function DeployPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Deploy</h1>
          <p className="muted">Put the protocol on Robinhood Chain from your own wallet, one confirmed step at a time.</p>
        </div>
      </div>
      <Deploy />
    </>
  );
}
