/**
 * `deno task demo`'s promise, checked: every curl it prints answers with the
 * status printed above it. Runs the demo as a subprocess on a throwaway
 * database name, so it never touches your own demo database. Delete it with
 * `demo.ts`.
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { Client } from "pg";

interface PrintedRequest {
  status: number;
  says: string;
  curl: string;
}

/** The request a printed curl line makes, read the way a shell splits it. */
function requestOf(curl: string): { url: string; init: RequestInit } {
  const words = [...curl.matchAll(/'([^']*)'|(\S+)/g)].map((match) =>
    match[1] ?? match[2]
  );
  assertEquals(words.slice(0, 2), ["curl", "-si"]);
  const headers = new Headers();
  let method = "GET";
  let url = "";
  let body: string | undefined;
  for (let at = 2; at < words.length; at++) {
    const word = words[at];
    if (word === "-X") method = words[++at];
    else if (word === "-H") {
      const [name, ...value] = words[++at].split(": ");
      headers.set(name, value.join(": "));
    } else if (word === "--data") body = words[++at];
    else url = word;
  }
  return { url, init: { method, headers, body } };
}

describe("deno task demo", () => {
  const base = `mcp_server_demo_test_${crypto.randomUUID().slice(0, 8)}`;
  let demo: Deno.ChildProcess;
  let drained: Promise<void>;
  const printed: PrintedRequest[] = [];

  async function dropDemoDatabase(): Promise<void> {
    const maintenance = new URL(Deno.env.get("DATABASE_URL")!);
    maintenance.pathname = "/postgres";
    const client = new Client({ connectionString: maintenance.href });
    await client.connect();
    try {
      await client.query(`DROP DATABASE IF EXISTS "${base}_demo" WITH (FORCE)`);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const databaseUrl = new URL(Deno.env.get("DATABASE_URL")!);
    databaseUrl.pathname = `/${base}`;
    demo = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=demo", "demo.ts"],
      cwd: import.meta.dirname,
      env: {
        DATABASE_URL: databaseUrl.href,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const output = demo.stdout.pipeThrough(new TextDecoderStream())
      .getReader();
    let text = "";
    while (!text.includes("Ctrl-C stops the demo.")) {
      const { value, done } = await output.read();
      if (done) {
        throw new Error(`the demo exited before it was ready:\n${text}`);
      }
      text += value;
    }
    drained = (async () => {
      while (!(await output.read()).done) continue;
    })();
    const rows = text.split("\n");
    rows.forEach((row, at) => {
      const heading = row.match(/^# (\d{3}) {2}(.+)$/);
      if (heading) {
        printed.push({
          status: Number(heading[1]),
          says: heading[2],
          curl: rows[at + 1],
        });
      }
    });
  });

  afterAll(async () => {
    try {
      demo?.kill();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    await demo?.status;
    await drained;
    await dropDemoDatabase();
  });

  it("prints a request for every person, each beside the status it returns", () => {
    assert(printed.length >= 6, `the demo printed ${printed.length} requests`);
    for (const person of ["reader", "writer", "roamer", "outsider"]) {
      assert(
        printed.some(({ says }) => says.startsWith(person)),
        `no request shows ${person}`,
      );
    }
  });

  it("answers every printed curl with the status printed beside it", async () => {
    for (const { status, says, curl } of printed) {
      const { url, init } = requestOf(curl);
      const response = await fetch(url, init);
      await response.body?.cancel();
      assertEquals(response.status, status, says);
    }
  });
});

const REFUSAL_DEADLINE_MS = 30_000;

async function runDemoToExit(
  databaseUrl: string,
): Promise<{ code: number; stderr: string }> {
  const signal = AbortSignal.timeout(REFUSAL_DEADLINE_MS);
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-P=demo", "demo.ts", "--reset"],
    cwd: import.meta.dirname,
    env: {
      DATABASE_URL: databaseUrl,
      DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
      OTEL_DENO: "false",
    },
    stdin: "null",
    stdout: "null",
    stderr: "piped",
    signal,
  }).output();
  assertFalse(
    signal.aborted,
    `demo.ts --reset did not exit within ${REFUSAL_DEADLINE_MS} ms`,
  );
  return { code, stderr: new TextDecoder().decode(stderr) };
}

Deno.test("refuses a database name that cannot safely fit the demo suffix before connecting", async () => {
  for (const name of ["a".repeat(59), "界".repeat(20), ""]) {
    const { code, stderr } = await runDemoToExit(
      `postgres://nobody@127.0.0.1:9/${encodeURIComponent(name)}`,
    );
    assertEquals(code, 1);
    assertStringIncludes(
      stderr,
      "DATABASE_URL must name a database of 1 to 58 UTF-8 bytes",
    );
  }
});

Deno.test("exits nonzero without hanging when Postgres accepts the connection and never answers", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const held: Deno.Conn[] = [];
  const accepting = (async () => {
    try {
      for await (const connection of listener) held.push(connection);
    } catch (error) {
      if (!(error instanceof Deno.errors.BadResource)) throw error;
    }
  })();
  try {
    const { code, stderr } = await runDemoToExit(
      `postgres://nobody@127.0.0.1:${listener.addr.port}/demo`,
    );
    assertEquals(code, 1);
    assertStringIncludes(stderr, "Cannot reach Postgres at");
  } finally {
    listener.close();
    await accepting;
    for (const connection of held) connection.close();
  }
});

