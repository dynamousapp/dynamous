import type { Metadata } from "next";
import { Community } from "@/components/Community";

export const metadata: Metadata = { title: "Community tokens · Dynamous" };

export default function CommunityPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Community tokens</h1>
          <p className="muted">Markets anyone can open, for any token. Nobody has checked them.</p>
        </div>
      </div>
      <Community />
    </>
  );
}
