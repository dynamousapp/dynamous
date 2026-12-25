import { Vote } from "@/components/Vote";

export default function VotePage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Vote</h1>
          <p className="muted">
            Lock tokens for voting power, back the markets you choose each epoch, and earn their fees and incentives.
          </p>
        </div>
      </div>
      <Vote />
    </>
  );
}