Deno.test("the demo task runs without telemetry export, whose flush at exit can hold the process open", async () => {
  const { tasks } = JSON.parse(
    await Deno.readTextFile(new URL("./deno.json", import.meta.url)),
  );
  assertMatch(tasks.demo.command, /^OTEL_DENO=false /);
});

Deno.test("keeps a literal percent escape in the demo database name without seeding its decoded neighbor", async () => {
  const prefix = `mcp_demo_${crypto.randomUUID().slice(0, 8)}`;
  const baseName = `${prefix}_%61`;
  const intended = `${baseName}_demo`;
  const neighbor = `${prefix}_a_demo`;
  const configured = new URL(Deno.env.get("DATABASE_URL")!);
  function connection(name: string): Client {
    const url = new URL(configured);
    url.pathname = `/${encodeURIComponent(name)}`;
    return new Client({ connectionString: url.href });
  }
  const admin = connection("postgres");
  await admin.connect();
  let child: Deno.ChildProcess | undefined;
  let drained: Promise<void> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  async function stopDemo(): Promise<void> {
    try {
      child?.kill();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    await child?.status;
  }
  try {
    await admin.query(`CREATE DATABASE "${neighbor}"`);
    const sibling = connection(neighbor);
    await sibling.connect();
    try {
      await sibling.query("CREATE TABLE sentinel (value integer)");
      await sibling.query("INSERT INTO sentinel VALUES (42)");
    } finally {
      await sibling.end();
    }
    configured.pathname = `/${encodeURIComponent(baseName)}`;
    child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=demo", "demo.ts", "--reset"],
      cwd: import.meta.dirname,
      env: {
        DATABASE_URL: configured.href,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const ready = Promise.withResolvers<void>();
    let output = "";
    drained = child.stdout.pipeThrough(new TextDecoderStream()).pipeTo(
      new WritableStream({
        write(chunk) {
          output += chunk;
          if (output.includes("Ctrl-C stops the demo.")) ready.resolve();
        },
        close() {
          ready.reject(new Error(`Demo exited before readiness: ${output}`));
        },
      }),
    );
    timeout = setTimeout(
      () => ready.reject(new Error("Demo did not start within 60 seconds")),
      60_000,
    );
    await ready.promise;
    clearTimeout(timeout);
    const own = connection(intended);
    await own.connect();
    try {
      const { rows } = await own.query(
        "SELECT to_regclass('public.notes')::text AS name",
      );
      assertEquals(
        rows[0].name,
        "notes",
        "the literal-percent database must receive the migrations",
      );
      const seeded = await own.query(
        "SELECT count(*)::integer AS count FROM notes",
      );
      assert(seeded.rows[0].count > 0);
    } finally {
      await own.end();
    }
    const untouched = connection(neighbor);
    await untouched.connect();
    try {
      const { rows } = await untouched.query(
        "SELECT to_regclass('public.notes')::text AS name",
      );
      assertEquals(
        rows[0].name,
        null,
        "the decoded neighbor must not receive migrations or seeds",
      );
      const sentinel = await untouched.query("SELECT value FROM sentinel");
      assertEquals(sentinel.rows, [{ value: 42 }]);
    } finally {
      await untouched.end();
    }
  } finally {
    clearTimeout(timeout);
    await stopDemo();
    await drained;
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${intended}" WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS "${neighbor}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
});
