import { expect, test, describe, beforeAll, afterAll } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { startStreamableHTTPServer } from "../src/utils/streamable-http.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import http from "http";
import { pingSchema } from "../src/tools/ping.js";
import { findAvailablePort } from "./port-helper.js";

// Simple type guard for ListToolsResponse
function isListToolsResponse(data: any): boolean {
  return (
    data &&
    data.jsonrpc === "2.0" &&
    data.result &&
    Array.isArray(data.result.tools)
  );
}

describe("Streamable HTTP Server", () => {
  let httpServer: http.Server;
  let port: number;
  let url: string;

  beforeAll(async () => {
    port = await findAvailablePort(3001);
    url = `http://localhost:${port}/mcp`;

    // The transport asks for a new server for every request; each one has a
    // handler for list_tools and a deliberately slow tools/call.
    const createServer = () => {
      const server = new Server(
        { name: "test-stream-server", version: "1.0.0" },
        { capabilities: { tools: {} } } // Enable the tools capability
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
          tools: [pingSchema], // Return a simple tool schema
        };
      });
      server.setRequestHandler(CallToolRequestSchema, async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: [{ type: "text", text: "pong" }] };
      });
      return server;
    };

    process.env.PORT = port.toString();
    httpServer = startStreamableHTTPServer(createServer);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  });

  test("should respond to readiness check", async () => {
    try {
      // Send a GET request to the /ready endpoint
      const readyUrl = `http://localhost:${port}/ready`;
      const response = await fetch(readyUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
        },
      });

      expect(response.status).toBe(200);

      const responseJson = await response.json();
      expect(responseJson.status).toBe("ready");
    } catch (error) {
      console.error("Error during readiness check:", error);
      throw error;
    }
  });

  test("should handle a full MCP session lifecycle", async () => {
    try {
      // Send a POST request and verify the response on the same channel
      const listToolsRequest = {
        jsonrpc: "2.0" as const,
        method: "tools/list" as const,
        params: {},
        id: 2,
      };
      const postResponse = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(listToolsRequest),
      });
      expect(postResponse.status).toBe(200);

      // The response is expected directly on the POST request for this transport implementation
      const postResponseText = await postResponse.text();
      const messageLine = postResponseText
        .split("\n")
        .find((line) => line.startsWith("data:"));

      expect(messageLine).toBeDefined();
      const postResponseJson = JSON.parse(messageLine!.replace(/^data: /, ""));
      expect(isListToolsResponse(postResponseJson)).toBe(true);
      expect(postResponseJson.result.tools[0].name).toBe("ping");
    } catch (error) {
      console.error("Error during POST request:", error);
      throw error;
    }
  });

  test("should answer requests that arrive while another is in flight", async () => {
    // The slow tools/call is still running when the tools/list requests
    // arrive; every request must get its own 200 response.
    const requests = [
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "ping", arguments: {} },
        id: 10,
      },
      ...[11, 12, 13, 14].map((id) => ({
        jsonrpc: "2.0",
        method: "tools/list",
        params: {},
        id,
      })),
    ];
    const responses = await Promise.all(
      requests.map((body) =>
        fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(body),
        })
      )
    );
    const bodies = await Promise.all(responses.map((r) => r.text()));

    expect(responses.map((r) => r.status)).toEqual(requests.map(() => 200));
    const messages = bodies.map((text) => {
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      return JSON.parse(line!.replace(/^data: /, ""));
    });
    expect(messages.map((m) => m.id)).toEqual(requests.map((r) => r.id));
    expect(messages[0].result.content[0].text).toBe("pong");
    for (const m of messages.slice(1)) {
      expect(isListToolsResponse(m)).toBe(true);
    }
  });
});
