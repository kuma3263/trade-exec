/**
 * Which address family every connection from this process leaves by: `ipFamily` in config.json,
 * IPv6 by default (the owner's choice, 2026-12-12: the home copy's keys are bound to its IPv6 address
 * only). A machine without IPv6 sets `ipv4`.
 *
 * An exchange key is bound to IP addresses, and a machine with both IPv6 and IPv4 reaches an exchange
 * that has both (BloFin and Bybit sit behind Cloudflare) by either one. Left alone, Node tries IPv6
 * first and quietly takes IPv4 when IPv6 fails or is slower than 250 ms to connect ("happy
 * eyeballs"). A key bound to only one of the two addresses is then refused now and then (BloFin's
 * 152406, "Your IP is not included in your API key's IP whitelist"), and a refused key sends nothing
 * more until restart: on 2026-12-12 at 00:13 UTC the home copy's ryukxbt client went out over IPv4
 * once, its key (bound to the IPv6 address) was refused, and both his calls of that day were missed.
 *
 * Pinned, every connection asks DNS for the chosen family's address first and tries that one
 * address only: a failure there is a network error, tried again like any other, never a request
 * from the other address. A host with no address of that family is still reached by the other.
 *
 * Within the family, `sourceAddress` in config.json pins the one address every request leaves from
 * (`pinSource`). A machine on a home network has more than one, and Linux sends from the newest: on
 * 2026-12-15 at 09:10 UTC the home router restarted, its DHCPv6 server gave the home copy a new
 * address in place of the old one, and BloFin refused ryukxbt's key, bound to the old one, until
 * trade-exec was restarted. The address a machine builds itself from its network's prefix (SLAAC with
 * stable privacy, the /64 one not marked "temporary") came back the same; a key bound to it is
 * refused only when the provider changes the prefix. With `sourceAddress` set, no request reaches a
 * host of the other family, and while the address is not on the machine (the network down) every
 * request fails as a network error, tried again like any other.
 */

import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { Agent, setGlobalDispatcher } from 'undici';
import { sleep } from './util';

export const IP_FAMILIES = ['ipv4', 'ipv6'] as const;
export type IpFamily = (typeof IP_FAMILIES)[number];

/** Pins every later connection of this process to `family`. Call once, before anything connects. */
export function pinIpFamily(family: IpFamily): void {
  net.setDefaultAutoSelectFamily(false);
  dns.setDefaultResultOrder(family === 'ipv6' ? 'ipv6first' : 'ipv4first');
}

/** "IPv4" or "IPv6", for messages. */
export const familyLabel = (family: IpFamily): string => (family === 'ipv6' ? 'IPv6' : 'IPv4');

/** Pins every later request of this process (Node's `fetch`) to leave from `address`. Call once, before anything connects. */
export function pinSource(address: string): void {
  setGlobalDispatcher(new Agent({ localAddress: address }));
}

const interfaces = () => Object.values(os.networkInterfaces()).flatMap(list => list ?? []);

/** This machine's addresses of `family` with their prefix length ("2001:db8::1/128"), loopback and link-local left out. */
export function machineAddresses(family: IpFamily): string[] {
  return interfaces()
    .filter(info => info.family === familyLabel(family) && !info.internal && !/^fe80:/i.test(info.address))
    .map(info => info.cidr ?? info.address);
}

/** Whether `address` is on one of this machine's interfaces (written any way: "::1" is "0:0:0:0:0:0:0:1"). */
export function onThisMachine(address: string): boolean {
  const type = net.isIP(address) === 6 ? 'ipv6' : 'ipv4';
  const wanted = new net.BlockList();
  wanted.addAddress(address, type);
  return interfaces().some(info => info.family === familyLabel(type) && wanted.check(info.address, type));
}

/**
 * Waits for `address` to be on this machine (the network may still be coming up: 2, 4 and 8 s), then
 * throws, naming the addresses it has. Not a ConfigError: like the exchange not answering, it exits 1,
 * and systemd tries again.
 */
export async function awaitSource(address: string, family: IpFamily, wait: (ms: number) => Promise<void> = sleep): Promise<void> {
  for (let attempt = 1; !onThisMachine(address); attempt += 1) {
    if (attempt >= 4) {
      const now = machineAddresses(family);
      throw new Error(`sourceAddress ${address} is not on this machine (its ${familyLabel(family)} addresses now: ${now.length ? now.join(', ') : 'none'}). While the network is down this is tried again; if your provider changed your network's prefix, set "sourceAddress" in config.json to the new stable address and bind each key to it (README, "Keys and secrets")`);
    }
    await wait(2_000 * 2 ** (attempt - 1));
  }
}
