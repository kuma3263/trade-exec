# Setting up a copy: the steps for an AI agent

You are helping a person set up their own copy of trade-exec. It is done when:

1. their copy runs as a service on a machine that is always on, in **dry** mode (simulated
   sub-accounts: no keys, no money);
2. it answers at an **HTTPS address** the engine can reach, `pnpm ready` has nothing left marked
   `FAIL`, and you have given the person the line it prints, to send the engine's owner;
3. once the owner has added it, the engine's first snapshot has arrived (`/health` shows a number
   in `snapshotAgeSeconds`).

Exchange keys (demo first, then live) come after that, when the person asks for them (step 7).
`README.md` explains every step; this file gives the order, what to ask, and what to check.

## What you never do

- **Never open, read, print, grep or copy `.env`**, and never ask the person for a key, a secret or
  a passphrase, not even "to check it". They type keys into `.env` themselves, in an editor.
  `pnpm check` and `pnpm status` say what is wrong with a key without showing it. If they paste a
  key into the chat anyway, tell them to delete that key on the exchange and make a new one.
- Never sign in anywhere for them (the exchange, Tailscale, Cloudflare, AWS), never make an
  account, a sub-account or an API key, and never move money. Say where to click; they do it.
- Never turn on real money. `"mode": "live"` and `--live` are the person's own decision, after days
  on demo (README, "Before real money"), and only when they ask for it in so many words.
