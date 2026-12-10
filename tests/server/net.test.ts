import { describe, expect, test } from "bun:test";
import { isTrustedProxy, normaliseAddress } from "../../src/server/lib/net";

describe("trusted proxies", () => {
  test("an empty list trusts nobody", async () => {
    expect(isTrustedProxy("127.0.0.1", [])).toBe(false);
  });

  test("exact addresses and CIDR blocks are accepted", async () => {
    expect(isTrustedProxy("127.0.0.1", ["127.0.0.1", "::1"])).toBe(true);
    expect(isTrustedProxy("::1", ["127.0.0.1", "::1"])).toBe(true);
    expect(isTrustedProxy("10.20.30.40", ["10.0.0.0/8"])).toBe(true);
    expect(isTrustedProxy("10.255.255.255", ["10.0.0.0/8"])).toBe(true);
    expect(isTrustedProxy("172.16.5.4", ["172.16.0.0/12"])).toBe(true);
  });

  test("an address outside the block is not trusted", async () => {
    expect(isTrustedProxy("11.0.0.1", ["10.0.0.0/8"])).toBe(false);
    expect(isTrustedProxy("172.32.0.1", ["172.16.0.0/12"])).toBe(false);
    expect(isTrustedProxy("203.0.113.9", ["10.0.0.0/8", "127.0.0.1"])).toBe(false);
  });

  test("IPv4-mapped IPv6 addresses match IPv4 rules", async () => {
    expect(normaliseAddress("::ffff:10.1.2.3")).toBe("10.1.2.3");
    expect(isTrustedProxy("::ffff:10.1.2.3", ["10.0.0.0/8"])).toBe(true);
  });

  test("malformed entries and addresses are ignored rather than trusted", async () => {
    expect(isTrustedProxy("", ["10.0.0.0/8"])).toBe(false);
    expect(isTrustedProxy("10.0.0.1", ["not-an-ip"])).toBe(false);
    expect(isTrustedProxy("10.0.0.1", ["10.0.0.0/40"])).toBe(false);
    expect(isTrustedProxy("10.0.0.1", ["10.0.0.0/"])).toBe(false);
  });

  test("a /32 block behaves like a single address", async () => {
    expect(isTrustedProxy("192.168.1.7", ["192.168.1.7/32"])).toBe(true);
    expect(isTrustedProxy("192.168.1.8", ["192.168.1.7/32"])).toBe(false);
  });
});
