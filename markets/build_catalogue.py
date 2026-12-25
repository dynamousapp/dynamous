#!/usr/bin/env python3
"""Builds markets/robinhood-4663.json from a public archive of Robinhood Chain's token registry.

The archive is a third party's copy of https://docs.robinhood.com/chain/contracts. Nothing here is
trusted on its own: script/ConfigureMarkets.s.sol checks every address on-chain before using it.

Usage: python3 markets/build_catalogue.py [path-or-url-of-16-token-contracts.md]
"""
import datetime
import json
import re
import sys
import urllib.request

SOURCE = "https://raw.githubusercontent.com/imDev2023/robinhood-chain-resources/main/robinhood-chain/16-token-contracts.md"
QUOTE = "USDG"
# Funds that hold a commodity, then other funds. Everything else in the registry is a stock.
COMMODITY_WORDS = ("gold", "silver", "platinum", "palladium", "oil", "natural gas", "commodity", "copper", "uranium")
FUND_WORDS = ("etf", "ishares", "spdr", "vanguard", "invesco", "fund", "trust")
# Tokens you add yourself (community tokens have no official registry). Same fields as a market.
COMMUNITY = "markets/community.json"
ZERO = "0x" + "0" * 40

source = sys.argv[1] if len(sys.argv) > 1 else SOURCE
text = urllib.request.urlopen(source).read().decode() if source.startswith("http") else open(source).read()

address = re.compile(r"^0x[0-9a-fA-F]{40}$")
base, markets = {}, []
for line in text.splitlines():
    cells = [c.strip().strip("`") for c in line.strip().strip("|").split("|")]
    if len(cells) == 3 and address.match(cells[1]):
        base[cells[0]] = cells[1]
    elif len(cells) == 6 and address.match(cells[2]):
        symbol, name, token, _, _, feed = cells
        name = name.replace("• Robinhood Token", "").strip().rstrip(",")
        lower = name.lower()
        has = lambda words: any(re.search(rf"\b{re.escape(word)}\b", lower) for word in words)
        if has(COMMODITY_WORDS):
            category = "commodity"
        elif has(FUND_WORDS):
            category = "etf"
        else:
            category = "stock"
        markets.append({
            "addr": token,
            "category": category,
            "feed": feed if address.match(feed) else ZERO,
            "name": name,
            "priceE6": 0,
            "symbol": symbol,
        })

for symbol, token in base.items():
    if symbol != QUOTE:
        markets.append({"addr": token, "category": "crypto", "feed": ZERO, "name": symbol, "priceE6": 0, "symbol": symbol})

try:
    for extra in json.load(open(COMMUNITY))["tokens"]:
        if not address.match(extra["addr"]):
            raise SystemExit(f"bad address for {extra['symbol']} in {COMMUNITY}")
        markets.append({
            "addr": extra["addr"],
            "category": extra.get("category", "community"),
            "feed": extra.get("feed", ZERO),
            "name": extra.get("name", extra["symbol"]),
            "priceE6": int(extra.get("priceE6", 0)),
            "symbol": extra["symbol"],
        })
except FileNotFoundError:
    pass

seen = set()
for m in markets:
    if m["addr"].lower() in seen:
        raise SystemExit(f"{m['symbol']} is listed twice")
    seen.add(m["addr"].lower())

markets.sort(key=lambda m: (m["category"], m["symbol"]))
catalogue = {
    "chainId": 4663,
    "markets": markets,
    "quote": base[QUOTE],
    "quoteSymbol": QUOTE,
    "retrieved": datetime.date.today().isoformat(),
    "source": SOURCE,
}
json.dump(catalogue, open("markets/robinhood-4663.json", "w"), indent=2)
count = {}
for m in markets:
    count[m["category"]] = count.get(m["category"], 0) + 1
print(len(markets), "markets:", count, "| with a price feed:", sum(m["feed"] != ZERO for m in markets))
print("commodities:", [m["symbol"] for m in markets if m["category"] == "commodity"])
print("funds:", [m["symbol"] for m in markets if m["category"] == "etf"])
