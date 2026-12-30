# trade-exec

Copies the paper trader's trades onto real exchange sub-accounts, one sub-account per trader. The
paper engine (localLambdas `paper-trader/`, its live service) stays the record. It sends every copy
of this service a signed **snapshot** of each trader's paper books (state, not commands), right
after each step that changed a book and every 30 s besides; each copy moves its own sub-accounts to
match. A call taken and a step of his decided are in the snapshot at once, as the engine will
certainly apply them at its next bar (a minute or two later), not only once it has. Many copies run, each on its own machine (the owner's, or another person's home computer or
AWS Lightsail server) with its own keys, its own traders and a strategy per trader: the engine sends
them all the same snapshot. No database, no queue: what a copy must remember fits in one small JSON file.

```
paper service (localLambdas)                              each copy of trade-exec (this repo)
  engine step ─▶ Fanout ── PUT /v1/snapshot (Ed25519) ──▶ ExecService ─▶ converge, per trader ─▶ exchange sub-account
                   │   ◀── answer: taken, exchange,             │ every 10 s: converge again, then reconcile
                   │       accounts (+ strategy, equity),       └─ state file: per coin what it is doing
                   │       events (→ the engine's trade-exec
                   │       channel and Health page)
                   └─ every copy at once, each with its own wait after a failure
```

Why state and not commands: a snapshot lost on the way changes nothing, since the next one says
it all again (the heartbeat heals it within 30 s); a copy that was down catches up from the next
one; there is nothing to replay, retry or order across copies. One price: a copy enters at the
market only while a position is new (`maxEntryAgeSeconds`), so one that was down through
an entry does not chase it late.

`README.md` is for the people who run a copy: setup on a home computer or AWS Lightsail, keys,
the strategies, the settings. This file is for agents working on the code.

## Helping someone set up their copy

If the person wants to set up or run their own copy (rather than change the code), follow
**`docs/agent-setup.md`** step by step: what to ask them first, dry mode, the service, an HTTPS
address (Tailscale Funnel when they have no domain), `pnpm ready`, and the `name=https://…` line it
prints for them to send the engine's owner. The rules below still apply in full, above all the first: never open `.env`, and
never ask anyone for a key. When they move on to demo keys, the copy needs `"mode": "demo"` and a
restart, and its `/health` must then say so ("Which mode goes with which keys", below).

## Rules

### Secrets: never handle them
- **Never open, read, print, grep, copy or summarise `.env`**, or any file or output that holds a
  key, and never echo or interpolate a key variable (`$BLOFIN_…`) in a command. Checking that a file
  exists (`ls`) is fine; `.env.example` lists the key names. To add a key, say which line to add and
  let the person edit `.env`.
- **`.env` holds the exchange keys and nothing else** (the owner's rule, 2026-12-10). Every other
  setting is in `config.json` (`src/config.ts`), which is not secret: you may read and edit it. Never
  put a key in `config.json` or a setting in `.env`. A start with an `EXEC_…` variable left in the
  environment is refused, naming the variables (never a value), and `EXEC_SIGNING_KEY` there is
  refused as the engine's private key.
- **Never ask a person to paste a key into the conversation.** When a step needs a key (the demo
  conformance check, `pnpm check` on demo or live), ask them to put it in `.env` themselves and run
  the command; read only what the command prints (it never prints a key).
- Code reads keys only through `keysFor` (`src/exchange/registry.ts`), once, at start. A key lives
  only inside its client object: never logged, never in an error message, an event, the state file,
  a test fixture or a commit. Error messages name variables, never values.
- Keys made for this service are Read and Trade only, one per sub-account, bound to the machine's
  IP. Never write code that needs Transfer or Withdraw.
- **Every connection leaves by one address family** (`ipFamily` in `config.json`, `ipv6` by default,
  the owner's choice of 2026-12-12, since his keys are bound to the IPv6 address only;
  `src/net.ts`, pinned in `main.ts` before any command connects). Left to itself, Node tries IPv6
  first and takes IPv4 when IPv6 is slow or fails, so a key bound to one address was refused now and
  then: on 2026-12-12 at 00:13 UTC ryukxbt's demo key (bound to the IPv6 address) was refused over
  IPv4 (BloFin 152406), and with a refused key nothing is sent until restart, so both his calls that
  day were missed. Keep the pin; never let a client fall back to the other family. A key refused while
  running marks the account not ready (`notReady`) and says it has stopped until a restart.
- **And from one address, when `sourceAddress` names it** (2026-12-15; `pinSource` in `net.ts`, Node's
  `fetch` through undici's global dispatcher). A machine on a home network has two IPv6 addresses: one
  the router's DHCPv6 hands out, and one it builds itself from the network's prefix (SLAAC with stable
  privacy). Linux sends from the newest. On 2026-12-15 at 09:10 UTC the home router restarted and handed
  out a new DHCPv6 address, and ryukxbt's demo key, bound to the old one, was refused for 11 hours, until
  a restart. The home copy's key is now bound to the stable address, and `sourceAddress` is set to it.
  At start, `awaitSource` waits for the address to be on the machine (2, 4, 8 s), then exits 1 naming
  the addresses it has (systemd tries again); while running, its absence is a network error, retried.
  Keep both pins.
- `.env`, `config.json` and the state file are gitignored: never `git add -f` them. Flag any key found committed,
  in a log or anywhere else, so it can be deleted on the exchange and replaced.
- localLambdas never holds an exchange key, and this repo never holds the engine's private key
  (`EXEC_SIGNING_KEY`): only its public key, which is not a secret.

### Never an order without a stop-loss (the owner's hard rule, 2026-12-09)
No order that can open or add to a position is sent to an exchange without its stop-loss attached
to the order itself. Where an exchange protects an order with its attached stop only once all of it
has filled (MEXC; `Exchange.fillOrKillEntries`), a part filled would be held with no stop, so there
every order that can open a position is **fill-or-kill**: it fills whole at once, its stop on the
position from that fill, or is cancelled with nothing filled. Nothing rests there; the service sends
one each pass the book is at the price (`working.ts`, `Work.fillOrKill`). His resting entry waits at
his price (`rest`); once the paper book fills it, the entry goes at the book for `entryChaseSeconds`,
at most `entryChaseMax` past what the paper book paid (`chase`): his price, or its own fill when that
is worse (`chaseFrom`, set in `converge.ts`, 2026-12-21: the plan sent at the decision rested
ryukxbt's BTC long at his 45,056.2, the engine entered at the market at 45,182.2 at its next bar's
open, and a chase capped at 45,146.3 was given up), its risk still sized from his price. It was chosen when MEXC was
built at the owner's ask (2026-12-17) because it loosens neither rule: the stop is still attached, and
fill-or-kill is a limit. Held in layers; keep every one, for every exchange:
1. `guarded()` (`src/exchange/guard.ts`) wraps every client the service uses: `connectAccount` in
   `registry.ts` is the only way the service gets one. It runs `assertProtected` on each order (a
   limit with a price; unless reduce-only, a positive stop on the losing side of the price, within
   50% of it; on a `fillOrKillEntries` exchange, fill-or-kill unless reduce-only, and fill-or-kill
   refused everywhere else) and `assertStopKept` on each stop, before the exchange's client is called.
2. Each client checks the typed order again before anything is signed (`assertProtected`).
3. Each client checks the exact body it is about to send: BloFin's `assertBodyProtected` (every row
   not reduce-only carries `slTriggerPrice` and `slOrderPrice: "-1"`, a market stop); Bybit's
   `assertBodyBybit` (a `Limit` not reduce-only carries `stopLoss` with `slOrderType: Market` and
   `tpslMode: Partial`; a conditional order only as a reduce-only, close-on-trigger market stop on
   the losing side; an amend only moves `stopLoss`, never to "0"); MEXC's `assertBodyMexc` (an order
   not reduce-only is fill-or-kill, type 4, side 1 or 3, isolated, with `stopLossPrice` on the losing
   side and `lossTrend` 1; a reduce-only one is side 2 or 4 and never fill-or-kill; a position's stop a
   market stop-loss on the whole position; a stop moved never to 0); the unregistered Bitget's and
   KuCoin's `assertBodyBitget` / `assertBodyKucoin`; the template's `assertBody`.
