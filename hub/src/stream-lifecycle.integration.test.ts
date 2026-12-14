import { describe, it, expect } from "vitest";
import http from "node:http";
import {
  ClientSessionServer,
  ClientSessionStore,
  ReconnectDelay,
  TunnelClient,
  TunnelConnector,
  WsSocketClientFactory,
} from "zero-trust-application-channel";
import { createHub } from "./main";
import type { HubConfig } from "./config/hub-config";
import { JoseSignerForTests } from "../lib/src/session/__test-helpers__/jose-signer";

/**
 * Stream yaşam döngüsü kill-test'i (uçtan uca: hub + gerçek peer istemcisi).
 *
 * Kanıtlanan sözleşmeler (AGENTS invariant 4):
 * - A: consumer isteği yarıda bırakılırsa (abort ≈ consumer SIGKILL) slot HEMEN
 *      serbest kalır — 16 kez abort sonrası 17. istek max-streams'a takılmaz.
 * - B: sağlıklı yavaş akış (aktivite devam ediyor) stream idle zaman aşımıyla
 *      KESİLMEZ.
 * - C: peer ölürse akış hata ile biter (asılı kalmaz).
 */

const PEER_TOKEN = "peer-token-test";
const CONSUMER_TOKEN = "consumer-token-test";

const CONSUMER_HEADERS = {
  authorization: `Bearer ${CONSUMER_TOKEN}`,
  "x-tunnel-user-id": "u-1",
  "x-tunnel-user-username": "operator",
  "x-tunnel-user-role": "operator",
} as const;

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Yavaş akan upstream: her `delayMs`'de bir bayt yazar (aktivite üretir). */
async function startSlowUpstream(): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/slow") {
      const chunks = Math.min(64, Math.max(1, Number(url.searchParams.get("chunks") ?? 20)));
      const delayMs = Math.min(1000, Math.max(10, Number(url.searchParams.get("delay") ?? 100)));
      response.writeHead(200, { "content-type": "text/plain" });
      let i = 0;
      const timer = setInterval(() => {
        response.write(String.fromCharCode(65 + (i % 26)));
        i += 1;
        if (i >= chunks) {
          clearInterval(timer);
          response.end();
        }
      }, delayMs);
      request.on("close", () => clearInterval(timer));
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("upstream port yok");
  return { port: address.port, close: () => server.close() };
}

interface Harness {
  base: string;
  connector: TunnelConnector;
  stop: () => Promise<void>;
}

async function startHarness(streamIdleTimeoutMs: number): Promise<Harness> {
  const upstream = await startSlowUpstream();
  const config: HubConfig = {
    host: "127.0.0.1",
    port: 0,
    authMode: "env",
    peerToken: PEER_TOKEN,
    consumerToken: CONSUMER_TOKEN,
    dbPath: ":memory:",
    cookieName: "tunnel_session",
    hubId: "hub-kill-test",
    staleTimeoutMs: 45_000,
    sweepIntervalMs: 1_000,
    streamIdleTimeoutMs,
    pathAllowlist: {
      allowedPrefixes: ["/", "/api/", "/ws/", "/assets/", "/favicon"],
      blockedPrefixes: ["/api/auth/login"],
    },
  };
  const composition = await createHub(config);
  await composition.server.listen({ host: "127.0.0.1", port: 0 });
  const hubAddress = composition.server.addresses()[0];
  if (hubAddress === undefined) throw new Error("hub port yok");
  const base = `http://127.0.0.1:${hubAddress.port}`;

  const connector = new TunnelConnector(
    {
      wsUrls: [`ws://127.0.0.1:${hubAddress.port}/ws/peer`],
      token: PEER_TOKEN,
      peerId: "revpi-1",
      peerType: "device",
      services: [{ id: "local-admin" }],
      heartbeatIntervalMs: 500,
      registerTimeoutMs: 3000,
      livenessTimeoutMs: 60_000,
    },
    new WsSocketClientFactory(),
    new ReconnectDelay({
      baseMs: 200,
      maxMs: 1000,
      jitterSpanMs: 0,
      jitter: () => 0,
    }),
  );
  const sessionStore = new ClientSessionStore(
    new JoseSignerForTests("hub-kill-test-secret-0123456789abcdef"),
  );
  const sessionServer = new ClientSessionServer(connector, sessionStore, undefined);
  sessionServer.start();
  const tunnelClient = TunnelClient.create({
    webServiceUrl: `http://127.0.0.1:${upstream.port}`,
    staticUrl: `http://127.0.0.1:${upstream.port}`,
  });
  tunnelClient.attach(connector);
  await connector.start();
  await waitFor(() => connector.connected());

  return {
    base,
    connector,
    stop: async () => {
      await connector.stop();
      tunnelClient.stop();
      sessionServer.stop();
      await composition.stop();
      upstream.close();
    },
  };
}

