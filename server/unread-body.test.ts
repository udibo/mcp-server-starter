import { once } from "node:events";
import { Server } from "node:http";
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout } from "node:timers/promises";

import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_UNREAD_BODY_BYTES, receiveUnreadBody } from "./unread-body.ts";
import type { UnreadBodyOptions } from "./unread-body.ts";

/** Longer than the 500 ms `@hono/node-server` waits for an unread body before it closes the connection. */
const PAST_THE_ADAPTER_DRAIN_MS = 750;
/** How long a test waits for an answer before it records none. */
const ANSWER_WAIT_MS = 10_000;
const PARTIAL_LIMIT_BYTES = 16 * 1024;
const SMALL_MAX_BYTES = 64 * 1024;
const CANCELLATION_PREFIX_BYTES = 16 * 1024;

interface BodyCancellation {
  received: number;
  complete: boolean;
  locked: boolean;
  used: boolean;
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

class RawConnection {
  readonly #socket: Socket;
  #buffered = Buffer.alloc(0);
  #closed = false;
  #wake: (() => void) | undefined;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#buffered = Buffer.concat([this.#buffered, chunk]);
      this.#wake?.();
    });
    socket.on("close", () => {
      this.#closed = true;
      this.#wake?.();
    });
    socket.on("error", () => undefined);
  }

  static async open(port: number): Promise<RawConnection> {
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    return new RawConnection(socket);
  }

  get bytesReceived(): number {
    return this.#buffered.byteLength;
  }

  write(data: string | Uint8Array): void {
    if (!this.#socket.destroyed) this.#socket.write(data);
  }

  async response(withinMs = ANSWER_WAIT_MS): Promise<RawResponse | "closed" | "no answer"> {
    const stop = new AbortController();
    try {
      return await Promise.race([
        this.#next(),
        setTimeout(withinMs, "no answer" as const, { signal: stop.signal }),
      ]);
    } finally {
      stop.abort();
    }
  }

  async closed(): Promise<boolean> {
    const stop = new AbortController();
    try {
      return await Promise.race([
        this.#untilClosed(),
        setTimeout(ANSWER_WAIT_MS, false, { signal: stop.signal }),
      ]);
    } finally {
      stop.abort();
    }
  }

  destroy(): void {
    this.#socket.destroy();
  }

  async #wait(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#wake = resolve;
    await promise;
  }

  async #next(): Promise<RawResponse | "closed"> {
    for (;;) {
      const response = this.#take();
      if (response !== undefined) return response;
      if (this.#closed) return "closed";
      await this.#wait();
    }
  }

  async #untilClosed(): Promise<true> {
    while (!this.#closed) await this.#wait();
    return true;
  }

  #take(): RawResponse | undefined {
    for (;;) {
      const end = this.#buffered.indexOf("\r\n\r\n");
      if (end < 0) return undefined;
      const [statusLine = "", ...lines] = this.#buffered
        .subarray(0, end)
        .toString("latin1")
        .split("\r\n");
      const status = Number(statusLine.split(" ")[1]);
      if (status < 200) {
        this.#buffered = this.#buffered.subarray(end + 4);
        continue;
      }
      const headers = Object.fromEntries(
        lines.map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
        }),
      );
      const length = Number(headers["content-length"]);
      if (!Number.isInteger(length)) throw new Error(`no Content-Length on: ${statusLine}`);
      if (this.#buffered.byteLength < end + 4 + length) return undefined;
      const body = this.#buffered.subarray(end + 4, end + 4 + length).toString("utf8");
      this.#buffered = this.#buffered.subarray(end + 4 + length);
      return { status, headers, body };
    }
  }
}

function head(method: string, path: string, headers: Record<string, string | number> = {}): string {
  const lines = Object.entries({ host: "localhost", ...headers }).map(
    ([name, value]) => `${name}: ${value}`,
  );
  return `${method} ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`;
}

function chunked(bytes: number): string {
  return `${bytes.toString(16)}\r\n${"a".repeat(bytes)}\r\n`;
}

