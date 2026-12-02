// Failures: domestic feeds inherit the proxy's overseas DNS/CDN; a host exception leaks to
// unrelated domains or redirect targets; choosing a direct route bypasses the private-address guard.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { DEPLOYMENT } from "@aihot/site";
import { config } from "@aihot/backend/config";
import { assertOutboundUrl, guardedFetch } from "@aihot/backend/lib/http-fetch";

const deployment = DEPLOYMENT as unknown as { directFetchHosts?: string[] };
const previousHosts = deployment.directFetchHosts;
const previousProxy = config.egressProxyUrl;
const previousPrivate = config.allowPrivateNetworkFetch;
const previousDispatcher = getGlobalDispatcher();
const mock = new MockAgent(); mock.disableNetConnect(); setGlobalDispatcher(mock);
let proxyHits = 0;
const proxy = createServer();
proxy.on("connect", (_req, socket) => {
  proxyHits++;
  socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});
await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
config.egressProxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
deployment.directFetchHosts = ["domestic.invalid", "localhost"];
after(async () => {
  deployment.directFetchHosts = previousHosts;
  config.egressProxyUrl = previousProxy;
  config.allowPrivateNetworkFetch = previousPrivate;
  setGlobalDispatcher(previousDispatcher);
  await mock.close();
  await new Promise<void>(resolve => proxy.close(() => resolve()));
});

test("configured public host uses the direct transport without consulting proxy DNS", async () => {
  mock.get("https://domestic.invalid").intercept({ path: "/feed" }).reply(200, "feed");
  const before = proxyHits;
  assert.equal((await guardedFetch("https://domestic.invalid/feed", { timeoutMs: 1000 })).text(), "feed");
  assert.equal(proxyHits, before);
});

test("a redirect recalculates routing for its destination instead of inheriting the exception", async () => {
  mock.get("https://domestic.invalid").intercept({ path: "/move" }).reply(302, "", { headers: { location: "https://abroad.invalid/feed" } });
  const before = proxyHits;
  await assert.rejects(guardedFetch("https://domestic.invalid/move", { timeoutMs: 1000 }));
  assert.ok(proxyHits > before);
  assert.equal(mock.pendingInterceptors().some(i => i.path === "/move"), false, "the direct first hop was read");
});

test("the host list matches exact hostnames and explicit direct callers still work", async () => {
  const before = proxyHits;
  await assert.rejects(guardedFetch("https://domestic.invalid.evil.invalid/feed", { timeoutMs: 1000 }));
  assert.ok(proxyHits > before);
  mock.get("https://paid.invalid").intercept({ path: "/api" }).reply(200, "api");
  assert.equal((await guardedFetch("https://paid.invalid/api", { route: "direct" })).text(), "api");
});

test("direct host exceptions never grant permission to fetch a private address", async () => {
  config.allowPrivateNetworkFetch = false;
  try { await assert.rejects(guardedFetch("http://localhost/metadata"), /Blocked/); }
  finally { config.allowPrivateNetworkFetch = true; }
});

test("outbound URL preflight uses proxy DNS while refusing private destinations even during local debugging", async () => {
  const before = proxyHits;
  await assert.rejects(assertOutboundUrl("https://preflight.abroad.invalid/webhook", { allowPrivateNetwork: false }), /Egress DNS lookup failed/);
  assert.ok(proxyHits > before, "preflight must use the configured proxy rather than system DNS");
  const after = proxyHits;
  await assert.rejects(assertOutboundUrl("https://127.0.0.1/webhook", { allowPrivateNetwork: false }), /Blocked/);
  assert.equal(proxyHits, after, "private destinations are rejected before connecting to the proxy");
});

test("Telegram proxy configuration is limited to the Bot API origin and leaves other routes alone", async () => {
  const previous = config.telegramProxyUrl;
  config.telegramProxyUrl = "socks5://127.0.0.1:9999";
  try {
    await assert.rejects(guardedFetch("https://api.telegram.org/botfixture/getMe", { route: "telegram" }), /TELEGRAM_PROXY_URL/);
    await assert.rejects(guardedFetch("https://example.invalid/getMe", { route: "telegram" }), /Telegram Bot API origin/);
    mock.get("https://domestic.invalid").intercept({ path: "/unchanged" }).reply(200, "feed");
    assert.equal((await guardedFetch("https://domestic.invalid/unchanged")).text(), "feed");
  } finally {
    config.telegramProxyUrl = previous;
  }
});