4. Each client's allow-list (`ALLOWED`) has no batch order, no algo order, no close-position (a
   market order), no transfer and no withdrawal, so nothing reaches the exchange around 1 to 3.
   A position's own stop is the exchange's stop-loss order, body-checked to be nothing else:
   BloFin's TP/SL order, Bybit's conditional reduce-only market order on its ordinary order endpoint,
   MEXC's stop order on the position (`stoporder/place`, moved with `stoporder/change_plan_price`).
5. An entry worked at the market carries the stop on every order it places, each re-pricing
   included (`working.ts`); on MEXC each fill-or-kill attempt carries it.
6. A stop is moved by placing the new one first and cancelling the old one only once the new is
   live. `moveEntryStop` refuses to remove a stop. A close being worked leaves the stop on until the
   position is flat. MEXC keeps one stop order on a position and refuses a second (5005), so its
   `placeStop` moves that one to the new price in place and returns its id, which the caller then
   keeps (`ensureStop` cancels only the others): the position is never without a stop.
7. The reconciler: a position with no live stop gets its stop at once; one with no stop that the
   engine doesn't know is closed with a limit across the spread.
8. A snapshot's entry or position always carries its stop (the contract requires it), and a
   resting entry's stop follows the paper's (`moveStop` in `executor.ts`, through `moveEntryStop`).
9. The exchange suite (`src/exchange/conformance.ts`, `pnpm conformance`) proves on the exchange
   itself that an entry's attached stop protects the position once it fills, and that it runs when
   the price reaches it (on a `fillOrKillEntries` exchange, with fill-or-kill entries, and that one
   that can't fill comes back cancelled with nothing filled). It never takes a stop off a position it
   still holds, and its clean-up puts a stop on any position it can't close. The service refuses any exchange but BloFin until it has passed on that
   machine (below, "Only BloFin's client is trusted").

Never loosen any of these to make a trade, an exchange or a test go through. A change to them needs
the owner's yes.

### Every order is a limit (the owner's rule, 2026-12-09)
No market order is ever sent, even when the limit is at the market price. `assertLimit` (in
`assertProtected` and each client's body check) refuses any type but `limit` and `post_only` (and
`fok`, fill-or-kill, for entries on a `fillOrKillEntries` exchange: MEXC) and any order without a
price. What a market order would have done is a limit that is worked
(`src/working.ts`, state in the coin's `work`, a step each reconcile pass):
- **An entry at the market** (a new paper position): a post-only limit at the near side
  of the book (buy at the bid, sell at the ask), moved with the book each pass until it fills. Never
  crosses the spread. Given up after `entryChaseSeconds` (60) or once the book is
  `entryChaseMax` (0.2%) past the engine's price: then the sub-account differs from the paper
  book, an `error` event. **It never risks more than it was sized for** (`capRisk`, the owner's rule
  of 2026-12-11: "as long as the trades ... only risk 1R"; since 2026-12-17 the risk this copy sized
  it for, below): the entry's contracts risk the distance from the engine's
  price (the anchor) to the stop, and each order of a new position's entry is sized so that what is
  held plus that order loses no more at the stop. A worse price than the paper's buys fewer contracts
  (the coin then stands for fewer, as for an entry part filled), a better one never more than the
  paper's; when not even the smallest order fits, nothing rests until the price comes back. The pass that sees it fill (or give up with part held) puts the
  take-profit on at once (`tpAfterEntry` in `reconcile.ts`), not the next pass: on BloFin demo on
  2026-12-11 it went on 22 s after the fill before that.
- **A close at the market** (a part or all of a position closed in the paper book, a stop moved
  past the price, a filled entry the paper book cancelled): a reduce-only limit down to the
  contracts to keep. It joins the book (the maker fee) for `closeJoinSeconds` (30), then
  crosses the spread with a limit at most `crossCap` (0.3%) past the best price, re-placed each
  pass until done. A close the snapshot says was the paper book's stop or a liquidation
  (`closed[].by`), or a stop already past, crosses at once. The take-profit is cut to what the close
  keeps first, so the two never add up to more than the position.
- **The one exception is the stop-loss itself**: the exchange runs it at the market when it
  triggers. A stop that rests as a limit can be jumped by a fast move and leave the position open
  with no stop, which the first rule forbids. Don't change it without the owner's yes.

### Every trader needs his own sub-account, checked before the start (the owner's rule, 2026-12-09)
A copy follows the traders in its config's `traders` (at most 32, `MAX_TRADERS` in `env.ts`), and
**does not start** unless every one of them has a sub-account of his own that can trade. Checked by
`loadConfig` / `loadSettings` (`config.ts`), `buildAccounts` (`build.ts`) and `preflight`
(`preflight.ts`), at every `pnpm start` and alone as `pnpm check`. Refused, every problem named at
once, exit code 78:
- no `config.json`, or not JSON; a field the schema doesn't know (zod `strict`: a misspelling is
  caught, never ignored); a value out of range; `traders` empty, a name the engine can't have, a
  trader without a strategy or with one that isn't in `STRATEGIES`, one without a `riskPercent` or with
  one not above 0 and at most 30, one named twice, more than 32;
  `enginePublicKey` empty or not Ed25519; an unknown `exchange`; demo mode on an exchange with no
  demo; an `EXEC_…` variable left in `.env` or the environment;
- a trader with no key in `.env` (each missing variable named);
- a key the exchange refuses, a read-only key, on live the main account's key, two traders on one
  account (its id masked to the last 4), an expired key, and on live a key bound to no IP;
- a sub-account not in one-way position mode with isolated margin (`pnpm setup-accounts`).

Only warned: a demo main account's key (the owner's choice, 2026-12-10, demo only: BloFin's demo may
have no sub-accounts; still one trader per account, and live still refuses it), a key that expires
within 7 days, a demo key bound to no IP, an exchange that doesn't
say whether a key is a sub-account's, a sub-account with no USDT yet, more traders than the
exchange's request limit allows at the pass (`requestBudget`: about 6 requests per sub-account per
pass, against `ipRequestsPerMinute`), and a trader the engine did not follow in the last snapshot
this copy took (`notFollowedBefore`, from the state file).

