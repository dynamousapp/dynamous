import type { Metadata } from "next";
import Link from "next/link";
import { CopyButton } from "@/components/CopyButton";
import { BUY_URL, DYN_TOKEN, GITHUB_URL, X_HANDLE, X_URL } from "@/components/SocialLink";
import { addresses, GOV_SYMBOL, NETWORK_NAME } from "@/lib/dex";

const EXPLORER = `https://robinhoodchain.blockscout.com/token/${DYN_TOKEN}`;

export const metadata: Metadata = {
  title: "DYN token · Dynamous",
  description: `The official Dynamous token, $DYN, is ${DYN_TOKEN} on Robinhood Chain. Check the address before you buy.`,
};

/** The project's own statement of which token is its token, for people and for tools that check. */
export default function TokenPage() {
  const locks = addresses.govToken.toLowerCase() === DYN_TOKEN.toLowerCase();
  return (
    <>
      <div className="title-row">
        <div>
          <h1>${GOV_SYMBOL} token</h1>
          <p className="muted">
            The official Dynamous token. Anything else using the name on a launchpad is not from this project: check the address
            before you buy.
          </p>
        </div>
      </div>

      <section className="card token-card">
        <div className="card-head">
          <h2>Contract address</h2>
        </div>
        <p className="token-address" data-token-address={DYN_TOKEN}>
          {DYN_TOKEN}
        </p>
        <div className="token-actions">
          <CopyButton text={DYN_TOKEN} label="Copy address" />
          <a href={BUY_URL} target="_blank" rel="noopener noreferrer" className="button small">
            Buy on Pons
          </a>
          <a href={EXPLORER} target="_blank" rel="noopener noreferrer" className="button ghost small">
            View on Blockscout
          </a>
        </div>
        <dl className="rows">
          <div>
            <dt>Name</dt>
            <dd>Dynamous ({GOV_SYMBOL})</dd>
          </div>
          <div>
            <dt>Network</dt>
            <dd>{NETWORK_NAME} · chain 4663</dd>
          </div>
          <div>
            <dt>Launched on</dt>
            <dd>
              <a href={BUY_URL} target="_blank" rel="noopener noreferrer">
                Pons launchpad
              </a>
            </dd>
          </div>
          <div>
            <dt>Website</dt>
            <dd>
              <Link href="/">dynamous.io</Link>
            </dd>
          </div>
          <div>
            <dt>X</dt>
            <dd>
              <a href={X_URL} target="_blank" rel="noopener noreferrer">
                {X_HANDLE}
              </a>
            </dd>
          </div>
          <div>
            <dt>Source and docs</dt>
            <dd>
              <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
                github.com/dynamousapp
              </a>
            </dd>
          </div>
        </dl>
        {locks ? (
          <p className="notice ok">
            This is the token you lock on the <Link href="/vote">Vote</Link> page.
          </p>
        ) : (
          <p className="notice">
            Locking on the <Link href="/vote">Vote</Link> page does not use this token yet: it reads the contract at{" "}
            <span className="mono">{addresses.govToken}</span>.
          </p>
        )}
        <p className="muted token-note">
          Nothing on this page is advice to buy.
        </p>
      </section>
    </>
  );
}
