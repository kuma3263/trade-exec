import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { awaitSource, machineAddresses, onThisMachine, pinIpFamily, pinSource } from '../net';

/**
 * 12 Dec: ryukxbt's demo key was bound to this machine's IPv6 address; one connection that Node took
 * over IPv4 instead (IPv6 slow to answer) was refused, and the copy sent nothing more that day.
 * `localhost` has both addresses here, as BloFin's host does: a server on each says which was used.
 */
const both = (await dns.promises.lookup('localhost', { all: true })).map(address => address.family);
const dualStack = both.includes(4) && both.includes(6);

/** Servers on 127.0.0.1 and ::1 (when `v6`) on one port, each answering with its family. */
async function servers(v6: boolean): Promise<{ port: number; close: () => void }> {
  const answer = (family: string) => http.createServer((_, res) => res.end(family));
  const v4 = answer('IPv4');
  await new Promise<void>(done => v4.listen(0, '127.0.0.1', done));
  const port = (v4.address() as AddressInfo).port;
  const six = v6 ? answer('IPv6') : null;
  if (six) await new Promise<void>((done, fail) => six.once('error', fail).listen(port, '::1', done));
  return { port, close: () => { v4.close(); six?.close(); } };
}

/** What three fetches of http://localhost:<port> reached, or the error code. */
async function reached(port: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    try {
      out.push(await (await fetch(`http://localhost:${port}/`)).text());
    } catch (error) {
      out.push(`error ${(error as { cause?: { code?: string } }).cause?.code ?? 'unknown'}`);
    }
  }
  return out;
}

describe.skipIf(!dualStack)('every connection leaves by the address family in the config', () => {
  afterEach(() => {
    net.setDefaultAutoSelectFamily(true);
    dns.setDefaultResultOrder('verbatim');
  });

  it('left alone, Node takes the other family when the first does not answer (how the key was refused)', async () => {
    const up = await servers(true);
    const down = await servers(false);
    try {
      const first = (await reached(up.port))[0];
      // Whichever family it tries first, a host that doesn't answer on it is reached on the other.
      const other = first === 'IPv6' ? 'IPv4' : 'IPv6';
      if (other === 'IPv4') expect(await reached(down.port)).toEqual(['IPv4', 'IPv4', 'IPv4']);
    } finally {
      up.close();
      down.close();
    }
  });

  it('pinned to IPv4, it uses IPv4 though IPv6 answers', async () => {
    pinIpFamily('ipv4');
    const both = await servers(true);
    try {
      expect(await reached(both.port)).toEqual(['IPv4', 'IPv4', 'IPv4']);
    } finally {
      both.close();
    }
  });

  it('pinned to IPv6, it uses IPv6, and fails rather than going out over IPv4', async () => {
    pinIpFamily('ipv6');
    const up = await servers(true);
    const down = await servers(false);
    try {
      expect(await reached(up.port)).toEqual(['IPv6', 'IPv6', 'IPv6']);
      expect(await reached(down.port)).toEqual(['error ECONNREFUSED', 'error ECONNREFUSED', 'error ECONNREFUSED']);
    } finally {
      up.close();
      down.close();
    }
  });
});

/**
 * 15 Dec: the home router restarted and handed out a new DHCPv6 address, Linux sent from it, and
 * ryukxbt's key, bound to the old one, was refused. Linux sends from all of 127.0.0.0/8, so a server
 * on 127.0.0.1 says which of two loopback addresses a request left from (macOS has only 127.0.0.1).
 */
const secondLoopback = await new Promise<boolean>(done => {
  const probe = net.createServer();
  probe.once('error', () => done(false));
  probe.listen(0, '127.0.0.2', () => probe.close(() => done(true)));
});

describe('every request leaves from the config\'s sourceAddress', () => {
  it.skipIf(!secondLoopback)('pinned to an address, every request leaves from it, not the one the machine picks', async () => {
    const server = http.createServer((req, res) => res.end(req.socket.remoteAddress));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const before = getGlobalDispatcher();
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('127.0.0.1');
      pinSource('127.0.0.2');
      for (let i = 0; i < 3; i += 1) expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('127.0.0.2');
    } finally {
      setGlobalDispatcher(before);
      server.close();
    }
  });

  it('knows which addresses are this machine\'s, however they are written', () => {
    expect(onThisMachine('127.0.0.1')).toBe(true);
    expect(onThisMachine('0:0:0:0:0:0:0:1')).toBe(onThisMachine('::1'));
    // 2001:db8::/32 is for documentation: never on a machine.
    expect(onThisMachine('2001:db8::1')).toBe(false);
    expect(machineAddresses('ipv4').some(address => address.startsWith('127.'))).toBe(false);
  });

  it('waits for the address to come up (2, 4 and 8 s), then names the addresses the machine has instead', async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    await expect(awaitSource('127.0.0.1', 'ipv4', wait)).resolves.toBeUndefined();
    expect(waits).toEqual([]);
    await expect(awaitSource('2001:db8::1', 'ipv6', wait)).rejects.toThrow(/^sourceAddress 2001:db8::1 is not on this machine \(its IPv6 addresses now: .+\)\. While the network is down this is tried again/);
    expect(waits).toEqual([2000, 4000, 8000]);
  });
});