The exchange not answering is not a setting's fault: tried 4 times (2, 4, 8 s), then exit code 1,
which systemd restarts; 78 it doesn't (`RestartPreventExitStatus=78`). Keep the two apart: a
`ConfigError` is something a person must fix.

**The key test**, `pnpm verify -- --yes` (`verify.ts`, 2026-12-17, the owner's ask for "more
validations beyond health to actually test their blofin key"): the start only reads a key, so a key
the exchange accepts can still be refused an order (Trade not really granted, futures not open to
the account, no margin). It runs `runConformance` with `fills: false` on every trader's sub-account:
a post-only buy of the smallest size 20% under the price with its stop-loss attached, the stop moved,
the used id refused, the order cancelled, then the clean-up; nothing can fill and no fee is paid. It
uses the first of `VERIFY_INSTRUMENTS` the sub-account holds nothing on, and prints the best of five
price reads in ms (for the region). It takes the state file's lock for as long as it runs, so it
never runs beside the service (which cancels any entry it didn't place), and on live it needs
`--live` as well as `--yes`. It can't see a key's Transfer permission: BloFin's `query-apikey` has
only `readOnly`, and the person has to check that on BloFin. Each trader's result is recorded in the
proofs file (`recordKeyTests`, `proofs.ts`), which `pnpm ready` reads.

### Only BloFin's client is trusted (the owner's rule, 2026-12-17)
"i can only be sure the blofin client is working properly because thats all i have": the owner's
copy has run BloFin's client on BloFin's demo beside the engine since 2026-12-10, and two weeks of
that shaped it. Every other client has run only against its fake, which is what we understood of its
exchange from the documents. So:
- `ExchangeFactory.trusted` is set for BloFin alone. Never set it for another client without the
  owner's yes.
- Any other exchange is refused by `pnpm start` in demo and live (`refuseUnproven` in `proofs.ts`: a
  ConfigError, exit 78), and listed as a problem by `pnpm check` after the keys are read, until this
  machine holds a pass of the **exchange suite** on that exchange: every step of `STEPS` ok
  (`suitePassed`; on a `fillOrKillEntries` exchange the 15 of `suiteSteps(true)`, the resting entry's
  five steps replaced by `FILL_OR_KILL_STEP`), recorded by `pnpm conformance` in `~/.local/state/trade-exec/proofs.json` with
  `SUITE_VERSION` and the client's fingerprint (`clientFingerprint`: sha256 of
  `src/exchanges/<name>/*.ts` but `fake.ts`). A changed client or a higher `SUITE_VERSION` needs a
  new pass. Dry mode is not refused (nothing is sent); it warns. `setup-accounts`, `status`, `verify`
  and `conformance` itself are not gated.
- The suite (19 steps, `SUITE_VERSION` 2) is what BloFin's demo taught, as checks, besides the
  first version's: a made-up key refused as `KeyRejected` with nothing more sent (`stranger`, a client
  on random keys); a post-only entry that would take, accepted and then cancelled by the exchange and
  found cancelled at the first of the service's looks (`POST_ONLY_LOOKS` × `POST_ONLY_LOOK_MS`, what
  `crossedOnArrival` does; an exchange that refuses it instead would make the service drop the
  entry); a post-only buy at the bid the client reads resting (a ticker that lags the book crosses);
  the entry's stop-loss running at the market when the price reaches it, waited for up to
  `triggerWaitMs` (8 minutes, the stop brought closer each minute; a quiet market fails it as "not
  proven"); and fills newest first with their own ids. A fill is tied to its order by the exchange's
  `orderId`: BloFin's fills carry no `clientOrderId` (`FillInfo`). Bump `SUITE_VERSION` whenever a step
  is added or asks more: every recorded pass then lapses.
- **Its first run on BloFin's demo (2026-12-17) failed two steps**, both fixed the same day, and the
  second passed all 19: BloFin answered a used order id with 102002 "Duplicate customized order ID",
  not the 152030 the client knew, so the client took it for a refusal (an entry sent again after a lost
  answer would have been dropped and the first one cancelled as a stranger); `isDuplicate` in its
  client now goes by the words as well, since 102002 is also "price is required". And the `close` step
  looked for its fills by `clientOrderId`, which BloFin's fills don't have. The simulator
  (`exchanges/blofin/fake.ts`) answers both as BloFin's demo did.
- `pnpm conformance` marks the suite's own fills as already reported in the copy's state file
  (`markSuiteFills`), or the copy's first pass after its start reports them to the engine's trade-exec
  channel as its own fills (both runs of 2026-12-17 did, 4 fills each).
- No demo can force an entry that fills only in part; the reconciler's layer 7 (a stop on any position
  without one) is the backstop.
- The proofs keep a copy from trading through a client nobody tried on its exchange; they are no
  lock against a person who edits the file or the code.

### `pnpm ready` (2026-12-17)
The owner's ask: "a script for them to check everything is working before they send their link to
me". `src/ready.ts`, run while the service runs; it reads only (no order, no change, no lock):
- settings: the engine's key against `config.example.json`'s, the exchange's client (trusted or
  proven), Node;
- this machine: NTP, the systemd unit active and enabled, linger, the copy's own `/health` (name and
  mode as `config.json` says);
- the address the exchange sees (`ip -j addr`, or the kernel's own choice through a UDP `connect`,
  which sends nothing): a temporary address fails, several with no `sourceAddress` fail on demo and
  live, a DHCPv6 `/128` warns (normal on a cloud server), a `sourceAddress` not on the machine fails,
  a Tailscale exit node fails; IPv4 explains what the exchange sees;
- demo and live: `preflight` from the pinned address, and each trader's last key test;
- the public address (`publicUrl` in `config.json`, or `--url`) written to the engine's rules
  (`engineLine`: the same as localLambdas `exec/fanout.ts` `parseTargets`; keep them in step), found
  through public resolvers (this machine's own may answer for a tailnet), and its `/health` and an
  unsigned `/v1/status` (401 `not signed`) reached over each family it resolves to, connecting to each
  address in turn with TLS checked against the name;
- the engine: the last snapshot's age and whom it follows.

With no FAIL it prints the `name=url` line. A copy whose only failures are no answer at all from its
own address (`unreached`: a home router that doesn't loop back) gets the line with a phone check, and
once the engine's snapshots arrive those become warnings. The world outside goes through `Probe`, so
the tests stand in for it.

**Whom the engine follows** can't be known before the first snapshot (the copy can't ask the
engine; it only answers it). Each snapshot carries `followed`; `checkFollowed` (`service.ts`) raises
one `error` event per change for a trader in the config the engine doesn't follow (a misspelt
name, or one it dropped), which the engine posts to its health channel, and one `info` when he is
followed again. His book, while the snapshot still has it, is followed as before, so his open trades
are managed to their end; nothing new of his comes. The answer and `/v1/status` say `followed` per
sub-account. A trader the engine sends but this copy doesn't name is left alone (logged once).

