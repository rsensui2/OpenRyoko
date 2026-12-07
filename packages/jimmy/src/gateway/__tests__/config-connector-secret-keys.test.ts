import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../../shared/paths.js";
import type { JinnConfig } from "../../shared/types.js";
import { handleApiRequest, type ApiContext } from "../api.js";

/* A connector block can hold secrets the gateway itself never reads: a Slack
 * user token for the operator's own tools, a client secret, a key nested one
 * level down. GET /api/config knows them by how they are named, not by a fixed
 * list, and PUT /api/config keeps what is stored when it gets "***" back. */

function fakeRequest(method: string, body?: unknown): IncomingMessage {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const readable = Readable.from(raw ? [Buffer.from(raw)] : []) as unknown as IncomingMessage;
  readable.headers = { host: "127.0.0.1", "content-type": "application/json" };
  readable.method = method;
  readable.url = "/api/config";
  return readable;
}

let running: JinnConfig;

async function call(method: string, body?: unknown) {
  let status = 0;
  const chunks: string[] = [];
  const res = {
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
    end(chunk?: unknown) { if (chunk) chunks.push(String(chunk)); },
  } as unknown as ServerResponse;
  const context = {
    getConfig: () => running, connectors: new Map(), sessionManager: {}, emit: () => {}, startTime: Date.now(),
  } as unknown as ApiContext;
  await handleApiRequest(fakeRequest(method, body), res, context);
  const text = chunks.join("");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status, text, body: (text ? JSON.parse(text) : null) as any };
}

const CONFIG = {
  gateway: { port: 7777, host: "127.0.0.1" },
  engines: { default: "claude", claude: { bin: "claude", model: "claude-opus-5-5" } },
  connectors: {
    slack: {
      botToken: "xoxb-SECRET-1",
      userToken: "xoxp-SECRET-2",
      clientSecret: "SECRET-3",
      allowFrom: "U1",
      triage: { apiKey: "SECRET-4", apiKeyEnv: "TRIAGE_KEY", maxTokens: 800 },
    },
    email: { password: "SECRET-5", privateKey: "SECRET-6", api_key: "SECRET-7", publicKey: "not-a-secret" },
    instances: [{ id: "sales", type: "slack", userToken: "xoxp-SECRET-8" }],
  },
  logging: { file: true, stdout: true, level: "info" },
};

const onDisk = () => yaml.load(fs.readFileSync(CONFIG_PATH, "utf-8")) as typeof CONFIG;

beforeEach(() => {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, yaml.dump(CONFIG));
  running = structuredClone(CONFIG) as unknown as JinnConfig;
});

afterEach(() => {
  fs.rmSync(CONFIG_PATH, { force: true });
});

describe("GET /api/config and secrets under connectors", () => {
  it("hides every secret-named value, at any depth, and nothing else", async () => {
    const got = await call("GET");
    expect(got.text).not.toMatch(/SECRET-\d/);
    expect(got.body.connectors).toEqual({
      slack: {
        botToken: "***",
        userToken: "***",
        clientSecret: "***",
        allowFrom: "U1",
        triage: { apiKey: "***", apiKeyEnv: "TRIAGE_KEY", maxTokens: 800 },
      },
      email: { password: "***", privateKey: "***", api_key: "***", publicKey: "not-a-secret" },
      instances: [{ id: "sales", type: "slack", userToken: "***" }],
    });
  });

  it("keeps the stored values when the served document is saved back", async () => {
    const served = (await call("GET")).body;
    const saved = await call("PUT", { ...served, logging: { ...served.logging, level: "debug" } });
    expect(saved.status).toBe(200);
    expect(onDisk().connectors).toEqual(CONFIG.connectors);
    expect(onDisk().logging.level).toBe("debug");
  });

  it("does not write a literal *** where nothing was stored", async () => {
    const saved = await call("PUT", { connectors: { telegram: { userToken: "***", allowFrom: "1" } } });
    expect(saved.status).toBe(200);
    expect((onDisk().connectors as Record<string, unknown>).telegram).toEqual({ allowFrom: "1" });
  });
});
