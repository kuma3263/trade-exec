# trade-exec

Copies the paper trader's trades onto real exchange sub-accounts, one sub-account per trader you
follow. The paper engine (its owner's localLambdas) decides every trade and sends each copy of this
service a signed snapshot of every trader's book; your copy moves your sub-accounts to match. You
run your own copy, on your own machine, with your own exchange keys. Nobody else holds your keys,
and the engine can't move money out of your account: it can only tell your copy what the books
look like.

**No warranty, and not advice.** This is free software under the MIT licence ([LICENSE](LICENSE)),
provided as is, with no warranty of any kind. Nothing here, in the engine's trades or from its owner
is financial advice. Futures trading with leverage can lose some or all of what you put in, and a
stop can fill worse than its price, an exchange can go down, and software has bugs. You run your copy
with your own keys and your own money, at your own risk, and whether you may use an exchange from
where you live is for you to check.

- **Your choices**: which traders to follow (any of the ones the engine follows: [The traders and
  their keys](#the-traders-and-their-keys)), and for each one
  his strategy: `one-r-and-out` or `copy-him` ([The strategies](#the-strategies)). They go in
  `config.json`; `.env` holds only your exchange keys.
- **Your setup**: a computer that is always on (at home, or an AWS Lightsail server), an IP address
  that never changes, an HTTPS address the engine can reach, and one exchange sub-account per trader.
  `pnpm ready` checks all of it before you send the engine's owner your line.
- **Exchanges**: BloFin, or Bybit once its client has passed the exchange suite on Bybit itself
  ([Exchanges](#exchanges)). Another can be added (AGENTS.md, "Adding an exchange").
- **Two rules it never breaks**: no order that could open a position goes to the exchange without
  its stop-loss attached, and every order is a limit order. Only the stop-loss itself runs at the
  market when it triggers.

**Set up with an AI agent**: open a coding agent (Claude Code, Codex, Cursor…) in this folder and
ask it to set up your copy. It follows `docs/agent-setup.md`: it asks what it needs, runs the copy
in dry mode (no keys, no money), gives it an HTTPS address, checks everything with `pnpm ready`, and
ends with the one line you send the engine's owner. It never asks for your exchange keys: you type those into `.env` yourself.
AI agents: read `AGENTS.md` first.

## Contents

1. [The strategies](#the-strategies)
2. [Exchanges](#exchanges)
3. [What you need](#what-you-need)
4. [Keys and secrets](#keys-and-secrets)
5. [The traders and their keys](#the-traders-and-their-keys)
6. [A stable address for your keys](#a-stable-address-for-your-keys)
7. [Set up on a home computer](#set-up-on-a-home-computer)
8. [Set up on AWS Lightsail](#set-up-on-aws-lightsail)
9. [Connect to the engine](#connect-to-the-engine)
10. [Before real money](#before-real-money)
11. [Settings](#settings)
12. [Commands and API](#commands-and-api)
13. [When it won't start](#when-it-wont-start)
14. [Licence](#licence)

## The strategies

The engine runs both on every trader's calls; your copy picks, for each trader, which of his books
to follow (his `"strategy"` in `config.json`). Both enter, size and stop the same way. They differ
in how they take profit.

| `"strategy"` | What it does |
| --- | --- |
| `one-r-and-out` | **All out at 1R.** One take-profit for the whole position at the entry plus the stop's distance (risk 1 to make 1). Before then it still follows the trader's closes, partial closes and stop moves, and his last target closes it first when that is nearer than 1R. The take-profit rests on the exchange the whole time. |
| `copy-him` | **Copy the trader exactly.** The position is split over his targets, and it follows his closes, partial closes and stop moves. After his first take-profit the stop moves to breakeven (the fill, plus 0.12% for fees). His last target rests on the exchange. His earlier targets are taken when the engine's book takes them: your copy starts closing that share with a limit order 1 to 2 minutes after the price got there (the engine works on closed one-minute bars), at the price then. |

Each trader has his own: one copy can follow raizel at 1R and ryukxbt exactly. A trader's
sub-account follows one strategy; to follow one trader both ways, give each way its own copy and
sub-account (a sub-account belongs to one copy only).

**Timing**: the engine sends a trader's call and his later steps (a close, a part taken, a stop
moved closer) as soon as it has decided them, a minute or two before its own paper book applies
them, so your copy acts on them at about the time he posted. A limit entry that fills on your
sub-account before the engine's own gets its take-profit at once (the one its strategy rests).
His close is a limit that joins the order book first (the maker fee) and crosses the spread only
if it hasn't filled after `closeJoinSeconds`; a close by the engine's stop crosses at once.

**Sizes**: your copy works out each entry's size itself, from your sub-account and the trade the
engine sends: its entry (or the engine's price, for an entry at the market), its stop, and the
trader's risk in R. A full-size trade of his (his 1R) risks your `riskPercent` of the sub-account's
equity at its stop, fees and the stop's slippage included (it allows the exchanges' standard fees,
0.02% maker and 0.06% taker, and a stop filling 0.05% past its price on BTC and ETH, 0.15% on other
coins). When he says "risking 0.5R", it risks half of that. The engine's own position sizes and
balance play no part in it. After the entry, his partial closes are taken as the
same share of what your copy entered. An order under the exchange's minimum size is not placed (the
copy reports it).

**Your risk per trade** (`"riskPercent"` on each trader, required): the % of his sub-account a
full-size trade of his risks at its stop, above 0 and at most 30. On a 300 USDT sub-account:

| `riskPercent` | A full-size trade risks | His "risking 0.5R" risks |
| --- | --- | --- |
| 1 | about 3 USDT | about 1.50 USDT |
| 3 | about 9 USDT | about 4.50 USDT |
| 10 | about 30 USDT | about 15 USDT |

His R only lowers it: a call he says nothing about, or one he calls more than 1R, is a full-size
trade. An entry worked at a worse price than the engine's never risks more than it was sized for. The
stop-loss and leverage are the engine's: a higher percentage means a bigger position and more margin,
not a looser stop. Each open trade risks its own share, so three full-size trades open at once at 3%
risk 9% of the sub-account together.

No entry uses more than `maxMarginShare` (half) of the sub-account as margin, nor more than it has
available (positions and resting entries hold some). An entry over that is made smaller to fit, and
risks less than it was sized for; one where not even the exchange's smallest size fits is not placed.
The margin an entry needs is about `riskPercent` ÷ (the stop's distance × the leverage) of the
sub-account: at 3% with a stop 2% away at 5x leverage, 30%; at 10%, all of it, so it goes in at half
its size. The higher the percentage, the more trades are made smaller this way: raising
`maxMarginShare` (at most 1) lets them in whole, and leaves less for the next trade.

## Exchanges

`"exchange"` in `config.json` picks one for the whole copy. Every exchange here keeps the two rules
on its own servers: an entry's stop-loss is attached to the order and protects whatever part of it
fills, and the stop can be moved on a resting entry without cancelling it. MEXC protects only an
order that has filled whole, so there every entry is fill-or-kill instead (below). Exchanges that
can't do one or the other are not offered, whatever their size.

| `"exchange"` | Demo | Key parts | Notes |
| --- | --- | --- | --- |
| `blofin` (default) | Yes | key, secret, passphrase | |
| `bybit` | Yes (Bybit's demo trading) | key, secret | Its client must pass the exchange suite on Bybit's demo first (below). A Unified Trading Account on Bybit's global site (bybit.com). Accounts on Bybit's regional sites (EU, Turkey, Kazakhstan, Georgia, UAE, Indonesia, Japan, Hong Kong) can't use it, and Bybit refuses connections from the US. Isolated margin is set for the whole sub-account. Bybit limits how many sub-accounts an account may open: check yours before you choose traders. |
| `mexc` | No | key, secret | Live only: MEXC has no demo for its futures API, so its client must pass the exchange suite on live first (real fees; below). MEXC's futures API is open only to accounts that passed its KYC, and its terms exclude several countries, the United States and Canada among them. Entries are fill-or-kill (below). |

**Only BloFin's client has traded beside the engine.** The engine's owner has run it on BloFin's
demo since 2026-12-10, and those two weeks shaped it: BloFin cancels a post-only order that would
take liquidity instead of refusing it, its ticker can lag its order book, and it lists a new order
about a second late. On 2026-12-17 it passed every step of the exchange suite below on BloFin's demo,
after fixes for the two things its first run found wrong: BloFin refuses an order id already used with
another code than the client knew, and its fills don't carry our order id. Every other client has so far run only against a simulation of its exchange,
written from the exchange's documents. So a copy on any other exchange won't start, in demo or live,
until that exchange's client has passed the **exchange suite** on the exchange itself, on your
machine. With `"mode": "demo"` and one trader's demo key in `.env`:

```bash
systemctl --user stop trade-exec        # if it runs: the suite can't run beside it
pnpm conformance -- --trader raizel --yes
systemctl --user start trade-exec
```

It takes 2 to 10 minutes on that one sub-account (most of it waiting for the price to reach a
stop-loss) and costs a few taker fees in demo money. Its 19
steps place, move and cancel orders far from the price; check that a made-up key is refused and
that a post-only order is handled as the service expects; buy and sell the smallest size, closed
once by a limit and once by the position's own stop-loss, which it waits for the price to reach (up
to 8 minutes: in a very quiet market, run it again later); and leave the instrument as they found
it. Every step must pass. The pass is recorded in `~/.local/state/trade-exec/proofs.json`, for this
client's code and this version of the suite: an update that changes the client, or a suite that asks
more, needs a new pass (`pnpm check` says so). One thing no demo can show is an entry that fills only
in part (the exchange decides that), so the copy checks every position for its stop-loss every 10
seconds and puts one on any that has none.

**MEXC: entries are fill-or-kill.** MEXC's help pages say an order's attached stop-loss takes effect
only once the whole order has filled, so a part filled would sit with no stop. So on MEXC no entry
ever rests on the book: each pass (every 10 s) your copy sends a fill-or-kill limit, with its
stop-loss attached, only when the book is at the price. It fills whole at once, its stop on the
position from that fill, or is cancelled with nothing filled and tried again on the next pass.
What that changes:

- **His limit entries** wait in your copy, not on MEXC, and go when the ask (for a long) reaches his
  price, never past it. A price that touches his for less than 10 s can be missed. If the engine's
  paper position fills first, your copy enters at the book for up to a minute, at most 0.2% past his
  price (`entryChaseSeconds`, `entryChaseMax`).
- **Every entry pays the taker fee** (it takes liquidity), where elsewhere most entries pay the maker
  fee.
- **Entries at the market** go at the best price on the book, sized at that price, so a worse price
  than the engine's buys fewer contracts, as on every exchange. A size the best price doesn't hold is
  cancelled whole and tried again.
- Closes and take-profits are the same as on every exchange: reduce-only limits.
- MEXC's futures API says nothing about a key (which account, which IP addresses, expiry), so
  `pnpm check` can't check those: make each trader's key in his own sub-account, Read and Trade
  only, bound to your address, and run `pnpm verify -- --yes --live` to prove each one can trade.

MEXC's client passed its suite on live on the engine owner's machine on 2026-12-17; the first two runs
found MEXC's 5 USDT minimum order and that a close in one-way mode is sent as side 1 or 3 with
`reduceOnly`, both fixed. Your machine still needs its own pass. MEXC takes no order worth under 5 USDT,
so a trade sized smaller than that (a small balance, a low `riskPercent`, a wide stop) is refused and
said in the engine's trade-exec channel.

MEXC's exchange suite has 15 steps instead of 19: the steps of a resting entry (it rests, its stop
moves, it is cancelled, a post-only one that would take, one at the bid) become one, a fill-or-kill
entry under the price that must come back cancelled with nothing filled. On live it costs a few taker
fees in real money on the smallest size. Run it only once your MEXC sub-accounts and keys are set up
and your country is one MEXC serves:

```bash
systemctl --user stop trade-exec
pnpm conformance -- --trader raizel --yes --live
systemctl --user start trade-exec
```

Written but **not offered yet** (not in the list a copy can choose from):

- **Bitget**: its help pages say an entry's stop-loss starts only once the whole order has filled,
  so a partly filled entry would be unprotected. Offered only once a test on Bitget's demo shows
  otherwise, or once its client sends fill-or-kill entries as MEXC's does.
- **KuCoin** (its Unified Trading Account): no demo, so the first test costs real fees, and its API
  is open to VIP1 accounts and above only.

Checked and **not usable** under the two rules: Binance, OKX, Gate, BingX, Phemex, Hyperliquid
(no stop attached to an order, no way to move it, or a whole-position stop only through an
"algo order" endpoint this service never calls). BitMEX has closed.

**Countries**: no exchange here serves the United States, and none serves Ontario or UK retail
derivatives. Most exclude all of Canada, BloFin's and MEXC's own terms included. Each exchange's terms decide
whether you may use it where you live, not where your copy runs. Check them before you put money in.

## What you need

- **A computer that is always on**, with Node.js 22 or newer (24, the current LTS, recommended) and
  git. A position
  the engine opened while your copy was off is not chased: your copy enters a position only within
  5 minutes of the engine opening it. Limit entries still waiting to fill are placed when it is
  back, and positions it already holds keep their stop-loss on the exchange while it is off.
- **An IP address that never changes**: each exchange key is bound to the addresses that may use it,
  and refused from any other. AWS Lightsail gives you a static one; at home it takes a little care
  ([A stable address for your keys](#a-stable-address-for-your-keys)).
- **An HTTPS address** the engine can send to, such as `https://exec.example.com`. Without a domain
  of your own, Tailscale Funnel gives a home machine one for free (step 3 below). Not needed when
  your copy runs on the engine's own machine.
- **One sub-account per trader** on the exchange, each with its own funds and its own API key. The
  copy does not start unless every trader you name has one (`pnpm check` says what is missing).
- **The traders' names**, exactly as the engine writes them: [The traders and their
  keys](#the-traders-and-their-keys) lists them with their key names. The engine's public key
  (`enginePublicKey`, not a secret) is already in `config.example.json`.
- **Where you live**: check the exchange's terms for your country ([Exchanges](#exchanges)).
  Running the copy on a server in another country does not change whose account it is.

## Keys and secrets

Your exchange keys can trade your money. Treat them like passwords:

- **One key per sub-account**, belonging to that sub-account, not to the main account (on live the
  copy refuses a main-account key). On demo, a demo main account's key is taken for one trader, with a
  warning, since an exchange's demo may have no sub-accounts.
- **Permissions: Read and Trade only.** Never Transfer, never Withdraw. Then even a leaked key can't
  move money out of the account.
- **Bind each key to the address your copy sends from**, and only that one ([A stable address for
  your keys](#a-stable-address-for-your-keys)). On live, the copy refuses a key bound to no address.
- **Type the keys straight into `.env` on the machine**, in a text editor, from your password
  manager. Never paste them into a chat, an email, an issue or an AI assistant. AI agents working on
  this repo are told never to open `.env`; if one asks you for a key, say no.
- **`.env` stays private**: `chmod 600 .env`, never committed (git ignores it), never copied to a
  cloud drive. The state file (`~/.local/state/trade-exec/`) holds no secrets, and is private too.
- **If a key may have leaked**, delete it on the exchange first, then make a new one, put it in
  `.env` and restart the copy.
- The engine's public key is not a secret (it goes in `config.json`). The engine's private key never
  leaves its owner's machine, so nobody else can send your copy a snapshot it would take.
- **`.env` holds the keys and nothing else.** Every other setting is in `config.json`, and a copy
  with an old setting (`EXEC_…`) left in `.env` won't start until it is moved there.

The key names in `.env` (every trader's are under [The traders and their
keys](#the-traders-and-their-keys), and in `.env.example`): `<EXCHANGE>_<MODE>_<TRADER>_API_<PART>`,
EXCHANGE `BLOFIN`, `BYBIT` or `MEXC`, MODE `LIVE` or `DEMO` (MEXC: `LIVE` only), the trader's name in capitals with `-` written
as `_`, and one line per part of the exchange's key ([Exchanges](#exchanges)). For `trader-phantom`
on live:

```dotenv
# BloFin: key, secret and passphrase
BLOFIN_LIVE_TRADER_PHANTOM_API_KEY=
BLOFIN_LIVE_TRADER_PHANTOM_API_SECRET=
BLOFIN_LIVE_TRADER_PHANTOM_API_PASSPHRASE=
# Bybit: key and secret
BYBIT_LIVE_TRADER_PHANTOM_API_KEY=
BYBIT_LIVE_TRADER_PHANTOM_API_SECRET=
# MEXC: key and secret
MEXC_LIVE_TRADER_PHANTOM_API_KEY=
MEXC_LIVE_TRADER_PHANTOM_API_SECRET=
```

Each exchange's demo trading has keys of its own, made in its demo mode, for `"mode": "demo"`.

- **BloFin**: permissions Read and Trade, never Transfer. BloFin's API doesn't say whether Transfer
  is ticked, so neither `pnpm check` nor `pnpm verify` can catch it: check it yourself when you make
  the key. A key bound to no IP expires after 90 days.
- **Bybit**: a system-generated (HMAC) key, Read-Write, with only contract trading (orders and
  positions) ticked: no Transfer, no Withdraw, no sub-account management. Bound to an IP it never
  expires; bound to none it expires after three months, and the copy refuses it on live.
- **MEXC**: a key made in the trader's sub-account, futures Read and Trade only (no Withdraw), bound
  to your address. MEXC opens futures trading through the API only to accounts that passed its KYC
  and asked for it. Its futures API can't tell the copy anything about the key, so check every one of
  these yourself when you make it.

## The traders and their keys

The traders the engine follows (on 17 Dec 2026), and the `.env` lines for each one's key on BloFin.
Write the name in `config.json` exactly as in the first column, and put each trader's key, made in
**his own sub-account**, on the lines with his name. `.env.example` has every line below.

| `name` in `config.json` | His demo key in `.env` (`"mode": "demo"`) | His live key in `.env` (`"mode": "live"`) |
| --- | --- | --- |
| `raizel` | `BLOFIN_DEMO_RAIZEL_API_KEY`<br>`BLOFIN_DEMO_RAIZEL_API_SECRET`<br>`BLOFIN_DEMO_RAIZEL_API_PASSPHRASE` | `BLOFIN_LIVE_RAIZEL_API_KEY`<br>`BLOFIN_LIVE_RAIZEL_API_SECRET`<br>`BLOFIN_LIVE_RAIZEL_API_PASSPHRASE` |
| `ryukxbt` | `BLOFIN_DEMO_RYUKXBT_API_KEY`<br>`BLOFIN_DEMO_RYUKXBT_API_SECRET`<br>`BLOFIN_DEMO_RYUKXBT_API_PASSPHRASE` | `BLOFIN_LIVE_RYUKXBT_API_KEY`<br>`BLOFIN_LIVE_RYUKXBT_API_SECRET`<br>`BLOFIN_LIVE_RYUKXBT_API_PASSPHRASE` |
| `trader-phantom` | `BLOFIN_DEMO_TRADER_PHANTOM_API_KEY`<br>`BLOFIN_DEMO_TRADER_PHANTOM_API_SECRET`<br>`BLOFIN_DEMO_TRADER_PHANTOM_API_PASSPHRASE` | `BLOFIN_LIVE_TRADER_PHANTOM_API_KEY`<br>`BLOFIN_LIVE_TRADER_PHANTOM_API_SECRET`<br>`BLOFIN_LIVE_TRADER_PHANTOM_API_PASSPHRASE` |
| `shinnigami` | `BLOFIN_DEMO_SHINNIGAMI_API_KEY`<br>`BLOFIN_DEMO_SHINNIGAMI_API_SECRET`<br>`BLOFIN_DEMO_SHINNIGAMI_API_PASSPHRASE` | `BLOFIN_LIVE_SHINNIGAMI_API_KEY`<br>`BLOFIN_LIVE_SHINNIGAMI_API_SECRET`<br>`BLOFIN_LIVE_SHINNIGAMI_API_PASSPHRASE` |
| `trader-gauls` | `BLOFIN_DEMO_TRADER_GAULS_API_KEY`<br>`BLOFIN_DEMO_TRADER_GAULS_API_SECRET`<br>`BLOFIN_DEMO_TRADER_GAULS_API_PASSPHRASE` | `BLOFIN_LIVE_TRADER_GAULS_API_KEY`<br>`BLOFIN_LIVE_TRADER_GAULS_API_SECRET`<br>`BLOFIN_LIVE_TRADER_GAULS_API_PASSPHRASE` |
| `nurse-neil` | `BLOFIN_DEMO_NURSE_NEIL_API_KEY`<br>`BLOFIN_DEMO_NURSE_NEIL_API_SECRET`<br>`BLOFIN_DEMO_NURSE_NEIL_API_PASSPHRASE` | `BLOFIN_LIVE_NURSE_NEIL_API_KEY`<br>`BLOFIN_LIVE_NURSE_NEIL_API_SECRET`<br>`BLOFIN_LIVE_NURSE_NEIL_API_PASSPHRASE` |
| `cbs` | `BLOFIN_DEMO_CBS_API_KEY`<br>`BLOFIN_DEMO_CBS_API_SECRET`<br>`BLOFIN_DEMO_CBS_API_PASSPHRASE` | `BLOFIN_LIVE_CBS_API_KEY`<br>`BLOFIN_LIVE_CBS_API_SECRET`<br>`BLOFIN_LIVE_CBS_API_PASSPHRASE` |
| `onepiecexbt` | `BLOFIN_DEMO_ONEPIECEXBT_API_KEY`<br>`BLOFIN_DEMO_ONEPIECEXBT_API_SECRET`<br>`BLOFIN_DEMO_ONEPIECEXBT_API_PASSPHRASE` | `BLOFIN_LIVE_ONEPIECEXBT_API_KEY`<br>`BLOFIN_LIVE_ONEPIECEXBT_API_SECRET`<br>`BLOFIN_LIVE_ONEPIECEXBT_API_PASSPHRASE` |
| `joelxbt` | `BLOFIN_DEMO_JOELXBT_API_KEY`<br>`BLOFIN_DEMO_JOELXBT_API_SECRET`<br>`BLOFIN_DEMO_JOELXBT_API_PASSPHRASE` | `BLOFIN_LIVE_JOELXBT_API_KEY`<br>`BLOFIN_LIVE_JOELXBT_API_SECRET`<br>`BLOFIN_LIVE_JOELXBT_API_PASSPHRASE` |

- **On Bybit**: the same names starting with `BYBIT` instead of `BLOFIN`, and no `_API_PASSPHRASE`
  line (`BYBIT_DEMO_RAIZEL_API_KEY`, `BYBIT_DEMO_RAIZEL_API_SECRET`).
- **One sub-account per trader, named after him** (`raizel`, `ryukxbt`, …), so you can tell them
  apart, and each key made while logged in to that one. A key from another trader's sub-account on
  his lines would put his trades in the wrong account: `pnpm check` refuses two traders on one
  account, but it can't know which sub-account you meant for whom.
- **`pnpm keys`** prints the lines your `config.json` needs, for its exchange and mode, and whether
  each is set (never a value); `pnpm keys -- --live` the live ones, `pnpm keys -- --trader joelxbt`
  any trader's.
- **The engine's owner may add or drop a trader.** After its first snapshot your copy's log names
  every trader the engine runs, and a trader in your `config.json` that it doesn't follow (a misspelt
  name, or one it dropped) is an error event ([Connect to the engine](#connect-to-the-engine)). Ask
  the engine's owner if one you want isn't in the table.

## A stable address for your keys

Each key is bound to the IP addresses that may use it, and the exchange refuses it from any other. A
key refused while the copy runs stops that trader's copying until the copy is restarted, so the
address your copy sends from must never change. `pnpm ready` shows which address that is and whether
it will stay.

**On a server** (AWS Lightsail, or any VPS): attach a static IP (Lightsail: Networking → Create
static IP), bind each key to it, and set `"ipFamily": "ipv4"` in `config.json`. It stays as long as
it is attached.

**At home, over IPv6** (the default, `"ipFamily": "ipv6"`). A home machine usually has several IPv6
addresses at once, and `curl -6 https://ifconfig.me` shows only whichever it picked this time. List
them:

```bash
ip -6 addr show scope global
```

| Kind | How it shows | Bind a key to it? |
| --- | --- | --- |
| Temporary (privacy) | `temporary` | Never: a new one every day or so. Many systems (Ubuntu's desktop, macOS) send from these by default |
| From your router's DHCPv6 server | `/128` | No: the router can hand out another when it restarts (it did to the engine owner's copy on 2026-12-15, and the key was refused) |
| Stable | `/64`, not `temporary` | Yes |

Bind each key to the stable one, and put it in `config.json` as `"sourceAddress"`, so every request
leaves from it whatever the machine would pick. It changes only if your internet provider gives your
network a new prefix, which some do now and then: the copy then won't start, and names the addresses
the machine has. Bind the keys to the new stable one, update `sourceAddress`, and restart.

**At home, over IPv4** (`"ipFamily": "ipv4"`): the exchange sees your router's public address
(`curl -4 https://ifconfig.me`), which most home plans change now and then. Use it only if your
provider gives you a static IPv4 address. If your router's own internet address starts with 100.64
to 100.127, your provider shares one address among many customers (carrier-grade NAT): use IPv6.

**What changes it behind your back**: a VPN on the machine, or a Tailscale exit node (Tailscale itself
and Funnel are fine).

## Set up on a home computer

Linux. (On macOS, run `pnpm start` in a terminal you keep open, or as a launchd job.)

**1. The code and its packages**

```bash
git clone <the repository URL the engine's owner gives you> ~/trade-exec
cd ~/trade-exec
npm install -g pnpm
pnpm install --frozen-lockfile
pnpm test
```

(`sudo npm install -g pnpm` when Node came from your system's packages.)

**2. The settings and the keys**

```bash
cp config.example.json config.json
cp .env.example .env
chmod 600 .env
```

Open `config.json` in an editor and set your copy's `name` (letters, digits, `.`, `_`, `-`),
`"mode": "demo"` to begin with (or `"dry"`, which needs no keys, to connect to the engine first),
and your `traders`, each with his strategy ([Settings](#settings)). `enginePublicKey` is already
the engine's:

```json
"traders": [
  { "name": "raizel", "strategy": "one-r-and-out", "riskPercent": 1 },
  { "name": "ryukxbt", "strategy": "copy-him", "riskPercent": 3 }
]
```

`riskPercent` is required for each trader: the % of his sub-account a full-size trade of his risks at
its stop ([Your risk per trade](#the-strategies)).

Then open `.env` and put in each of those traders' demo keys ([Keys and
secrets](#keys-and-secrets)). Check it:

```bash
pnpm check
```

It names every problem at once (a missing key, a read-only key, a main-account key, two traders on
one sub-account, a sub-account in the wrong mode) and never shows a key. When the only problem left
is the mode, set each sub-account to one-way positions with isolated margin (while it holds
nothing), and check again:

```bash
pnpm setup-accounts -- --yes
pnpm check
```

On any exchange but BloFin, `pnpm check` also names the exchange suite as a problem until it has
passed on this machine: run it now, once ([Exchanges](#exchanges)).

`pnpm check` only reads. Then the **key test**, which proves what reading can't: that the exchange
takes each sub-account's orders. Each one places a post-only buy of the smallest size 20% under the
price with its stop-loss attached, moves the stop, and cancels it. Nothing can fill and no fee is
paid. It also prints how fast the exchange answers from this machine. Run it while the service is
stopped (the service cancels any order it didn't place, and the test refuses to run beside it):

```bash
pnpm verify -- --yes
```

Every line should say `ok`. A `FAIL` line gives the exchange's own reason: a read-only key, no
margin for the order, an account not allowed to trade futures.

**3. An HTTPS address.** One of:

- **On the engine's own machine**: nothing to do; the engine's owner adds
  `http://127.0.0.1:8797` (plain http is allowed only on the same machine).
- **Tailscale Funnel** (no domain needed, no port opened on your router): install Tailscale
  (tailscale.com/download), `sudo tailscale up` and sign in, then
  `sudo tailscale funnel --bg http://127.0.0.1:8797` (the first time it may give you a link to turn
  on HTTPS and Funnel; approve it and run the command again). `tailscale funnel status` shows your
  address, `https://<machine>.<tailnet>.ts.net`, which stays the same across restarts. Don't use a
  Tailscale exit node on this machine: the exchange would see another IP address than its keys'.
- **Cloudflare Tunnel** (no port opened on your router): with a domain on Cloudflare, run
  `cloudflared` as a service, with a tunnel whose public hostname (`exec.example.com`) points at
  `http://127.0.0.1:8797`. Cloudflare's guide is "Create a remotely-managed tunnel".
- **Port forwarding**: forward ports 80 and 443 on your router to this machine, point a DNS name at
  your public IP, and run Caddy with `docs/Caddyfile.example` (it gets its certificate itself).

Keep `"host": "127.0.0.1"` with all of them: the copy listens only on this machine, and the tunnel
or Caddy is the only way in. Put the address in `config.json` as `"publicUrl"`: `pnpm ready` checks
it from outside and writes your line with it.

**4. Run it as a service** that starts at boot and again after a crash:

```bash
mkdir -p ~/.config/systemd/user
sed "s#%h/trade-exec#$PWD#" systemd/trade-exec.service > ~/.config/systemd/user/trade-exec.service
systemctl --user daemon-reload
systemctl --user enable --now trade-exec
loginctl enable-linger "$USER"
journalctl --user -u trade-exec -f
```

`loginctl enable-linger` keeps it running while you are logged out.

If Node came from nvm or fnm, systemd can't find `node` or `pnpm` (the log says
`env: 'pnpm': No such file or directory`). Add Node's folder to the service's PATH:

```bash
systemctl --user edit trade-exec
```

```ini
[Service]
Environment=PATH=%h/.local/share/fnm/aliases/default/bin:/usr/local/bin:/usr/bin:/bin
```

That folder is fnm's; nvm's is `%h/.nvm/versions/node/<version>/bin`. Use one that stays put, not
the `fnm_multishells` folder `which pnpm` prints in an fnm shell. Then
`systemctl --user restart trade-exec`.

**5. Check everything**, then connect: [Connect to the engine](#connect-to-the-engine).

## Set up on AWS Lightsail

### Which AWS region

Near the exchange, and never one the exchange refuses:

| `"exchange"` | Region | Why |
| --- | --- | --- |
| `blofin` | Tokyo (`ap-northeast-1`) | BloFin doesn't say where its servers are, and its API sits behind Cloudflare. Measured from western Canada on 2026-12-17, a price read took about 138 ms, about 105 ms of it beyond Cloudflare's Vancouver edge: the distance to Tokyo |
| `bybit` | Singapore (`ap-southeast-1`) | Bybit answers fastest there in published measurements (10 ms), and refuses US datacenter addresses |

Near the exchange, not near the engine (in western Canada): the engine's snapshot crosses its
distance once, while your copy then makes four to six requests to the exchange one after another to
act on it (read the coin, the price, the leverage, the order, the check that it rests). A copy in
Tokyo has its BloFin order in about 0.2 s after the engine sends (about 0.13 s from Canada, then a
few ms a request, if BloFin is in Tokyo as measured); a copy in western Canada in about 0.7 s (a few
ms from the engine, then about 0.14 s a request).

Not a US region: Bybit refuses connections from there, and no exchange here serves the US. The
distance matters little to this service: it acts on one-minute bars, and its orders rest as limits
or join the book, so any region the exchange accepts works, and a near one only lets an order worked
at the book follow it more closely. Once the copy runs, `pnpm verify` prints how fast the exchange
answers from the server; it should be far under the ~140 ms from western Canada, and if it isn't,
try the other region. The region doesn't change where you may trade from: the exchange's terms for
the country you live in still decide ([Exchanges](#exchanges)).

### The steps

**1. The server.** In the Lightsail console: Create instance → the region (above) → Linux/Unix →
OS Only → Ubuntu 24.04 LTS, the 1 GB plan. Then, in the console:

- **Networking → Create static IP**, attached to the instance. Bind every exchange key to it, and
  set `"ipFamily": "ipv4"` in `config.json`: the static IP is an IPv4 address, and the copy would
  otherwise connect over the instance's IPv6 address.
- **The instance's Networking tab → IPv4 Firewall**: restrict SSH (22) to your own IP address.
  With Caddy, also allow HTTPS (443) and HTTP (80, for the certificate); with Tailscale Funnel, open
  nothing else. Never open 8797.
- **DNS** (Caddy only): an `A` record for your name (`exec.example.com`) to the static IP, at your
  DNS provider. Without a domain, use Tailscale Funnel (step 4).

**2. Node, pnpm and Caddy.** Connect with SSH (as `ubuntu`):

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install git unattended-upgrades
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt -y install nodejs
sudo npm install -g pnpm
```

Then Caddy, from its official Ubuntu repository (caddyserver.com → Install → "Debian, Ubuntu,
Raspbian"), or Tailscale for Funnel (tailscale.com/download → Linux).

**3. The code, the settings, the check and the key test**: steps 1 and 2 of the [home computer
setup](#set-up-on-a-home-computer), on the server (without `npm install -g pnpm`, done above). Bind
each key to the static IP. If the repository is private, the server needs leave to clone it (`gh
auth login` there), or clone it on your own computer and copy the folder over (`scp -r`).

**4. HTTPS.** With a domain, copy `docs/Caddyfile.example` to `/etc/caddy/Caddyfile`, put your
name in it, then:

```bash
sudo systemctl reload caddy
curl -s https://exec.example.com/health
```

Without one, Tailscale Funnel, as in step 3 of the home computer setup: `sudo tailscale up`, then
`sudo tailscale funnel --bg http://127.0.0.1:8797`, and `tailscale funnel status` shows the address.
Either way, put it in `config.json` as `"publicUrl"`.

**5. The service**: step 4 of the home computer setup.

**6. Check everything**, then connect: [Connect to the engine](#connect-to-the-engine).

Keep the server patched (`unattended-upgrades` installs the security updates). A Lightsail snapshot
of the server holds `.env`: keep snapshots private to your AWS account, and delete old ones once you
rotate a key.

## Connect to the engine

With the service running, check everything the engine needs from your copy:

```bash
pnpm ready
```

It only reads (it places nothing and changes nothing):

- **Settings**: `config.json`, the engine's public key, and the exchange's client (BloFin's, or one
  that passed the exchange suite here).
- **This machine**: the clock (a copy more than 30 seconds off refuses every snapshot), the service
  running, starting at boot and staying up after you log out, and your copy's own `/health`.
- **The address the exchange sees**: whether it will stay ([A stable address for your
  keys](#a-stable-address-for-your-keys)).
- **The keys** (demo and live): each one as the exchange takes it from that address, and its last
  key test (`pnpm verify`).
- **Your HTTPS address** (`"publicUrl"` in `config.json`, or `pnpm ready -- --url https://…`), from
  outside, as the engine will reach it: in public DNS, its certificate valid, its `/health` your
  copy's, and `/v1` passed through to your copy.

Every `FAIL` line says what to do. With none, it ends with your line, `name=address` (your copy's
`name` and its address; neither is a secret):

```
Ready. Send this line to the engine's owner:

    alice=https://exec.example.com
```

Send it to the engine's owner. They add it to the engine's `EXEC_TARGETS` and restart the engine.
Within 30 seconds your copy has its first snapshot; run `pnpm ready` again, and it shows how long ago
the last one came and that the engine follows each of your traders.

- **Only "no answer from its own address" failed**: at home with port forwarding, your router may not
  loop back to the machine behind it. `pnpm ready` then gives the line with a check to do from your
  phone, and once the engine's snapshots arrive, it passes.
- **`request refused … not signed` in the log just after `pnpm ready`**: that is its own test that
  `/v1` reaches your copy. Expected.
- **Any other `request refused`**: a snapshot's signature didn't check out: `enginePublicKey` is not
  the engine's (ask its owner), or this machine's clock is more than 30 seconds off. On the open
  internet, scanners send unsigned requests too: those are refused and logged at most once a minute
  (`notLoggedSinceLast` counts the rest), so a few a day with `why` `not signed` are nothing to fix.

From then on each answer your copy sends back tells the engine which traders it follows and each
one's strategy, each sub-account's state and equity, and everything your copy did since the last
answer (orders, fills, positions, stops, errors): the engine's owner sees them in a Discord channel
and on the engine's Health page. A trader in your `config.json`
whom the engine doesn't follow (a misspelt name, or one it stopped following) is reported there and in
`/v1/status` (`followed: false`): nothing new of his comes, and his open trades are still managed
until they close.

## Before real money

1. **A few days on demo** (`"mode": "demo"`, demo keys, `pnpm verify -- --yes` passed, `pnpm ready`
   with no `FAIL`), watching the log, the engine's trade-exec channel, and `pnpm ready`.
2. **The exchange suite on demo**, once, for one trader: required before a copy runs on any exchange
   but BloFin ([Exchanges](#exchanges)), and worth running on BloFin too. 2 to 10 minutes, a few
   fees in demo money, the service stopped; the instrument (BTC-USDT unless `--instrument` says
   otherwise) must hold nothing on that sub-account:

   ```bash
   pnpm conformance -- --trader raizel --yes
   ```

3. **Live keys** in `.env` (Read and Trade, bound to the IP), fund each sub-account, and the first
   switch, `"mode": "live"` in `config.json`. Then, with the service stopped
   (`systemctl --user stop trade-exec`), set them up, check them, and run the key test on the real
   sub-accounts (an order 20% under the price, cancelled: nothing fills, no fee):

   ```bash
   pnpm setup-accounts -- --yes
   pnpm check
   pnpm verify -- --yes --live
   ```

4. **The second switch, on purpose**: `--live` in the service. `systemctl --user edit trade-exec`,
   add

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/env pnpm start -- --live
   ```

   then `systemctl --user restart trade-exec`, and `pnpm ready`. Either switch alone (`"mode":
   "live"`, or `--live`) refuses to start.

To stop new trades at any time, stop the service (`systemctl --user stop trade-exec`): what is open
keeps its stop-loss (and a take-profit resting) on the exchange, and nothing new is entered. The
engine's owner can also halt your copy's new entries (`POST /v1/halt`, signed), from your copy's
own Discord channel with `/bot-off` (and `/bot-on` to resume): the engine halts it again after a
restart of either side until it is switched back on, and your open positions keep following the
paper book.

## Settings

All in `config.json` (in the repo; `pnpm start -- --config <path>` reads another file). It is not
secret, and git ignores it. `config.example.json` has every field with its default; only `traders`
and `enginePublicKey` are required. The copy checks the whole file before it starts and names every
problem at once, a misspelt field included.

| Field | What |
| --- | --- |
| `traders` | Required: the traders you follow, each `{ "name": …, "strategy": …, "riskPercent": … }`. `name` as the engine writes it (`raizel`, `trader-phantom`); `strategy` `one-r-and-out` or `copy-him` ([The strategies](#the-strategies)); and `riskPercent`, the % of his sub-account a full-size trade of his risks at its stop (required, above 0 and at most 30: "Your risk per trade" under [The strategies](#the-strategies)). At most 32, each one the engine follows, each with his own sub-account and key in `.env`, none twice |
| `enginePublicKey` | Required: the engine's public key (not a secret). `config.example.json` has it; change it only if the engine's owner gives you another |
| `mode` | `dry` (default: simulated sub-accounts in the process, priced from the exchange's public data; no keys, and any keys in `.env` are ignored), `demo` (keys made in the exchange's demo mode: they work only there, so never with `live`), `live` (keys from your live sub-accounts, and `--live` too). Your copy's `/health` says which one it runs |
| `exchange` | `blofin` (default), `bybit` or `mexc` ([Exchanges](#exchanges)) |
| `name` | Your copy's name in the engine's alerts (default: the host name) |
| `host`, `port` | Default `127.0.0.1` and `8797`. Keep the host on this machine and put HTTPS in front |
| `publicUrl` | Default `null`: your copy's HTTPS address as the engine reaches it (`https://alice-pc.tail1234.ts.net`). Only `pnpm ready` reads it: it checks it from outside and writes your line with it |
| `ipFamily` | `ipv6` (default) or `ipv4`: every connection to the exchange leaves from this machine's address of that kind, and only that one, so bind each key to it. Left to itself, a machine with both would switch to the other whenever the first is slow, and the exchange would refuse the key |
| `sourceAddress` | Default `null`: the machine picks which of its addresses of that kind to send from. Set it to the one each key is bound to, and every request leaves from that address only (on a home network, the stable one: [A stable address for your keys](#a-stable-address-for-your-keys)). The copy waits up to 14 s at start for it to be on the machine, then stops, naming the addresses it has, and systemd tries again |
| `stateFile` | Default `null`: `~/.local/state/trade-exec/<exchange>-<mode>.json`, or memory only in dry mode. A relative path is from the config file's folder; `~/` is your home |
| `reconcileSeconds` | Default 10: how often each sub-account is checked against its book. Each trader costs about 36 requests a minute at 10 s, and BloFin allows 500 a minute from one IP address (Bybit more): `pnpm check` says when to raise it |
| `snapshotStaleSeconds` | Default 90: no new entries once the newest snapshot is older |
| `maxEntryAgeSeconds` | Default 300: a position the engine opened longer ago is not entered |
| `maxMarginShare` | Default 0.5: the most of the sub-account's equity one entry may use as margin. An entry over it (or over what is available) is made smaller to fit |
| `closeJoinSeconds` | Default 30: a close rests at the best price (maker fee) this long, then crosses the spread |
| `crossCap` | Default 0.003: a limit crossing the spread goes at most 0.3% past the best price (0.0001 to 0.05) |
| `entryChaseSeconds` | Default 60: an entry at the market price follows the book this long, then is given up. However far it follows, it never risks more than it was sized for: at a worse price than the engine's it buys fewer contracts |
| `entryChaseMax` | Default 0.002: ...or once the price is 0.2% past the engine's (0.0001 to 0.05). On MEXC, how far past his price an entry goes once the engine's paper position filled first |
| `dryEquity` | Default 1000: each simulated sub-account's balance in dry mode |

`.env` holds only the keys: `<EXCHANGE>_<MODE>_<TRADER>_API_KEY`, `_API_SECRET` and, where the
exchange has one, `_API_PASSPHRASE`, for each trader ([Keys and secrets](#keys-and-secrets)).

## Commands and API

```bash
pnpm check                      # config.json, .env and every sub-account, as start checks them
pnpm start                      # the service (dry or demo); -- --live for real money
pnpm status                     # each sub-account: key, modes, equity, positions with their stops, orders
pnpm keys [-- --live] [--trader <a,b>]   # the .env lines each trader needs, and whether each is set (never a value)
pnpm setup-accounts -- --yes    # one-way positions and isolated margin on each sub-account holding nothing
pnpm verify -- --yes [--live] [--trader <name>]   # the key test: an order placed and cancelled per sub-account (service stopped)
pnpm ready [-- --url https://…]  # everything the engine needs from this copy, checked (service running); then your line
pnpm conformance -- --trader <name> [--instrument BTC-USDT] [--yes]   # the exchange suite (service stopped): any exchange but BloFin needs a pass
pnpm test
pnpm typecheck
```

Each command takes `--config <path>` to read another settings file than `config.json`.

Every `/v1` route needs the engine's signature (Ed25519, `src/auth.ts`); `/health` does not.

| Route | |
| --- | --- |
| `GET /health` | Up, and every sub-account checked in the last 2 minutes |
| `PUT /v1/snapshot` | The engine's books → `{ name, taken, seq, exchange, accounts, errors }`, each account with its trader's `strategy` |
| `GET /v1/status` | Per sub-account: its strategy and `riskPercent`, ready, halted, followed by the engine, its book in the last snapshot, last check |
| `GET /v1/events?after=N&limit=200` | What the copy did: orders, fills, positions, protection, halts, errors, each warning and error with its [code](#reason-codes) (the last 1,000, in memory; each is in the log too) |
| `GET /v1/positions` | What each sub-account holds now (and its strategy), with its stops and resting orders |
| `POST /v1/halt` `{ trader?, reason }` | No new entries (exits still run) |
| `POST /v1/resume` `{ trader? }` | |

## Reason codes

Every warning and error a copy reports carries a short code: in the engine's Discord message (its title
and its line, `ERROR EXCH_DOWN: reconcile failed: …`), in `/v1/events` and in the log. The text after it
has the detail.

| Code | What it means |
| --- | --- |
| `OK` | What failed before works again |
| `NET` | This copy could not reach the exchange: its internet, Wi-Fi or DNS |
| `TIMEOUT` | The exchange did not answer in time |
| `EXCH_DOWN` | The exchange answered with a server error of its own |
| `EXCH_BUSY` | The exchange turned the request away for now (busy, or the clock) |
| `RATE_LIMIT` | Too many requests |
| `IP_BLOCKED` | The exchange refused this address (too many requests, or a place it does not serve) |
| `KEY_REFUSED` | The exchange refused the key: nothing more is sent for that trader until a restart |
| `UNSURE` | A request may or may not have gone through: it is looked up before it is sent again |
| `REFUSED` | The exchange said no, for the reason in the text |
| `INTERNAL` | Something in trade-exec itself, not the exchange |
| `PAST_STOP` | The price is already past the stop |
| `TOO_LATE` | The paper trade opened too long ago to enter now |
| `TOO_SMALL` | Under the exchange's smallest order |
| `NO_FUNDS` | Not enough USDT in the sub-account |
| `BAD_PRICE` | The entry has no price, or is on the wrong side of its stop |
| `LEVERAGE` | More leverage than the exchange allows on this coin |
| `NO_RISK` | The engine sent no usable risk, so the size can't be worked out |
| `COIN_BUSY` | The sub-account already has a position or an entry on this coin |
| `NOT_FILLED` | The entry did not fill in time and was given up |
| `PRICE_RAN` | The price ran too far from the paper entry to chase |
| `CROSSED` | The exchange cancelled a post-only entry on arrival: it goes at the book instead |
| `ENTRY_GONE` | The resting entry is gone from the exchange with nothing held |
| `HALTED` | New entries are halted |
| `NOT_READY` | The sub-account is not ready, so nothing is entered |
| `NO_ADD` | The paper trade was added to; a copy never adds |
| `NO_STOP` | A position or an entry was found with no stop |
| `STOP_FIXED` | The stop on the exchange was not the paper one, and was put right |
| `UNKNOWN_POSITION` | A position the engine doesn't know: new entries are halted |
| `UNKNOWN_ORDER` | An entry the engine did not ask for was cancelled |
| `NOT_FOLLOWED` | The engine does not follow this trader |
| `NO_BOOK` | The engine sent no book for this trader's strategy |
| `NEW_ENGINE` | Snapshots now come from another engine account |
| `NEW_STRATEGY` | The trader's strategy was changed |
| `TRIMMED` | Too many events for one answer: the oldest were left out |

The codes are in `src/reasons.ts`. When a copy can't be reached at all, the engine gives the code itself:
`COPY_OFF` (nothing answers at its address: the service is stopped), `NET`, `TIMEOUT`, `TLS` (its
certificate), `BAD_SIGNATURE` (401), `BAD_FORMAT` (400), `HTTP_` and the status, or `BAD_ANSWER`.

## When it won't start

`journalctl --user -u trade-exec -n 50` shows why. It exits with code **78** for anything a person
must fix (systemd then leaves it stopped), naming every problem at once:

| It says | Do |
| --- | --- |
| `no settings: …config.json does not exist` | `cp config.example.json config.json` and fill it in |
| `traders[0] (raizel): strategy "…" must be …` | Give that trader `one-r-and-out` or `copy-him` |
| `traders[0] (raizel): riskPercent is missing` | Give that trader the % of his sub-account a full-size trade of his may risk: `"riskPercent": 1` |
| `traders[0] (raizel): riskPercent … must be above 0 and at most 30` | A number, not in quotes: `"riskPercent": 3` |
| `traders.0: Unrecognized key: "riskMultiple"` | A setting that lasted a day (2026-12-17): replace it with `"riskPercent"`, the same number (2 was 2%) |
| `shrunk from … contracts to fit …` | The entry needed more margin than `maxMarginShare` of the sub-account, or than it had available, so it went in smaller. Usual with a high `riskPercent` |
| `enginePublicKey: empty` | Put the engine's public key in `config.json`, from the engine's owner |
| `Unrecognized key: "…"` | A misspelt field in `config.json` ([Settings](#settings) lists them) |
| `.env or the environment still sets EXEC_…` | Move each named setting into `config.json` (the message names the field) and delete it from `.env` |
| `needs his own sub-account's key in .env. Not set: …` | Put those variables in `.env` (each is named) |
| `refused raizel's key` | Wrong key, secret or passphrase; expired; or not bound to this machine's IP |
| `refused raizel's key (152406 … Request IP: …)` | The key is not bound to the address named there: add it to the key on BloFin, or set `sourceAddress` to the address the key is bound to (`ipFamily` to the other family, if that address is of the other kind). Then restart |
| `sourceAddress … is not on this machine` | The network is down (the copy tries again), or your provider changed your network's prefix: bind each key to the machine's new stable address and set `sourceAddress` to it |
| `nothing more is sent for him until trade-exec is restarted` | His key was refused while running: fix it as above, then restart the copy |
| `key belongs to the main account` | Live: make the key for the trader's own sub-account (on demo it is only a warning) |
| `use the same main account` | Demo: one trader per demo account; give the other trader his own |
| `use the same sub-account` | Each trader needs his own sub-account and key |
| `bound to no IP address` | Bind the live key to this machine's IP |
| `not one-way with isolated margin` | `pnpm setup-accounts -- --yes` while it holds nothing |
| `was kept for blofin, not …` | The state file belongs to another exchange: set another `stateFile` |
| `another copy of trade-exec (process …) uses …` | A copy already runs on that state file. `pnpm verify` and `pnpm conformance` never run beside it: `systemctl --user stop trade-exec`, run them, then start it |
| `Bybit's client has only been run against a fake of Bybit` | Run the exchange suite on Bybit's demo ([Exchanges](#exchanges)), then start |
| `…'s client has changed since it passed the exchange suite`, or `passed an older exchange suite` | An update changed the client, or the suite asks more: run the suite again |

After fixing it: `systemctl --user restart trade-exec`. It exits with code **1** when the exchange
can't be reached (after a few tries); systemd starts it again 10 seconds later.

Changing a trader's strategy is allowed: from the next start his sub-account follows the new book
(a position the new book doesn't hold is closed, and only new positions are entered), and the log
says so. Adding or removing a trader also takes a restart.

**Updating**: `git pull`, `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm check` (on any
exchange but BloFin it says whether the update changed the exchange's client, which then needs the
suite again before the copy starts), then `systemctl --user restart trade-exec` and `pnpm ready`. Open
positions keep their stop-loss on the exchange while it restarts, and the state file carries on.

## Licence

MIT: see [LICENSE](LICENSE). Provided as is, with no warranty.