### A strategy per trader (the owner's asks, 2026-12-09 and 2026-12-10)
Each trader in `config.json` has his own `strategy` (required, no default): which of his books his
sub-account follows (`Account.strategy`, set by `buildAccounts`). One copy can follow raizel at 1R
and ryukxbt exactly. Until 2026-12-10 it was one `EXEC_STRATEGY` per copy. The engine sends both
(`STRATEGIES` in `contract.ts`). A copy sizes its entries the same way under both, from its own
sub-account ("How a snapshot is followed", Sizes), at the trader's own `riskPercent`: the strategy
decides how a position is managed, the percent how big it is.
- `one-r-and-out` ("all out at 1R"): the trader's own account book (rulebook v7): one take-profit for
  all of it at the fill plus the stop's distance, his closes, partial closes and stop moves followed,
  his last target first when nearer.
- `copy-him` ("copy the trader exactly"): his `copy-him` shadow book: the position split over his
  targets, his steps followed, the stop to breakeven after his first take-profit, plus the account's
  resting entries (a shadow holds only filled positions). Only its last target rests on the exchange
  (`tp` is the nearest order that closes all that is left); an earlier target is taken when the paper
  book takes it, so the copy closes that share with a worked limit a minute or two after the price
  got there.

A trader's book for another strategy is never touched. A trader whose book for his strategy the
snapshot lacks is left as he is, with one `error` event (`noBook`). The state file keeps each
trader's strategy (`Store.claim`, `strategies`; a file from before reads its one `strategy` as
every trader's); a start with another for a trader is a `warn` event naming him, and from then on
his sub-account follows the new book: both books carry the same keys (the engine's decision ids), so
a position both hold carries on with the new book's stop and take-profit, one the new book doesn't
hold is closed, and only new positions are entered. One trader both ways needs two copies, each
with its own sub-account and state file. The answer to the engine, `/v1/status` and `/v1/positions`
carry the strategy per account; the answer has no top-level `strategy` any more.

### Keys
- One API key per sub-account, made on the exchange while logged in to that sub-account: **Read and
  Trade only**, bound to the machine's IP. BloFin's API has no master key that trades the
  sub-accounts, so there is no "one key for all", and the service takes one key per sub-account
  whatever the exchange. Bybit: key and secret, contract orders and positions only. BloFin's key
  permissions are Read, Trade and Transfer, and its API says only read-only or not, so nothing here
  can tell whether Transfer is ticked: the docs tell the person to check it.
- In `.env` by name, `<PREFIX>_<MODE>_<TRADER>_API_<PART>` (`keyVarNames`): PREFIX the exchange's
  `envPrefix`, MODE `LIVE` or `DEMO`, the trader upper-cased with other characters as `_`, PART each
  of the exchange's `keyParts` (BloFin: `BLOFIN_LIVE_TRADER_PHANTOM_API_KEY`, `_SECRET`,
  `_PASSPHRASE`; Bybit: `BYBIT_LIVE_TRADER_PHANTOM_API_KEY`, `_SECRET`).
