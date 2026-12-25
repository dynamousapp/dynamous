/** The project's account on X. */
export const X_URL = "https://x.com/DynamousApp";
export const X_HANDLE = "@DynamousApp";

/** A link to the project's X account: the X mark, with the handle beside it when `label` is set. */
export function SocialLink({ label = false, className }: { label?: boolean; className?: string }) {
  return (
    <a href={X_URL} target="_blank" rel="noopener noreferrer" className={className ? `social-link ${className}` : "social-link"} aria-label={`Dynamous on X (${X_HANDLE})`} title={`Dynamous on X (${X_HANDLE})`}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
      </svg>
      {label && <span>{X_HANDLE}</span>}
    </a>
  );
}

/** The DYN token the project launched, on Robinhood Chain. */
export const DYN_TOKEN = "0xcd4f4ff65bd67407de3d428b8d91761ad9fcff41";

/** Where the DYN token is sold: its page on the Pons launchpad. */
export const BUY_URL = `https://ponsfamily.com/launchpad/${DYN_TOKEN}`;

/** A button that opens the launchpad page where DYN is sold. */
export function BuyLink({ className }: { className?: string }) {
  return (
    <a href={BUY_URL} target="_blank" rel="noopener noreferrer" className={className ? `buy-link ${className}` : "buy-link"} title="Buy $DYN on the Pons launchpad (opens a new tab)">
      Buy $DYN
    </a>
  );
}