function testApp(options?: UnreadBodyOptions): {
  app: Hono;
  handled: () => Promise<void>;
  cancellationStarted: () => Promise<number>;
  cancelled: () => Promise<BodyCancellation>;
} {
  let handled = Promise.withResolvers<void>();
  let cancellationStarted = Promise.withResolvers<number>();
  let cancelled = Promise.withResolvers<BodyCancellation>();
  const app = new Hono();
  app.use(receiveUnreadBody(options));
  app.get("/healthz", (c) => c.text("ok"));
  app.on(["GET", "POST"], "/refuse", (c) => {
    handled.resolve();
    return c.json({ error: "unauthorized" }, 401);
  });
  app.post("/echo", async (c) => c.text(String((await c.req.text()).length)));
  app.post("/replaced", (c) => {
    handled.resolve();
    c.req.raw = new Request(c.req.url, { method: "POST", body: "stand-in" });
    return c.json({ error: "unauthorized" }, 401);
  });
  app.post("/stripped", (c) => {
    handled.resolve();
    c.req.raw = new Request(c.req.url, { method: "POST" });
    return c.json({ error: "unauthorized" }, 401);
  });
  app.post("/cancelled", async (c) => {
    const incoming = (c.env as { incoming: IncomingMessage }).incoming;
    const body = c.req.raw.body;
    let received = 0;
    for await (const chunk of body ?? []) {
      received += chunk.byteLength;
      if (received === chunk.byteLength) cancellationStarted.resolve(received);
      if (received >= CANCELLATION_PREFIX_BYTES) break;
    }
    cancelled.resolve({
      received,
      complete: incoming.complete,
      locked: body?.locked ?? false,
      used: c.req.raw.bodyUsed,
    });
    return c.json({ error: "payload_too_large" }, 413);
  });
  app.post(
    "/limited",
    bodyLimit({
      maxSize: PARTIAL_LIMIT_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
    (c) => c.text("read"),
  );
  return {
    app,
    cancellationStarted: async () => {
      const bytes = await cancellationStarted.promise;
      cancellationStarted = Promise.withResolvers<number>();
      return bytes;
    },
    cancelled: async () => {
      const result = await cancelled.promise;
      cancelled = Promise.withResolvers<BodyCancellation>();
      return result;
    },
    handled: async () => {
      await handled.promise;
      handled = Promise.withResolvers<void>();
    },
  };
}

async function listen(app: Hono): Promise<Server> {
  const server = createAdaptorServer({ fetch: app.fetch });
  if (!(server instanceof Server)) throw new Error("expected an HTTP/1.1 server");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}

describe("receiveUnreadBody", () => {
  const defaults = testApp();
  const small = testApp({ maxBytes: SMALL_MAX_BYTES, maxWaitMs: 60_000 });
  const brief = testApp({ maxWaitMs: 300 });
  const apps = { defaults, small, brief };
  const servers: Server[] = [];
  const ports = { defaults: 0, small: 0, brief: 0 };

  beforeAll(async () => {
    for (const name of ["defaults", "small", "brief"] as const) {
      const server = await listen(apps[name].app);
      servers.push(server);
      ports[name] = (server.address() as AddressInfo).port;
    }
  });

  afterAll(async () => {
    await Promise.all(servers.map(close));
  });

  async function connection(name: keyof typeof ports): Promise<RawConnection> {
    return await RawConnection.open(ports[name]);
  }

  it("answers a body it refused unread only once the body has arrived, and keeps the connection for the next request", async () => {
    const client = await connection("defaults");
    try {
      const total = 70 * 1024;
      client.write(head("POST", "/refuse", { "content-length": total }));
      client.write("a".repeat(16 * 1024));
      await defaults.handled();
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      expect(client.bytesReceived, "answered before the body arrived").toBe(0);

      client.write("a".repeat(total - 16 * 1024));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "keep-alive" },
        body: '{"error":"unauthorized"}',
      });

      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("keeps the connection after refusing a body of several megabytes it took in", async () => {
    const client = await connection("defaults");
    try {
      const total = 2 * 1024 * 1024;
      client.write(head("POST", "/refuse", { "content-length": total }));
      client.write("a".repeat(total));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "keep-alive" },
      });
      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("leaves a GET's body to Node, which keeps the connection however slowly the body arrives", async () => {
    const client = await connection("defaults");
    try {
      const total = 70 * 1024;
      client.write(head("GET", "/refuse", { "content-length": total }));
      client.write("a".repeat(16 * 1024));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "keep-alive" },
      });
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      client.write("a".repeat(total - 16 * 1024));
      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("answers at once when the body is declared over maxBytes, and leaves the adapter to keep the connection", async () => {
    const client = await connection("small");
    try {
      const total = 8 * SMALL_MAX_BYTES;
      client.write(head("POST", "/refuse", { "content-length": total }));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "keep-alive" },
      });
      client.write("a".repeat(total));
      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("answers once an undeclared body runs past maxBytes, and keeps the connection while the rest arrives", async () => {
    const client = await connection("small");
    try {
      client.write(head("POST", "/refuse", { "transfer-encoding": "chunked" }));
      client.write(chunked(SMALL_MAX_BYTES + 1));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "keep-alive" },
      });
      client.write(chunked(8 * SMALL_MAX_BYTES));
      client.write("0\r\n\r\n");
      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("answers a client that trickles its body once maxWaitMs has passed, and says it will close the connection", async () => {
    const client = await connection("brief");
    try {
      client.write(head("POST", "/refuse", { "content-length": 32 * 1024 }));
      const trickling = { answered: false };
      const answer = client.response().finally(() => {
        trickling.answered = true;
      });
      while (!trickling.answered) {
        client.write("a");
        await setTimeout(50);
      }
      expect(await answer).toMatchObject({
        status: 401,
        headers: { connection: "close" },
        body: '{"error":"unauthorized"}',
      });
    } finally {
      client.destroy();
    }
  });

  it("answers a client that asked to continue and sent no body once maxWaitMs has passed, and says it will close the connection", async () => {
    const client = await connection("brief");
    try {
      client.write(
        head("POST", "/refuse", { "content-length": 32 * 1024, expect: "100-continue" }),
      );
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "close" },
        body: '{"error":"unauthorized"}',
      });
    } finally {
      client.destroy();
    }
  });

  it("says it will close the connection when the body is still arriving after maxWaitMs, since the adapter drops it", async () => {
    const client = await connection("brief");
    try {
      const total = 1024 * 1024 + 1;
      client.write(head("POST", "/refuse", { "content-length": total }));
      client.write("a".repeat(16 * 1024));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "close" },
      });
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      client.write("a".repeat(total - 16 * 1024));
      expect(await client.closed()).toBe(true);
    } finally {
      client.destroy();
    }
  });

  it("says it will close the connection when the app cancelled the body part way through", async () => {
    const client = await connection("defaults");
    try {
      const total = 70 * 1024;
      client.write(head("POST", "/cancelled", { "content-length": total }));
      client.write("a");
      expect(await defaults.cancellationStarted()).toBe(1);
      client.write("a".repeat(CANCELLATION_PREFIX_BYTES - 1));
      expect(await defaults.cancelled()).toEqual({
        received: CANCELLATION_PREFIX_BYTES,
        complete: false,
        locked: false,
        used: true,
      });
      expect(await client.response()).toMatchObject({
        status: 413,
        headers: { connection: "close" },
      });
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      client.write("a".repeat(total - CANCELLATION_PREFIX_BYTES));
      expect(await client.closed()).toBe(true);
    } finally {
      client.destroy();
    }
  });

  it("says it will close the connection when an undeclared body runs past maxBytes where it stops discarding", async () => {
    const client = await connection("defaults");
    try {
      client.write(head("POST", "/refuse", { "transfer-encoding": "chunked" }));
      client.write(chunked(MAX_UNREAD_BODY_BYTES + 1));
      expect(await client.response()).toMatchObject({
        status: 401,
        headers: { connection: "close" },
      });
      client.write(chunked(1024 * 1024));
      client.write("0\r\n\r\n");
      expect(await client.closed()).toBe(true);
    } finally {
      client.destroy();
    }
  });

  it("closes the connection when the app stopped reading part way through the body", async () => {
    const client = await connection("defaults");
    try {
      client.write(head("POST", "/limited", { "transfer-encoding": "chunked" }));
      client.write(chunked(PARTIAL_LIMIT_BYTES + 1));
      expect(await client.response()).toMatchObject({
        status: 413,
        headers: { connection: "close" },
      });
      expect(await client.closed()).toBe(true);
    } finally {
      client.destroy();
    }
  });

  it.each(["/replaced", "/stripped"])(
    "discards the body the connection carries after the app replaced its request (%s), and keeps the connection",
    async (path) => {
      const client = await connection("defaults");
      try {
        const total = 70 * 1024;
        client.write(head("POST", path, { "content-length": total }));
        client.write("a".repeat(16 * 1024));
        await defaults.handled();
        await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
        expect(client.bytesReceived, "answered before the body arrived").toBe(0);

        client.write("a".repeat(total - 16 * 1024));
        expect(await client.response()).toMatchObject({
          status: 401,
          headers: { connection: "keep-alive" },
        });

        client.write(head("GET", "/healthz"));
        expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
      } finally {
        client.destroy();
      }
    },
  );

  it("keeps the connection after the app reads the whole body", async () => {
    const client = await connection("defaults");
    try {
      client.write(head("POST", "/echo", { "content-length": 5 }));
      client.write("hello");
      expect(await client.response()).toMatchObject({
        status: 200,
        body: "5",
        headers: { connection: "keep-alive" },
      });
      client.write(head("GET", "/healthz"));
      expect(await client.response()).toMatchObject({ status: 200, body: "ok" });
    } finally {
      client.destroy();
    }
  });

  it("neither reads the body nor adds a header under app.request", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1024;
          controller.enqueue(new Uint8Array(1024));
        },
      },
      { highWaterMark: 0 },
    );
    const response = await defaults.app.request("http://localhost/refuse", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(401);
    expect(response.headers.has("connection")).toBe(false);
    expect(pulled).toBe(0);
  });
});