- **Which key goes with which trader** (the owner's ask, 2026-12-17): README's "The traders and their
  keys" lists every trader the engine follows, by the name `config.json` takes, with his BloFin demo
  and live lines, and `.env.example` has every one of those lines, empty. When the engine's owner
  follows or drops a trader, change both (`keys.test.ts` checks they list the same traders, each with
  the names `keyVarNames` makes). `pnpm keys` (`src/keys.ts`) prints the lines config.json's traders
  (or `--trader a,b`) need, for its exchange and mode (`--live`, `--demo`), and whether each holds
  anything: never a value, so an agent may run it to tell a person which line takes which key, and to
  see that they filled it, without opening `.env`.

### Real money needs two switches
`"mode": "live"` in `config.json` **and** `--live` on the command line (`pnpm start -- --live`). Either
alone refuses to start (exit 78). `dry` (the default) trades a simulated BloFin per trader in the
process (`exchanges/blofin/fake.ts`; on MEXC its own simulator, `exchanges/mexc/fake.ts`, so its
fill-or-kill entries show), priced from the chosen exchange's public data; `demo` uses the
exchange's demo environment (BloFin: `BLOFIN_URLS.demo`; Bybit: `BYBIT_URLS.demo`; MEXC has none).

### Which mode goes with which keys (2026-12-21)
`mode` decides three things at once: the host the client talks to (`BLOFIN_URLS.live` or `.demo`, and
the same for Bybit), the `.env` lines it reads (`<PREFIX>_DEMO_…` or `<PREFIX>_LIVE_…`, `keyVarNames`),
and whether anything leaves the process at all (in dry mode nothing does, and no key is read). So:
- **No keys yet: `dry`.**
- **Keys made in the exchange's demo mode: `demo`, always.** A demo key exists only on the exchange's
  demo host. Under `"mode": "live"` the copy reads the `LIVE` lines and talks to the real exchange,
  which doesn't know a demo key, so `pnpm check` and the start refuse it. A key made for a demo
  account is never a reason for `live`, even though the account is the person's own.
- **Keys made in the person's live sub-accounts: `live`, and `--live` as well**, only after days on
  demo and the person's own yes (`docs/agent-setup.md` step 7).

`mode` is `dry` when `config.json` leaves it out (`config.ts`). Filling in demo keys changes nothing
until `"mode": "demo"` is set and the copy restarted, so a copy can look set up for demo and still be
simulating every trade. The `ian` copy was found that way on 2026-12-21. To see which mode a copy runs,
read the `mode` in its `/health` answer (unsigned) or the first line of `pnpm check`. After changing
the mode, restart and check `/health` again.

### Dry mode's prices (2026-12-21)
Dry mode runs one simulator per trader in the process (`FakeBlofin`, or `FakeMexc` on MEXC), priced
from the exchange's public data (`Built.prices`). Before each pass, `refreshDryPrices` (`build.ts`)
moves every coin that is in play (held, or with an order resting on it) to the public price, in
every simulator. That move fills resting limits and runs stops. A BloFin simulator forgets the price
of every other coin, so its next read of that coin loads the exchange's price afresh
(`FakeBlofin.quote`). MEXC's simulator moves every coin it has priced, since its fill-or-kill entries
wait in the copy, not on the book.

Why: until 2026-12-21 a BloFin simulator kept a coin's last price for as long as the copy ran once
nothing was held or resting on it. The `ian` copy's BTC price stayed at 46,331 for nine hours after
its short closed. ryukxbt's next short (stop 46,198.5, with BTC at 45,820) was then refused as
"already past the stop", while every other copy took it. Keep it this way: a dry copy must see the
prices a demo or live copy would, or its refusals mean nothing. `dryPrices.test.ts` covers it.

### No database
A copy keeps only what neither the exchange nor the engine knows, in one JSON file
(the config's `stateFile`, default `~/.local/state/trade-exec/<exchange>-<mode>.json`, mode 600;
`src/store.ts`): the exchange it was kept for and each trader's strategy, per trader and coin what it is doing
there (`DesiredRow`), the engine keys it already acted on (`seen`), halts, fills already reported,
and the last snapshot taken (with whom the engine followed). Written whole on each change (a
temporary file, then renamed). A lock file next to it holds the process id: one copy per file. A
file kept for another exchange is refused (its rows name that exchange's orders). Dry mode without
a `stateFile` keeps it in memory. The event feed (the last 1,000) is kept in memory for
`/v1/events`, and every event is also written to the log at its level (`Store.event`, since
2026-12-11: before that a lost entry left no trace in the journal). Each answer to the engine carries
the events since the last one (`takeReport`: at most 50, the newest, after a note of how many were left
out) and each sub-account's equity (the reconciler reads the balance once a minute, `EQUITY_EVERY_MS`);
the engine posts them to its trade-exec Discord channel and shows them on its Health page (since
2026-12-12, the owner's ask). `errors` stays in the answer for an older engine. **Every `warn` and
`error` event has a reason code** (`src/reasons.ts`, 2026-12-25, the owner's ask: "a short reason code in
the discord messages"), its own field and never part of the text: `reasonOf(error)` names what the
exchange or the connection did (`NET`, `EXCH_DOWN`, `KEY_REFUSED`), and the rest are set where the thing
happens (`PAST_STOP`, `NO_STOP`, `UNKNOWN_ORDER`). An event that ends a failure is `info` with `OK`: a failed
check says when the checks go through again, as a failed read already did. A new warning or error needs a
code, and a new code a row in the README's table (`reasons.test.ts` checks both). Don't add a database: on AWS it
is the always-on cost this design avoids.

### The API
- Every `/v1` route must be signed with the engine's **Ed25519 private key** over
  `timestamp \n METHOD \n path?query \n sha256(body)` (`src/auth.ts`), 30 s window. A copy holds
  only the public key (`enginePublicKey` in `config.json`, not a secret), so one copy, or its leaked
  settings, can't send another copy a trade. `/health` says only up or not.
- A snapshot is taken only when its `seq` is above the last one taken (kept in the state file), so
  a captured request can't be played again. The engine's `seq` is its clock in milliseconds.
- Before any signature is checked (anyone on the internet can reach a copy): a body over 1 MiB is
  cut off as it streams in, with or without a Content-Length (Hono's `bodyLimit`), and a refused
  request is answered 401 but logged at most once a minute, the rest counted (`notLoggedSinceLast`).
  Nothing a stranger sends reaches zod.
- It binds to the config's `host` (127.0.0.1). Beyond the machine, TLS goes in front of it (Caddy,
  `docs/Caddyfile.example`, or a tunnel): the engine sends plain http only to its own machine.
- `src/contract.ts` and `src/auth.ts` are copied in localLambdas `exec/`; change both copies
  together (they must stay identical), and bump `CONTRACT_VERSION` for a change the other side can't
  read. Contract v3 (2026-12-09): `followed`, books by strategy, and the answer's `exchange` and
  per-account `strategy` (since 2026-12-10, when the top-level one went) and `followed`; since
  2026-12-15 a resting entry's optional `tp` (no version bump: a copy from before drops it, and an
  engine from before sends none, which this copy takes as "wait for the paper position's"); since
  2026-12-17 each position's and entry's optional `risk`, his R (no bump either: a copy from before
  drops it and sizes as before, and this copy refuses new entries from an engine that sends none).

## How a snapshot is followed (`src/converge.ts`)
The newest snapshot's book for each trader's strategy (`traders[trader][account.strategy]`) is applied
per trader in his sub-account's queue, at once when it arrives and again every pass (so a step that
failed is tried again), coin by coin. Each step reads the exchange for the coin first and does only
what is still needed. Keys are the engine's decision ids: an entry keeps its key when it fills and
becomes a position.
- **A new paper position**: entered at the market (worked, above) when it opened less than
  `maxEntryAgeSeconds` (300) ago, the snapshot is fresh (`snapshotStaleSeconds`, 90),
  and the sub-account is ready and not halted. Each key is acted on once (`seen`): an entry refused
  or given up is never sent again.
- **A resting entry**: a limit at his price with its stop attached (post-only ones kept off the
  other side of the book, priced from the order book's best bid and ask, never a ticker that can lag
  it). When it fills in the paper book, the coin follows the position. **Its take-profit goes on as
  soon as it fills here** (the owner's ask of 2026-12-15): the snapshot's entry carries the take-profit
  its book's plan rests once it fills at that price (`tp`: 1R from it on `one-r-and-out`, or his last
  target when nearer; his last target on `copy-him`), kept in the coin's row (`DesiredRow.tp`) and put on
  by the reconciler on the pass that sees this copy's fill, whole or part, reduce-only for what is held
  and grown as more fills (`ensureTp`). Before it, a copy whose limit filled before the paper book's
  held its stop alone until the paper position showed: 16 minutes on ryukxbt's demo copy on
  2026-12-14. A changed `tp` is followed while it rests (`setTakeProfit`); once the paper position
  shows (or fills while this copy's limit still rests), its `tp` takes over through the usual path. An
  entry without `tp` (an engine from before) is placed with none, as before. **A post-only entry the
  exchange cancels on arrival** because the book moved through it (BloFin's
  `cancel_by_post_only_depth`) is not dropped: it is entered at the book as a worked entry (above),
  anchored at the paper's price, and followed when the paper book fills (`placeLimit` in
  `converge.ts`; the owner's ask of 2026-12-11, after both of ryukxbt's demo entries that day were
  lost this way). Crossed means the order itself, looked up by its id, is cancelled with nothing
  filled (`crossedOnArrival` in `executor.ts`, up to 5 looks 0.5 s apart): BloFin demo lists a new
  order about a second late, so an order not listed yet is taken as placed and left to the
  reconciler. A worked entry between its orders is never taken for a lost one.
- **A trade the copy misses** (a limit entry refused, a worked entry given up, a resting entry gone
  from the exchange with nothing held) is an `error` event: it reaches the engine's health channel.
- **An error that stays is said once** (2026-12-11, after a key refused for its IP was said on every
  pass and snapshot, four times every 30 s): converge's "could not read the sub-account" and a coin's
  "tried again next pass" are said again only when the text changes, and their end once (an `info`
  event; `Account.convergeErrors`), as the reconciler's `lastError` already was. A key BloFin refuses
  stays refused for the life of the process (`KeyRejected`): fix it on the exchange, then restart.
- **Sizes: each copy works out its own** (`src/sizing.ts`, the owner's rule of 2026-12-17: "this
  service should calculate its own position size given its own params and the entries, stops, tps
  from the engine"). From the snapshot it takes the trade only: the entry (a limit's price, or the
  engine's price for an entry at the market, `anchor`), the stop, the leverage and his `risk` in R
  (the R he typed, 0.1 to 1; 1 when he gave none; one over 1 is taken as 1). Never the paper's size or
  its book's `equity`. The size is the one whose stop hit costs the trader's `riskPercent` of the
  sub-account's equity × his R, all in: the move to the stop's fill (`COSTS`: 0.05%
  past the stop on BTC and ETH, 0.15% on any other coin), the entry's fee (maker on a post-only order
  or a worked entry, taker on any other limit) and the stop's taker fee, at the exchanges' standard
  rates (0.02% and 0.06%), floored to the exchange's lot; under the minimum, refused. An entry with no
  `risk` (an engine from before 2026-12-17) is refused, an `error` event; what is held is still
  followed. Tests run with `NO_COSTS` and 1%, so the flow tests' 1R trades (10 USDT of 1,000) come out round.
  Until 2026-12-17 a copy took the paper's size × its equity ÷ the paper book's, so it carried the
  paper's own allowances, and its caps' shrinking too. **The risk per trade** (`riskPercent`, the
  owner's asks of 2026-12-17: a small account may want to risk more than 1% a trade, and a trader's
  typed R still scales it down): per trader in `config.json`, required with no default (every person
  states it; the setup guide asks for it), above 0 and at most `MAX_RISK_PERCENT` (30, the owner's
  choice); at 3 a full-size trade of his risks 3% of the sub-account and his typed 0.5R 1.5%. It
  replaced the same day's `riskMultiple` (a multiple of a fixed 1%: the same number, less plainly
  put), which the config now refuses as an unknown key. The same leverage and stop as the paper, so
  only the size and the margin grow: the margin is about `riskPercent` ÷ (stop distance × leverage) of
  the equity, so the higher the percent, the more entries `maxMarginShare` shrinks.
  An entry whose margin and fee (`ENTRY_FEE_ROOM`, 0.1%) are over `maxMarginShare` of equity, or over
  what is available, is shrunk to fit (it then risks less, never more), and refused only when not even
  the smallest size fits: until 2026-12-17 one over `maxMarginShare` was refused. Refused too: the
  price past the stop. The coin keeps `full` (contracts entered) for `refSize` (paper
  coins): when the paper book holds `size`, the copy holds `full × size ÷ refSize`, so a part he
  took is the same share here. Once the paper book's own entry fills, `refSize` is what it entered
  (since 2026-12-15): the engine sizes its entry when it places it, at its next bar's open, so it can
  differ a little from the planned entry this copy's limit was sized from, and that difference is no
  part he took (it was closed as one on 3 of ryukxbt's 7 demo trades on 13–14 Dec). **A copy never adds to a position** (the owner's rule, 2026-12-11;
  the paper engine makes no adds today: its `add` event is phase D's, and no account has an add
  fill): when the paper book's `entered` grows, it is a `warn` event, nothing is sent, and what is
  held stands for the paper size after the add, so a later part is the same share. An entry only
  ever opens a position (`placeEntry` refuses a coin already held).
- **Stop and take-profit** follow the paper position's (the take-profit is the paper's nearest
  order that closes all that is left).