- Ask before: anything with `sudo` (Node, Tailscale, Caddy), opening a port or changing a firewall,
  `pnpm setup-accounts -- --yes` (changes each sub-account's position and margin modes),
  `pnpm verify -- --yes` (places and cancels one order per sub-account, far from the price), and
  `pnpm conformance -- --yes` (the exchange suite: 2 to 10 minutes, buys and sells the smallest size
  two or three times, so a few fees). Both of the last two need the service stopped first.
- Never commit `config.json`, `.env` or the state file. Never send anything to the engine's owner
  yourself: give the person the text, and they send it.

## 0. Ask first

Ask all of these at once, before running any command:

1. **Where will it run?** This computer (Linux, always on), or an AWS Lightsail server (README, "Set
   up on AWS Lightsail", and "On AWS Lightsail" below). A laptop that sleeps misses trades. On macOS
   it runs only in a terminal that is kept open.
2. **A name for the copy**: letters, digits, `.`, `_` and `-`, at most 40 characters (a first name
   will do). The engine's owner sees it in alerts.
3. **Which exchange**: BloFin or Bybit, and the country they live in. Each exchange's country rules
   are in README, "Exchanges". Point them there; whether they can use it is their call. BloFin is the
   one the engine's owner trades with. Bybit's client has only been tested against a simulation:
   before the copy can trade on Bybit, even on demo, it must pass the exchange suite on Bybit's demo
   (step 7). A dry copy on Bybit can still be set up and connected now.
4. **Which traders, each with a strategy**: `one-r-and-out` or `copy-him` (README, "The
   strategies"). Show them the names from README, "The traders and their keys": a name goes in
   `config.json` exactly as written there. If they want one who isn't there, the engine's owner has to
   follow him first. After the first snapshot the log names every trader the engine runs.
5. **How much to risk per trade, for each trader** (`riskPercent`, required: the copy won't start
   without it, and there is no default, so never pick one for them). The copy sizes each trade
   itself, so that a full-size trade of that trader loses this % of his sub-account if its stop is
   hit, fees included; when the trader says "risking 0.5R", half of that. Ask in USDT: "how much may
   one of his full-size trades lose?", and how much they will put in that sub-account. Then
   `riskPercent` = that USDT ÷ the balance × 100 (10 USDT on 300 is 3.33: write 3.33). Above 0, at
   most 30. Before writing it down, tell them:
   - several of his trades can be open at once, each risking that much (three at 3% is 9%);
   - from a few % up, many entries need more than half the sub-account as margin and go in smaller,
     so they risk less than asked (README, "Your risk per trade"). If they want those in whole, they
     can raise `maxMarginShare` (at most 1), which leaves less room for the next trade;
   - for a first week on demo, 1 is a sensible start; it can be changed later with a restart.
6. **An HTTPS address**: do they own a domain? On a home machine without one, use Tailscale Funnel
   (step 5, A).

## On AWS Lightsail

The person does the console part; you tell them where to click (README, "Set up on AWS Lightsail",
step 1):

1. **The region**: Tokyo (`ap-northeast-1`) for BloFin, Singapore (`ap-southeast-1`) for Bybit, never
   a US region (README, "Which AWS region").
2. An Ubuntu 24.04 instance, the 1 GB plan; a static IP attached to it; the firewall left with SSH
   only, restricted to their own IP (with Caddy instead of Funnel, also 80 and 443); and its SSH key
   downloaded (Account → SSH keys, the default key of that region).

Then you work from the person's computer: run each step below on the server with
`ssh -i <their key file> ubuntu@<the static IP> '<command>'`, and write `config.json` there the same
way (it holds no secret). `.env` is theirs: when it is time for keys, they open their own SSH session
and edit it there (`nano ~/trade-exec/.env`). On the server, also:

- `"ipFamily": "ipv4"` in `config.json`, and each key bound to the static IP;
- if the repository is private, the server can't clone it until it is allowed to: `gh auth login`
  there (the person signs in), or clone it on their computer and copy the folder over with `scp -r`;
- the address: Tailscale Funnel works there as at home (no domain, nothing opened), or Caddy with
  their domain.

## 1. The machine

```bash
node --version      # 22 or newer
git --version
pnpm --version      # if missing: npm install -g pnpm (with sudo when Node came from the system's packages)
systemctl --user status >/dev/null && echo "systemd user services: yes"
```

If Node is missing or too old: on Ubuntu or Debian, NodeSource's 24.x (README, "Set up on AWS
Lightsail", step 2); otherwise nodejs.org. Ask before `sudo`.

## 2. The code

Inside the repo folder (if it isn't cloned yet, clone it from the URL the engine's owner gave them):

```bash
pnpm install --frozen-lockfile
pnpm test
```

Every test must pass. If one fails, stop and tell the person rather than going on.

## 3. config.json, in dry mode

```bash
cp config.example.json config.json
```

`config.json` holds no secret, so you may read and edit it. Set `name`, `exchange` and `traders`
(each with the strategy and the `riskPercent` they gave you: `{ "name": "raizel", "strategy":
"one-r-and-out", "riskPercent": 2 }`), and keep `"mode": "dry"`. `enginePublicKey` is already the
engine's: change it only if the owner gives a different one. On Lightsail, also set `"ipFamily": "ipv4"`. At home, set `"sourceAddress"`
now, while nothing depends on it: run `ip -6 addr show scope global` and take the address with `/64`
that is not `temporary` (README, "A stable address for your keys"; `pnpm ready` in step 6 names it
too). Every key is bound to that address later. Then:

```bash
pnpm check
```

In dry mode it needs no keys and should pass. Fix whatever it names (README, "When it won't
start").

## 4. The service

Follow README, "Set up on a home computer", step 4: the systemd user unit, `loginctl
enable-linger`, and the PATH fix when Node came from nvm or fnm. Then:

```bash
systemctl --user is-active trade-exec
curl -s http://127.0.0.1:8797/health
```

`/health` answers with JSON carrying the copy's `name` and `"mode": "dry"`. `snapshotAgeSeconds`
stays `null` until the engine sends a snapshot.

## 5. The HTTPS address

The copy listens only on `127.0.0.1:8797`; keep `"host": "127.0.0.1"`. Pick one of these:

**A. Tailscale Funnel**: no domain needed, nothing opened on the router or the firewall; at home or
on Lightsail. The address is `https://<machine>.<tailnet>.ts.net` and stays the same across
restarts.

1. Install Tailscale: tailscale.com/download, the Linux install script (ask before running it; it
   uses `sudo`).
2. `sudo tailscale up` prints a link; the person opens it and signs in (a free personal account is
   enough).
3. `sudo tailscale funnel --bg http://127.0.0.1:8797`. The first time, it may print a link to turn
   on HTTPS and Funnel for their tailnet: the person opens it and approves, then you run the
   command again. `--bg` keeps it on after reboots.
4. `tailscale funnel status` shows the address. A new address can take a few minutes to answer.

Never turn on a Tailscale exit node on this machine: the exchange would then see a different IP
address from the one its keys are bound to.

**B. Cloudflare Tunnel**: they have a domain on Cloudflare (README, "Set up on a home computer",
step 3).

**C. Caddy**: on Lightsail (README, "Set up on AWS Lightsail", steps 1 and 4), or at home with
ports 80 and 443 forwarded to this machine and a DNS name pointing at it (README, "Set up on a home
computer", step 3).

**D. The engine's own machine**: for the engine's owner only. The address is
`http://127.0.0.1:8797`, with nothing to set up.

Put the address in `config.json` as `"publicUrl"` (no path; a port only if it isn't 443).

## 6. Check everything, then the line for the engine's owner

With the service running:

```bash
pnpm ready
```

It only reads, and checks every part from the settings to the HTTPS address as the engine will reach
it (README, "Connect to the engine"). Go through each `FAIL` line with the person: it says what to
do, and README, "When it won't start", has more. In dry mode a problem with the address the exchange
sees is only a warning, but fix it now: every key will be bound to that address. Run it again until
it ends with `Ready`, then give the person the line it prints, as text they can copy:

```
alice=https://alice-pc.tail1234.ts.net
```

Neither part is a secret. The owner adds the line to the engine's `EXEC_TARGETS` and restarts the
engine. The person sends it themselves; you don't.

If the only `FAIL` is that this machine got no answer from its own address, the person's router may
not loop back to the machine behind it (port forwarding at home). `pnpm ready` then says how to check
from a phone with Wi-Fi off, and still prints the line: if the phone shows the copy's `/health`, the
line can be sent.

Once the owner says it's in, wait 30 seconds, then:

```bash
pnpm ready                                       # the engine's last snapshot came … s ago
journalctl --user -u trade-exec -n 30 --no-pager
```

What the log can say:

- `request refused`, `why` `not signed`, at the moment `pnpm ready` ran: its own unsigned request,
  to see that `/v1` reaches the copy. Expected.
- `request refused` with another `why`: the snapshot's signature didn't check out. Usually
  `enginePublicKey` in `config.json` isn't the engine's: ask the owner for it (in localLambdas,
  `npm run exec:keygen` prints it), put it in, and restart. A clock more than 30 seconds off does
  the same: `timedatectl` should show `System clock synchronized: yes`.
- `the engine runs a trader this copy does not follow`: names a trader they could add.
- An error naming a trader from `config.json` whom the engine doesn't follow: the name is misspelt,
  or the engine stopped following him. Correct it and restart.

The setup is done. A dry copy trades simulated sub-accounts, so the person can watch it follow the
engine for a while with no money involved.

## 7. Later: demo keys, then live

Only when the person asks, one step at a time:

1. **Demo.** On the exchange, in its demo mode, they make one sub-account per trader, and in each
   sub-account one API key: Read and Trade only, bound to the address `pnpm ready` shows under "The
   address the exchange sees" (the `sourceAddress` of step 3 at home, the static IP on a server;
   README, "A stable address for your keys"). Suggest naming each sub-account after its trader, so
   they can tell them apart. Run `pnpm keys -- --demo` and show them what it prints: for each trader
   in `config.json`, the exact `.env` lines his key goes on (`BLOFIN_DEMO_RAIZEL_API_KEY`, …) and
   whether each is set. It prints names, never a value, so you may run it as often as you like. If
   there is no `.env` yet, run `cp .env.example .env && chmod 600 .env` (it has every followed
   trader's lines, empty), then let them type each key on its trader's lines, from that trader's own
   sub-account. Run `pnpm keys -- --demo` again: every line `set`.
   After that: `"mode": "demo"`, `pnpm check`, `pnpm setup-accounts -- --yes` (ask first),
   `pnpm check` again, then `systemctl --user restart trade-exec`. Check that the copy's `/health`
   now answers `"mode":"demo"`: until `config.json` says `demo` and the service restarts, the copy
   stays dry and simulates every trade, whatever keys `.env` holds. Demo keys always go with `demo`,
   never `live` (AGENTS.md, "Which mode goes with which keys").

   **On any exchange but BloFin** (Bybit), `pnpm check` lists one more problem, whatever the keys
   say: the exchange's client must first pass the exchange suite on that exchange's demo, on this
   machine, and the copy won't start until it has. Once the keys and modes are right, with the
   person's yes and the service stopped:

   ```bash
   pnpm conformance -- --trader <one of their traders> --yes
   ```

   2 to 10 minutes on that one sub-account, a few fees in demo money. Every step must say `ok`; the
   pass is recorded, and the copy may then run on that exchange. A step that waits for the price to
   reach a stop can fail as "not proven" in a very quiet market: run it again later. Any other `FAIL`
   means the client and the exchange disagree: stop there, and tell the person to send the output
   to the engine's owner. Don't change the code to make a step pass.
2. **The key test**, which `pnpm check` can't do: it only reads. Stop the service first
   (`systemctl --user stop trade-exec`: the service cancels any order it didn't place, and the test
   refuses to run beside it), then, with the person's yes:

   ```bash
   pnpm verify -- --yes
   ```

   Each sub-account places a post-only buy of the smallest size 20% under the price with its
   stop-loss attached, moves the stop, and cancels it: nothing fills, no fee. Every line must say
   `ok`. Tell the person what each `FAIL` line says (the exchange's own reason: a read-only key, no
   margin, an account not allowed to trade futures) and what to change on the exchange; run it again
   once they have. It also prints how fast the exchange answers from this machine: on Lightsail it
   should be far under the ~140 ms measured from western Canada (README, "Which AWS region").
   Then `systemctl --user start trade-exec`, and `pnpm ready`: every key `ok`, each with its key test
   passed.

   One thing it can't see: BloFin's API doesn't say whether a key has Transfer ticked. Ask the
   person to look at each key's permissions on BloFin: Read and Trade, nothing else.
3. **Live.** README, "Before real money", and only after days on demo. Before you change either
   switch, tell them what it means: real orders with their own money. Live keys go on each trader's
   `LIVE` lines (`pnpm keys -- --live` prints them and whether each is set), each made in that trader's
   own live sub-account. The key test runs on the live sub-accounts too (`pnpm verify -- --yes --live`, the service stopped), before `--live` goes into the
   service.
