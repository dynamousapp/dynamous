"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { getAddress, isAddress, type Abi, type Address } from "viem";
import { useConnection, usePublicClient, useReadContract } from "wagmi";
import { MarketDetail } from "@/components/MarketDetail";
import { MAX_LISTINGS, listingsAbi, listingsAddress, tokenFacts, useCommunity } from "@/lib/community";
import { sqrtPriceX96 } from "@/lib/deployer";
import { getJson } from "@/lib/chart";
import { catalogue, communityMarket, formatAmount, marketPath } from "@/lib/dex";
import { shortAddress } from "@/lib/profile";
import { useMounted } from "@/lib/useMounted";
import { useTx } from "@/lib/useTx";

const WARNING =
  "Anyone can list any token here, and nobody has checked these. A token can copy another one's name and symbol, be worthless, or be built so that it cannot be sold. Check the token's address yourself before you trade or add liquidity.";

/** Keeps the community markets loaded on every page. Shows nothing. */
export function CommunityLoader() {
  useCommunity();
  return null;
}

/** The page of one community market, by its token's address. */
export function CommunityMarket({ token }: { token: string }) {
  const { data, isLoading, isError } = useCommunity();
  if (!listingsAddress) return <p className="notice">This deployment has no community markets.</p>;
  if (isLoading) return <p className="muted">Loading market…</p>;
  if (isError) return <p className="notice bad">The community markets could not be read right now.</p>;
  const found = data?.find((entry) => entry.market.baseToken.toLowerCase() === token.toLowerCase());
  if (!found)
    return (
      <>
        <p className="notice">No community market is listed for this token.</p>
        <Link href="/community" className="button ghost small">
          Community tokens →
        </Link>
      </>
    );
  return (
    <>
      <p className="notice bad community-warning">
        <strong>Unchecked community token.</strong> Its name and symbol are whatever the token says. Token address:{" "}
        <span className="mono">{found.market.baseToken}</span>, listed by <span className="address">{shortAddress(found.lister)}</span>. {WARNING}
      </p>
      {/* The key starts the page afresh if the token's details change after a reload of the list. */}
      <MarketDetail key={found.market.id} base={found.market.baseToken} />
      <p className="community-more">
        <Link href={`/portfolio?add=${found.market.baseToken.toLowerCase()}`} className="button ghost small">
          Add liquidity to this market →
        </Link>
      </p>
    </>
  );
}

