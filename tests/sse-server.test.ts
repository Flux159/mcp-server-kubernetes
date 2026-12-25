import { expect, test, describe, beforeAll, afterAll } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import http from "http";
import { startSSEServer } from "../src/utils/sse.js";
import { pingSchema } from "../src/tools/ping.js";
import { findAvailablePort } from "./port-helper.js";

describe("SSE server (startSSEServer) with several clients", () => {
  let httpServer: http.Server;
  let url: URL;
  const savedEnv = { PORT: process.env.PORT, HOST: process.env.HOST };

  beforeAll(async () => {
    const port = await findAvailablePort(3300);
    process.env.PORT = port.toString();
    process.env.HOST = "127.0.0.1";
    url = new URL(`http://127.0.0.1:${port}/sse`);

    httpServer = startSSEServer(() => {
      const server = new Server(
        { name: "test-sse-server", version: "1.0.0" },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        return { tools: [pingSchema] };
      });
      return server;
    });
    if (!httpServer.listening) {
      await new Promise<void>((resolve) =>
        httpServer.once("listening", () => resolve())
      );
    }
  });

  afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const connect = async () => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(new SSEClientTransport(url));
    return client;
  };

  test("serves two clients at once and keeps serving one after the other leaves", async () => {
    const first = await connect();
    const second = await connect();

    expect((await first.listTools()).tools[0].name).toBe("ping");
    expect((await second.listTools()).tools[0].name).toBe("ping");

    await first.close();
    expect((await second.listTools()).tools[0].name).toBe("ping");
    await second.close();
  });
});
