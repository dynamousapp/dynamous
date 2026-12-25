import { Portfolio } from "@/components/Portfolio";

export default function PortfolioPage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Portfolio</h1>
          <p className="muted">Your liquidity positions, their price ranges, and the fees you can claim.</p>
        </div>
      </div>
      <Portfolio />
    </>
  );
}
