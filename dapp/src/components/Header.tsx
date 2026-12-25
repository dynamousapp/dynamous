"use client";

import { Particles } from "./Particles";
import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useConnect, useConnection, useConnectors, useDisconnect } from "wagmi";
import { useMounted } from "@/lib/useMounted";
import { ModeToggle } from "./ModeToggle";
import { SideNav } from "./SideNav";
import { NETWORK_NAME } from "@/lib/dex";
import { shortAddress } from "@/lib/profile";
import { BuyLink, SocialLink } from "@/components/SocialLink";
import { useProfile } from "@/lib/useProfile";
import { Avatar } from "./Avatar";

const CONNECTOR_LABEL: Record<string, string> = {
  mock: "Local test account",
  injected: "Browser wallet",
};

const DEV_SESSION = "dex-dev-session";

/** One button per way to connect. Shared by the header and the pages that need a wallet. */
export function ConnectButtons({ className = "button ghost" }: { className?: string }) {
  const { connect, isPending } = useConnect();
  const connectors = useConnectors();
  return (
    <>
      {connectors.map((connector) => (
        <button
          key={connector.uid}
          className={className}
          disabled={isPending}
          onClick={() => {
            if (connector.type === "mock") localStorage.setItem(DEV_SESSION, "1");
            connect({ connector });
          }}
        >
          {CONNECTOR_LABEL[connector.type] ?? connector.name} <span aria-hidden>→</span>
        </button>
      ))}
    </>
  );
}

function Wallet() {
  const mounted = useMounted();
  const { profile } = useProfile();
  const connection = useConnection();
  const address = connection.address;
  const isConnected = mounted && connection.isConnected;
  const { connect } = useConnect();
  const { disconnect } = useDisconnect();
  const connectors = useConnectors();

  // The test-account connector does not persist its session, so reconnect after a reload.
  useEffect(() => {
    if (connection.isConnected || localStorage.getItem(DEV_SESSION) !== "1") return;
    const dev = connectors.find((c) => c.type === "mock");
    if (dev) connect({ connector: dev });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (isConnected && address) {
    return (
      <div className="corner top right wallet">
        <Link href="/profile" className="corner-strong profile-link" title="Profile settings">
          <Avatar address={address} name={profile.name} accent={profile.accent} size={20} />
          <span className={profile.name ? undefined : "address"}>{profile.name || shortAddress(address)}</span>
        </Link>
        <span>
          {profile.name ? (
            <>
              <span className="address">{shortAddress(address)}</span>
              {" · "}
            </>
          ) : null}
          {NETWORK_NAME}
        </span>
        <button
          className="text-button"
          onClick={() => {
            localStorage.removeItem(DEV_SESSION);
            disconnect();
          }}
        >
          Disconnect
        </button>
      </div>
    );
  }

  return (
    <div className="corner top right wallet">
      <span className="corner-strong">Connect a wallet</span>
      <ConnectButtons className="text-button" />
    </div>
  );
}

/** The app's frame: the same corners and page navigation as the landing page. */
export function Header() {
  const pathname = usePathname();
  return (
    <div className="frame">
      <div className="frame-bg" aria-hidden />
      <header className="frame-top">
        <div className="corner top left">
          <Link href="/" className="corner-strong brand">
            <Particles shape={{ kind: "mark" }} count={900} interactive={false} className="brand-mark" />
            Dynamous
          </Link>
          <span>Dynamic-fee exchange</span>
        </div>
        <Wallet />
      </header>
      <SideNav active={`/${pathname.split("/")[1]}`} />
      <div className="corner bottom left frame-mode">
        <ModeToggle />
        <SocialLink />
        <BuyLink className="button small" />
      </div>
    </div>
  );
}