/** Tek bir yavaş akış başlatır; ilk parçayı da döndürür (kaybetmeden). */
async function openSlowStream(
  base: string,
  signal: AbortSignal,
  chunks = 20,
  delay = 100,
): Promise<{ response: Response; reader: ReadableStreamDefaultReader<Uint8Array>; first: string }> {
  const response = await fetch(
    `${base}/peers/revpi-1/services/local-admin/api/slow?chunks=${chunks}&delay=${delay}`,
    { headers: CONSUMER_HEADERS, signal },
  );
  const reader = response.body?.getReader();
  if (!reader) throw new Error("reader yok");
  const firstRead = await reader.read(); // ilk parça → akış gerçekten açık
  const first = firstRead.value ? new TextDecoder().decode(firstRead.value) : "";
  return { response, reader, first };
}

describe("stream yaşam döngüsü kill-test (hub + gerçek peer)", () => {
  it("A: consumer abort → slot HEMEN serbest (16 abort sonrası 17. istek çalışır)", async () => {
    const h = await startHarness(60_000);
    try {
      const controllers: AbortController[] = [];
      const streams = await Promise.all(
        Array.from({ length: 16 }, () => {
          const controller = new AbortController();
          controllers.push(controller);
          return openSlowStream(h.base, controller.signal, 40, 100);
        }),
      );
      expect(streams.every((s) => s.response.ok)).toBe(true);

      // Hepsini yarıda kes (≈ consumer SIGKILL)
      controllers.forEach((c) => c.abort());
      await Promise.allSettled(streams.map((s) => s.reader.cancel().catch(() => undefined)));

      // Abort sonrası slotlar serbest kalmalı: 17. istek max-streams'a takılmaz.
      const controller = new AbortController();
      const fresh = await openSlowStream(h.base, controller.signal, 2, 20);
      expect(fresh.response.ok).toBe(true);
      controller.abort();
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("B: sağlıklı yavaş akış idle süresiyle KESİLMEZ", async () => {
    const h = await startHarness(400); // kasıtlı kısa idle: aktivite sayacı sıfırlamalı
    try {
      const controller = new AbortController();
      const { response, reader, first } = await openSlowStream(h.base, controller.signal, 8, 150);
      expect(response.ok).toBe(true);
      let text = first;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      expect(text.length).toBe(8); // kesilmedi, tüm parçalar geldi
    } finally {
      await h.stop();
    }
  }, 30_000);

  it("C: peer ölürse akış hata ile biter (asılı kalmaz)", async () => {
    const h = await startHarness(60_000);
    const controller = new AbortController();
    try {
      const { reader } = await openSlowStream(h.base, controller.signal, 60, 100);
      const startedAt = Date.now();
      await h.connector.stop(); // peer ölümü (konteyner çökmesi eşdeğeri)
      // Stream, peer kopuşunda HEMEN kapanmalı (idle 60 sn'yi beklememeli):
      let settled = false;
      await Promise.race([
        (async () => {
          try {
            for (;;) {
              const { done } = await reader.read();
              if (done) break;
            }
          } catch {
            // beklenen: akış hata ile biter
          }
          settled = true;
        })(),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      expect(settled).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
      controller.abort();
      await h.stop();
    }
  }, 30_000);
});