function ListForm({ onListed }: { onListed: () => void }) {
  const mounted = useMounted();
  const { isConnected } = useConnection();
  const client = usePublicClient();
  const { busy, message, run } = useTx();
  const [token, setToken] = useState("");
  const [price, setPrice] = useState("");
  const quote = catalogue[0];
  const address = isAddress(token.trim(), { strict: false }) ? getAddress(token.trim()) : undefined;

  const facts = useQuery({
    queryKey: ["token-facts", client?.chain.id, address],
    queryFn: async () => {
      const code = await client!.getCode({ address: address! });
      return { contract: !!code && code !== "0x", ...(await tokenFacts(client!, address!)) };
    },
    enabled: !!client && !!address,
    staleTime: 60_000,
  });
  const listed = useReadContract({ address: listingsAddress, abi: listingsAbi, functionName: "indexOf", args: address ? [address] : undefined, query: { enabled: !!address } });

  const value = Number(price);
  const market = address && facts.data ? communityMarket(address, facts.data.symbol, facts.data.name, facts.data.decimals) : undefined;
  // The contracts take the price as millionths of a quote token per whole token.
  const priceE6 = Number.isFinite(value) && value > 0 ? BigInt(Math.round(value * 1e6)) : 0n;

  let problem: string | undefined;
  if (token.trim() && !address) problem = "That is not a token address.";
  else if (address && quote && address.toLowerCase() === quote.quoteToken.toLowerCase()) problem = `${quote.quote} is what every market is priced in; it cannot be listed.`;
  else if (address && catalogue.some((m) => m.baseToken.toLowerCase() === address.toLowerCase())) problem = "This token already has a market in the main list.";
  else if (facts.data && !facts.data.contract) problem = "There is no token contract at this address on this network.";
  else if (facts.data && facts.data.decimals > 30) problem = "This token uses more decimals than the app can show.";
  else if (((listed.data as bigint | undefined) ?? 0n) > 0n) problem = "This token is already listed.";
  else if (price && priceE6 === 0n) problem = "Enter a starting price above zero, to at most six decimal places.";

  const ready = mounted && isConnected && !!market && !problem && priceE6 > 0n && !busy;

  async function submit() {
    if (!market || !listingsAddress) return;
    const sqrt = sqrtPriceX96(priceE6, market.baseDecimals, market.quoteDecimals, market.baseIsCurrency0);
    const done = await run("Listing…", { address: listingsAddress, abi: listingsAbi as Abi, functionName: "list", args: [market.baseToken, sqrt] }, `${market.base} is listed.`);
    if (done) {
      setToken("");
      setPrice("");
      onListed();
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>List a token</h2>
        <span className="muted small">One transaction, no approval needed</span>
      </div>
      <p className="muted">
        Opens a market for the token against {quote?.quote}. The swap fee is 0.30% while the price is calm and rises with fast price moves, up to 3%. The market starts
        empty: add liquidity from its page afterwards so it can be traded.
      </p>
      <div className="form">
        <label className="field text">
          <span className="field-top">
            <span>Token address</span>
            <span>{market && facts.data?.contract ? `${market.base} · ${market.name} · ${market.baseDecimals} decimals` : facts.isLoading ? "Reading…" : ""}</span>
          </span>
          <input value={token} placeholder="0x…" spellCheck={false} onChange={(e) => setToken(e.target.value)} />
        </label>
        <label className="field text">
          <span className="field-top">
            <span>Starting price</span>
            <span>
              {quote?.quote} for 1 {market?.base ?? "token"}
            </span>
          </span>
          <input value={price} inputMode="decimal" placeholder="0.00" onChange={(e) => setPrice(e.target.value.replace(",", "."))} />
        </label>
      </div>
      <p className="muted small note">
        The starting price only says where the empty market begins. If it is wrong, the first people to trade against real liquidity move it, at the cost of whoever
        added that liquidity at the wrong price.
      </p>
      {problem && <p className="notice bad">{problem}</p>}
      <button className="button wide" disabled={!ready} onClick={submit}>
        {busy ?? (!mounted || isConnected ? "List this token" : "Connect a wallet to list")}
      </button>
      {message && <p className={message.ok ? "notice ok" : "notice bad"}>{message.text}</p>}
    </section>
  );
}

export function Community() {
  const { data, isLoading, isError, refetch } = useCommunity();
  // Prices and volume come from the site's index, shared with the analytics page. The list works without them.
  const stats = useQuery({
    queryKey: ["analytics-overview"],
    queryFn: () => getJson<{ community?: { token: string; price?: number; volume24h: number }[] }>("/api/analytics/overview"),
    refetchInterval: 60_000,
    retry: false,
  });
  const [search, setSearch] = useState("");

  if (!listingsAddress) return <p className="notice">Community listings are not switched on for this deployment yet.</p>;

  const figures = new Map((stats.data?.community ?? []).map((entry) => [entry.token, entry]));
  const needle = search.trim().toLowerCase();
  const shown = (data ?? []).filter(
    (entry) => !needle || entry.market.base.toLowerCase().includes(needle) || entry.market.name.toLowerCase().includes(needle) || entry.market.baseToken.toLowerCase().includes(needle),
  );

  return (
    <div className="stack community">
      <p className="notice bad">{WARNING}</p>
      <ListForm onListed={() => refetch()} />

      <section className="card board">
        <div className="card-head">
          <h2>Listed tokens</h2>
          <span className="muted small">{data ? `${data.length}${data.length >= MAX_LISTINGS ? "+" : ""} listed · newest first` : ""}</span>
        </div>
        <label className="field text">
          <span className="field-top">
            <span>Find a token</span>
          </span>
          <input value={search} placeholder="Symbol, name or address" spellCheck={false} onChange={(e) => setSearch(e.target.value)} />
        </label>
        {isLoading ? (
          <p className="muted">Loading…</p>
        ) : isError ? (
          <p className="notice bad">The list could not be read right now.</p>
        ) : (
          <table className="board-table">
            <thead>
              <tr>
                <th>Token</th>
                <th>Address</th>
                <th className="num">Price</th>
                <th className="num wide-only">Volume, 24 h</th>
                <th className="wide-only">Listed by</th>
                <th className="num wide-only">Listed</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map(({ market, lister, listedAt }) => (
                <tr key={market.baseToken}>
                  <td>
                    <strong>{market.base}</strong> <span className="muted small">{market.name}</span>
                  </td>
                  <td className="address" title={market.baseToken}>
                    {shortAddress(market.baseToken as Address)}
                  </td>
                  <td className="num">{formatAmount(figures.get(market.baseToken.toLowerCase())?.price)}</td>
                  <td className="num wide-only">{figures.has(market.baseToken.toLowerCase()) ? formatAmount(figures.get(market.baseToken.toLowerCase())!.volume24h, 2) : "–"}</td>
                  <td className="address wide-only">{shortAddress(lister)}</td>
                  <td className="num wide-only">{new Date(listedAt * 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</td>
                  <td className="num">
                    <Link href={marketPath(market)} className="button ghost small">
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={7} className="muted">
                    {data?.length ? "No listed token matches." : "No token has been listed yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