- **His steps come before the engine plays them** (since 2026-12-15): the engine sends a snapshot as
  soon as he closes, takes a part or moves his stop, showing what its next bar will certainly do. His
  close is the position gone, in `closed` as `MESSAGE` (the owner's close `MANUAL`), so the copy joins
  the book first instead of crossing it; a part is the smaller size; a stop moved closer is the new
  stop. Nothing here changed for it: a snapshot is followed the same whenever its change was made.
- **Gone from the paper book**: what the exchange holds is closed and the entries on the coin
  cancelled. A position the exchange's own stop or take-profit closed first stays closed.
- **What it never does**: touch a trader the snapshot doesn't name, or his book for another
  strategy; move anything after a restart before the engine's first snapshot; place a new entry from
  a stale snapshot (exits still run).

## The exchanges

Checked against the rules below (step 1 of "Adding an exchange") from each exchange's API docs on
2026-12-10/11, at the owner's ask for "the top 5 exchanges" so whoever runs a copy has a choice.
BloFin's client has traded on BloFin's demo beside the engine since 2026-12-10, and passed the 19-step
suite (`SUITE_VERSION` 2) there on 2026-12-17, after two fixes its first run found ("Only BloFin's
client is trusted"). MEXC's was written on 2026-12-17 at the owner's ask ("build this so it works for
people who are allowed to use mexc"), from its futures API docs read that day, and passed its 15-step
suite on live the same night on the owner's machine (ryukxbt's account), on the third run: the first
two found the 5 USDT minimum and the one-way close sides (the MEXC row below). Bybit's, Bitget's and
KuCoin's have run only against their fakes.

| Exchange | State | Why |
| --- | --- | --- |
| BloFin (`blofin`) | Registered | The first; on BloFin's demo beside the engine since 2026-12-10, the exchange suite (19 steps) passed there 2026-12-17 |
| Bybit (`bybit`) | Registered; a copy runs on it only after the exchange suite passes on its machine | V5, linear USDT perpetuals, Unified account on the global site only. To prove on its demo: the `PartialStopLoss` an entry leaves (one per piece or one that grows), whether amending a partly filled entry's stop is refused (110059), post-only and reduce-only refusals, `query-api` on a demo key |
| MEXC (`mexc`) | Registered; a copy runs on it only after the exchange suite passes on its machine, on live (no futures demo: real fees, the owner's yes for his own) | Contract API v1, USDT perpetuals. Its attached stop starts only after a full fill, so entries are fill-or-kill (`fillOrKillEntries`). One stop order per position (5005), moved in place. Stop orders carry no client id; fills carry no externalOid; ids longer than a JavaScript number (`parseLongIds`, `Num`). Its futures API needs KYC and an application; its terms exclude Canada and the US. Says nothing of a key (account, IPs, expiry): `keyInfo` only proves the key is accepted. **Proven on live, 2026-12-17** (the suite's three runs): no order worth under 5 USDT (7008; `MIN_ORDER_USDT`, the instrument's `minNotional`, `smallestAt`: 1 contract of BTC was 4.46 USDT); in one-way mode a close is side 1 or 3 with `reduceOnly: true`, and sides 2 and 4 are refused (2001 "Order direction error": the second run's close failed and left a position, which its stop step then unprotected, so that step now checks the position is gone and the clean-up puts a stop on one it can't close); a fill-or-kill entry under the price is cancelled with nothing filled and found by its externalOid; a used externalOid refused; the attached stop on the position from the fill, moved in place; a reduce-only take-profit rests and cancels; the stop runs at the market; fills listed newest first with their ids; a reduce-only order with no position refused (2009); a made-up key refused (402). Live for ryukxbt on the owner's machine since 2026-12-18 05:01 UTC: unit `trade-exec-mexc` (`~/.config/trade-exec/mexc-live.json`, IPv4, port 8798), `home-mexc` in localLambdas' `EXEC_TARGETS`; no trade copied yet |
| Bitget (`bitget`) | Written, **not registered** | Classic v2 "mix". Its help pages say a limit's preset stop starts only once the order has filled completely: a part filled would be unprotected, against the first rule. Registered only after a demo test with a partly filled entry shows otherwise, and the owner's yes. Also: a `clientOid` is unique only while the order is open; UTA sub-accounts can't use v2 |
| KuCoin (`kucoin`) | Written, **not registered** | Unified Trading Account v2. No hard rule fails on its docs, but it has no demo: the first conformance run is on live (real fees), which needs the owner's yes; the API is VIP1 and above only. To prove: whether a reduce-only take-profit is refused while a stop covers the whole position (116219), what a partly filled entry's stop becomes, whether the amend keeps our `clientOid` |
| OKX | Not written | A whole-position stop only through `/api/v5/trade/order-algo`, an algo endpoint: the owner chose to skip OKX rather than allow it (2026-12-11) |
| Binance, Gate, BingX, Phemex, Hyperliquid, KuCoin classic | Not written | Binance: no stop attached to a futures order. Gate, BingX, KuCoin classic: an entry's stop can't be moved. Phemex: an add can't carry a stop, sub-account keys are the master's. Hyperliquid: no stop on a part filled, keys can't be limited to one sub-account, no IP binding |

No exchange that keeps the rules serves the United States, Ontario or UK retail derivatives; most
exclude all of Canada (BloFin's terms of 2026-07-03 included, and MEXC's).

The fakes of Bybit, MEXC, Bitget and KuCoin are built on `src/exchanges/sim.ts` (`SimExchange`):
balances, fees, limits that fill as `setPrice` moves through them, fill-or-kill orders, attached stops
(one per position, one sized to each fill, or one only once the whole order filled: `whole-fill`),
position stops, client ids kept for ever or only while open. Use it for the
next exchange's fake.

## Adding an exchange
Everything outside `src/exchanges/` talks to an `Exchange` (`src/exchange/types.ts`) and the
neutral errors (`src/exchange/errors.ts`), so another exchange is one client, one factory and one
line in the registry. Work in this order, and stop to ask the owner where it says so.

**1. Check the exchange can keep the rules** (from its API documentation, before any code). It must
have all of these; if one is missing, stop and tell the owner, never work around it:
- USDT-margined linear perpetuals; one-way (net) position mode and isolated margin, settable by API.
- **A stop-loss attached to a limit order** (and to a post-only one), run at the market when it
  triggers, that protects whatever part of the order fills. No attached stop, no exchange. Where it
  protects only an order filled whole, the exchange may still be used with fill-or-kill entries
  carrying the stop (`fillOrKillEntries`, as MEXC's client), if its fill-or-kill orders take one.
- Amending a resting order's attached stop-loss (`moveEntryStop`); a stop-loss on a whole position
  (`placeStop`); reduce-only limits; post-only limits; cancelling each.
- **The order book's best bid and ask, read now** (`ticker`'s `bid` and `ask`): every post-only
  order is priced from them. Where the exchange's ticker can lag its book (BloFin's does, a tick or
  more about one read in ten), read them from the book, as the BloFin client does.
- Our own id on orders and stops (`clientOrderId`, 32 hex characters), with a way to find an order by
  it, and a refusal of a used one.
- Fills with their own ids; open orders with their attached stop; positions; the balance.
- Sub-accounts with API keys of their own, Read and Trade permissions without Transfer or Withdraw,
  IP binding; and a demo or testnet (else `hasDemo: false`, and the conformance check costs real
  fees on live).
- Its request limits, per IP and per account.

**2. Read before writing**: `src/exchange/types.ts` (the promises at the top are the contract),
`errors.ts`, `guard.ts`, `conformance.ts`, and the BloFin client (`src/exchanges/blofin/client.ts`),
the worked example of every method, its signing, envelopes, retries and error mapping.

**3. Copy the template**: `cp -r src/exchanges/template src/exchanges/<name>`, then rename
`TemplateClient`, `NAME`, `template` and `TEMPLATE`. Fill in:
- `URLS`: the live and demo base addresses, constants. No setting, variable or argument changes
  them.
- `ALLOWED`: each endpoint the client calls, as `METHOD path`, and nothing else; never a transfer,
  withdrawal, close-position, batch or algo endpoint.
- `request`: signing from the exchange's docs, the key only in the object; refuse anything off
  `ALLOWED`; run `assertBody` on every order body before signing; retry reads on 429, 5xx and
  timeouts; never resend a write (throw `Uncertain`); count `requests`.
- `assertBody`: the two rules on the exact body: a limit or post-only type with a price, and the
  stop-loss fields present (and a market stop) unless reduce-only.
- Each method, translating both ways: `COIN-USDT` names, sizes in contracts (`contractValue` 1 and
  the coin's step as `lotSize` where orders are sized in the coin), signed positions (+ long),
  order states, the attached stop on open orders, the stop-losses resting on positions (including
  the one an entry left when it filled), fills newest first. `connect(venue, null)` must still read
  public data (instruments, tickers): dry mode prices its simulation with it.
- Errors: a refused key → `KeyRejected` (then nothing more is sent: `keyRejected` true); a used
  `clientOrderId` → `DuplicateClientId`; rate limits, clock skew, maintenance → `Busy`; a write
  whose answer was lost → `Uncertain`; any other refusal → `ExchangeError` with the exchange's code
  and message (never a whole answer). A cancel of something filled, cancelled or unknown answers
  `'gone'`.
- Rate limits: the factory's `ipRequestsPerMinute`, and one gate per sub-account in `connect`
  shared by `client` and `quiet` (`src/exchange/gate.ts`; `quiet`, the reconciler's, waits).

**4. The factory** (`index.ts`): `name` (lower case, the config's `exchange` value), `label`,
`hasDemo`, `ipRequestsPerMinute`, `envPrefix` (its name upper-cased), `keyParts` (`KEY`, `SECRET`,
and `PASSPHRASE` or whatever else its keys have). Then one line in `EXCHANGES`
(`src/exchange/registry.ts`).

**5. Tests**, in `src/__tests__/exchange-<name>.test.ts`: a fake of the exchange's REST API behind
`fetch` (on `src/exchanges/sim.ts`, like `exchanges/bybit/fake.ts`: instruments, ticker, key info, balance, modes, positions,
orders with their attached stop, position stop-losses, fills, prices moved by `setPrice` that fill
limits and run stops), and `runConformance` over the new client and that fake, every step passing
and `suitePassed` true, with a client on made-up keys as `stranger` and `moveMarket` taking the
fake's price through the stop (`suiteAgainst` and `madeUpKeys` in `helpers.ts`), and the instrument
flat after; its codes mapped to the error kinds; an order without a stop, and a
market order, refused with `requests` still 0. Update the test that lists `EXCHANGES`
(`exchange.test.ts`). `pnpm test` and `pnpm typecheck` pass.

**6. Docs**: the exchange and its key names in `README.md` ("Exchanges", "Keys and secrets",
"Settings"), its key lines in `.env.example`, and this file's tables ("The exchanges", "Files"). Its keys go in `.env`; anything else it needs is a
field in `config.ts` (and `config.example.json`), never another variable.

**7. On the exchange itself, by the person, never with a key in the conversation**: demo
sub-accounts and demo keys in `.env`, `"exchange": "<name>"` and `"mode": "demo"` in `config.json`, then `pnpm check`
(the keys, and the missing suite pass as a problem), `pnpm setup-accounts -- --yes`, and
`pnpm conformance -- --trader <trader> --yes`: every step must pass, and the pass is recorded, which
lets the service run on that exchange on that machine. A failed step means the client is wrong (or
the exchange can't keep a rule): fix it, never the check. Then days on demo beside the engine before
live. Running the check on live
(`--live`, real fees) or putting a new client on live needs the owner's yes.

What differs between exchanges, and where it goes: instrument names and sizes (the client
translates); hedge mode on by default (`setModes`); leverage per side or per instrument
(`setLeverage`); how a filled entry's stop shows (as a position stop-loss: `stops` lists it);
`clientOrderId` rules (length, characters, how long the exchange remembers one). The engine prices
everything on BloFin, so the stop and take-profit are BloFin's prices, and a coin the other exchange
doesn't list is refused per entry (an error event), not by the client.

## Files

| File | Role |
| --- | --- |
| `src/main.ts` | The commands: `serve` (checks, then the API and the pass), `check`, `status`, `keys`, `setup`, `verify`, `conformance`, `ready`; exit codes |
| `src/keys.ts` | `pnpm keys`: each trader's `.env` lines and whether each is set, never a value |
| `src/config.ts` | The settings from `config.json` (`loadConfig`, `loadSettings`: zod, strict, every problem at once), each trader's strategy and `riskPercent`, the engine's public key |
| `src/env.ts` | `.env` (the exchange keys only), `leftoverVariables`, `ConfigError` and `EX_CONFIG` |
| `src/net.ts` | `pinIpFamily`: every connection over the config's address family only; `pinSource`: from its `sourceAddress` only, and `awaitSource`, the start's wait for that address |
| `config.example.json`, `.env.example` | Every setting with its default; every followed trader's key lines, empty |
| `src/build.ts` | One account per trader: his key from `.env` (or a simulated sub-account in dry mode); `refreshDryPrices`, dry mode's prices before each pass |
| `src/preflight.ts` | The check before the start: every trader's sub-account, its key and modes; the request budget; the last follow list |
| `src/proofs.ts` | What this machine has proven (`proofs.json`): each exchange client's suite pass and each trader's last key test; the gate for any exchange but BloFin (`provenProblem`, `refuseUnproven`) |
| `src/ready.ts` | `pnpm ready`: every check before a copy's line goes to the engine's owner, then the line; `Probe` (the commands, DNS and HTTP it uses) |
| `src/verify.ts` | The key test (`pnpm verify`): an order with its stop-loss far from the price, placed and cancelled on every sub-account (`runConformance` with `fills: false`); the time of a price read |
| `src/contract.ts`, `src/auth.ts` | The snapshot, the strategies and the answer; the Ed25519 signature (copied in localLambdas) |
| `src/server.ts` | Hono routes |
| `src/service.ts` | `ExecService`: takes snapshots, the followed and book checks, one queue per sub-account, the pass, halt, status, holdings |
| `src/converge.ts` | A trader's sub-account moved toward his paper book, coin by coin |
| `src/executor.ts` | The orders behind each change: entries, stops, take-profits, closes |
| `src/sizing.ts` | A copy's own size for an entry from the trader's `riskPercent` and his R: the fees and slippage it allows (`COSTS`; the tests' `NO_COSTS`), `riskSize` |
| `src/working.ts` | Limits at the market price: an entry or a close worked at the book until done; on a `fillOrKillEntries` exchange, entries as fill-or-kill limits sent when the book is at the price (`fillOrKillPrice`) |
| `src/reconcile.ts` | The pass after converge: protection, the limits being worked, strangers, clean-up, fills and positions to the feed |
| `src/store.ts` | The state file, its lock and claim, and the event feed in memory |
| `src/exchange/types.ts` | `Exchange`, its neutral types and the promises every client keeps; `ExchangeFactory` |
| `src/exchange/registry.ts` | `EXCHANGES`, `connectAccount` (every client guarded), key variable names |
| `src/exchange/guard.ts` | The stop-loss rule and the limit-only rule; `guarded()` |
| `src/reasons.ts` | The reason codes on warnings and errors, and `reasonOf` (an error's code) |
| `src/exchange/errors.ts`, `gate.ts`, `instruments.ts` | The error kinds; request spacing; contract sizes and price steps |
| `src/exchange/conformance.ts` | The exchange suite: 19 steps of a client on the exchange itself, 15 where entries are fill-or-kill (`STEPS`, `suiteSteps`, `FILL_OR_KILL_STEP`, `SUITE_VERSION`, `suitePassed`; `pnpm conformance`); a moved entry stop must keep our client id. With `fills: false`, only the steps where nothing can fill, then the clean-up (`pnpm verify`); `markSuiteFills`, its fills marked as already reported in the state file |
| `src/exchanges/blofin/` | BloFin: the signed client (`client.ts`: allow-list, body check, codes), the factory (`index.ts`), the simulator for tests and dry mode (`fake.ts`) |
| `src/exchanges/bybit/` | Bybit V5: the signed client (`client.ts`: `ALLOWED`, `assertBodyBybit`, codes, the IP's 10-minute ban after a 403), the factory, the fake (`fake.ts`, on `sim.ts`) |
| `src/exchanges/mexc/` | MEXC's futures API: the signed client (`client.ts`: `ALLOWED`, `assertBodyMexc`, codes, fill-or-kill entries, the one position stop moved in place, long ids), the factory (live only), the fake (`fake.ts`, on `sim.ts`) |
| `src/exchanges/bitget/`, `src/exchanges/kucoin/` | Bitget Classic v2 and KuCoin UTA: client, factory and fake each, written and tested, **not registered** ("The exchanges") |
| `src/exchanges/sim.ts` | `SimExchange`: the simulated exchange the newer fakes are built on (fill-or-kill, and `whole-fill` attached stops for MEXC) |
| `src/exchanges/template/` | The skeleton of a new exchange's client and factory (not registered) |
| `src/__tests__/` | `startup` (settings and the sub-account check), `net` (the address-family pin, on loopback), `strategy` (books, followed), `exchange` (conformance, guard, errors), `exchange-bybit`, `exchange-mexc`, `exchange-bitget`, `exchange-kucoin` (each client against its fake; MEXC's also the service following a trade with fill-or-kill entries), `stopRule`, `flow`, `server`, `store`, `gate`, `verify` (the key test against the fake), `proofs` (the records and the gate), `ready` (each check, the line, and the real probe against a running copy) |
| `systemd/trade-exec.service`, `docs/Caddyfile.example` | The user unit (exit 78 not restarted); HTTPS in front of a copy |
| `docs/agent-setup.md` | The steps an AI agent follows to set up a person's copy, ending with the line they send the engine's owner |
| `.claude/settings.json` | Claude Code may not read or edit `.env` (a deny rule) |
| `reference/localLambdas-exec-2026-12-07/` | The first attempt (a venue process inside localLambdas): on the owner's machine only, gitignored, not shared |
