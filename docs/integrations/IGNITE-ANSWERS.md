# Ignite × Thanos — what Ignite has confirmed, and what the wallet does about it

Two rounds of answers from the Ignite team, 2026-12-10 and 2026-12-11, with
what each one changed in this repository. Anything not listed here is still
unconfirmed and should not be treated as settled.

The specs as delivered are `IGNITE-market-data-openapi.json` (1.0.0) and
`IGNITE-trading-openapi.json` (1.2.0) in this folder.

---

## 1. CORS, and the replies that still arrive without it

**Confirmed (2026-12-10, verified against the live API the same day):**
`https://thanos.fi` and `https://devapp.thanos.fi` get
`access-control-allow-origin` with `Vary: Origin`. The preflight answers 204,
allows `authorization` and `content-type`, and allows GET, POST, DELETE and
OPTIONS. `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and
`Retry-After` are exposed. Every reply carries the headers, 401, 429, 451 and
503 included.

**Two exceptions (2026-12-11):** the 429 Ignite's proxy sends on bursts of
`GET /v1/orders`, and the short 503 while the API restarts. Both are being
fixed and will ship with their next update — the 429 with `Retry-After: 1`,
the 503 with `Retry-After: 5`, and a preflight that succeeds. **Until that
update is live, a restart can also surface as a 502.**

On the API's own 429s, `Retry-After` is in **seconds** and `RateLimit-Reset`
is a **Unix time**.

In the wallet:
- `IGNITE_BROWSER_ORIGINS` holds the two origins and compares them exactly,
  as CORS does. A page anywhere else cannot read the trading API and is told
  so plainly.
- `retryAfterSeconds` reads `Retry-After` first and falls back to
  `RateLimit-Reset`, converting it from a Unix time. Read as a duration it
  would park a screen for about fifty thousand years, so the conversion is
  the point; an implausible value is dropped rather than guessed at.
- 502, 503 and 504 are `IgniteUnavailable` with code `RESTARTING` and a
  five-second default wait, not a flat refusal.
- `classifyReachFailure` answers `busy` for a rate limit or a restart, and
  the screens say "busy — trying again" and re-ask after the wait Ignite
  named. They used to say trading was not accepting orders, one second
  before it would have worked.

## 2. The rate limit on the order list

**Confirmed:** `GET /v1/orders` allows 5 requests per second per IP, plus a
burst of 20. Users behind one IP share the limit.

In the wallet: the order list is read once after sign-in and once after each
place or cancel, so this is far under the limit. A failed read backs off
rather than retrying immediately, and the retry is bounded.

## 3. LAX

**Confirmed:**
- `chainId` and `laxTokenAddress` on a market are the right source of truth.
  LAX/USDC (chain 1) and USDC/LAX (chain 8453) are **two separate markets**.
- The same-chain rule is **LAX only**. USDC and USDT each have one balance,
  whichever chain it arrived on, and it works in every market.
- Spendable LAX comes from the market's own chain: Ethereum
  `0xbd79b7db6f70979df7f4124e161eb3586085d140` for chain 1 pairs, BNB Chain
  `0x11125e44843170467a7955d29776d63760ea4b6e` for chain 56, Base
  `0xe7645444eb4e8e04d886c7038dd0152d331d3680` for USDC/LAX. All arrive as
  `provenance=chain`, one row per chain and token, never merged.
- **Lithic LAX on Lithosphere cannot be deposited yet.** When it opens it
  will trade only on Lithosphere pairs (LITHO/LAX). Ignite asked us to wait
  for their message *rather than watching the address field*, because the
  first phase is for test accounts only.

In the wallet:
- `depositChainNote` warns, for LAX only, that it trades in Ignite's markets
  on the chain it was deposited on; `preferredDepositChain` offers the
  market's own chain first. Neither fires for USDC or USDT.
- `IGNITE_HELD_DEPOSITS` holds `9005:LAX` shut **whatever the config says**.
  This is the direct answer to the request above: a config-driven wallet
  would otherwise open the route the moment their test phase published an
  address, and send real user funds into a test phase. Only editing that
  table opens it, and the user is told it is "opening in stages".

## 4. Decimal strings

**Confirmed:** not supported today; price and size are JSON numbers.

In the wallet: `toWireNumber` refuses any price or size that does not
round-trip exactly as a JSON number, compared in fixed-18 BigInt.

## 5. Withdrawals

**Confirmed:** there is no public endpoint and **none is planned**. A
withdrawal needs the user's 2FA code and a wallet signature on Ignite's own
site, so the wallet should send users to <https://ignite.trade/withdraw>.
`withdrawalsEnabled` on a rail means only that the network is open for
withdrawals *there*.

In the wallet: `IGNITE_WITHDRAWALS_UNSUPPORTED` names the page and the 2FA
requirement. It is stated as permanent, not as unfinished.

## 6. Testing — no sandbox

**Confirmed:** there is no sandbox. The API is blocked in **Belarus, Cuba,
Iran, North Korea, Russia, Syria, Ukraine, the United Kingdom, and the
United States and its territories**. Everywhere else is allowed (full terms:
<https://ignite.trade/terms-of-use>). The `/v1/market-data` endpoints work
from anywhere.

**The test must be run by someone actually in an allowed country. VPNs and
proxies are not permitted.** The recipe Ignite gave: use **USDC**, place a
small **limit buy on LITHO/USDC well below the market price**, then cancel
it. **USDT is paused right now.**

Not done yet. Until it is, nothing in this repository claims trading works —
only that the code is ready and the CORS behaviour is verified. Ignite stays
off behind `SWAP_PROVIDER_IGNITE`, and iOS has a second build-time lock.

In the wallet: a paused or delisted market now says so on the trade panel
before an amount is typed, rather than refusing the order afterwards.

## 7. Tickers, mark price and the 24h change

**Confirmed:**
- Use `change24h` in `GET /v1/markets`. It is a percentage, and **null where
  Ignite has no 24h reference price**. Note that `/v1/markets` is
  region-checked while the tickers route is not.
- The tickers route lists **only markets with a trade in the last 24 hours**.
  The full list is `/v1/market-data/pairs`, and `markPrice` in `/v1/markets`
  gives a price for the quiet ones.

In the wallet:
- `IgniteMarket` carries `change24h` and `markPrice`. The trade panels show
  the change, coloured, and leave the row out entirely when it is null — a
  0% would read as "this did not move".
- Prices never come from `/v1/markets`, because it is region-checked and a
  price must not depend on where the user is — so `markPrice` is not
  available to the price module, whatever it would solve.
- **Superseded 2026-12-13.** The sentence that used to stand here said an
  asset with no trade in 24 hours simply has no price. That held until the
  quiet market was LAX: every dollar-quoted LAX market dropped out of the
  tickers at once, taking LAX and the eight tokens quoted against it, and
  LITHO followed an hour later — 3 priced symbols out of 12, the chain's
  own coin among the missing. Those books were still quoted on both sides
  the whole time, on the public market-data route.
  `swaps/ignite-pricing.ts` now reads the resting book of a quiet market
  when a symbol the wallet needs is absent from the tickers. A quoted mid
  never displaces a traded price, and a symbol with neither is still
  reported as "no price" rather than papered over.

---

## Still open

- No real sign-in, order or cancel has been made from an allowed location
  (§6). This is the last thing between "ready" and "works".
- Ignite will tell us when the CORS fix for the proxy 429 and restart 503 is
  live (§1), and when Lithosphere LAX deposits open to everyone (§3).
