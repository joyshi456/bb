import { createServer, request } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { spawn } from "node:child_process";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Duplex } from "node:stream";

import { scopedCli, type Scope } from "./policy.ts";
export function devBox(
  bb: BbPluginApi,
  config: Scope & { sshAlias: string; hostname: string },
) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/u.test(config.hostname) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/u.test(config.sshAlias)
  )
    throw Error("Invalid SSH configuration");

  bb.background.service("ssh", {
    async start(signal) {
      const target = { hostname: "127.0.0.1", port: 38886 };
      const sockets = new Set<Duplex>();
      const cli = scopedCli(config, target.port);
      const server = createServer((req, res) => {
        const path = req.url;
        if (
          path?.startsWith("/api/v1/threads") ||
          path?.startsWith("/api/v1/terminals")
        ) {
          void cli(req, res);
          return;
        }
        const gateway =
          path === "/api/v1/plugins/bb--mcp-gateway/http/mcp" &&
          ["GET", "POST", "DELETE"].includes(req.method ?? "") &&
          req.headers.authorization?.startsWith("Bearer ") &&
          typeof req.headers["x-bb-mcp-token"] === "string";
        if (!(
          gateway ||
          (req.method === "GET" &&
            (path === "/install/bb-app.tgz" || path === "/install.sh")) ||
          (req.method === "POST" && path === "/internal/hosts/enroll") ||
          (req.headers.authorization &&
            path &&
            !path.includes("..") &&
            /^\/internal\/(session|plugins|skills)\/[a-zA-Z0-9_./-]+$/.test(
              path.split("?")[0],
            ))
        )) {
          res.writeHead(403).end();
          return;
        }
        const headers: Record<string, string> = {};
        for (const key of [
          ...(gateway
            ? [
                "accept",
                "x-bb-mcp-token",
                "mcp-session-id",
                "mcp-protocol-version",
                "last-event-id",
              ]
            : []),
          "content-type",
          "content-encoding",
          "accept-encoding",
          "x-bb-enrollment",
          "authorization",
          "if-none-match",
        ]) {
          const value = req.headers[key];
          if (typeof value === "string") headers[key] = value;
        }
        const upstream = request(
          { ...target, path, method: req.method, headers },
          (reply) => {
            if (gateway) res.on("close", () => reply.destroy());
            res.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(res);
          },
        );
        upstream.on("error", () => res.destroy());
        req.pipe(upstream);
      });
      server.on("upgrade", (req, socket, head) => {
        if (
          req.url?.split("?")[0] !== "/internal/ws" ||
          req.method !== "GET" ||
          !req.headers.authorization
        ) {
          socket.destroy();
          return;
        }
        const upstream = request({
          ...target,
          path: req.url,
          headers: {
            authorization: req.headers.authorization,
            connection: "Upgrade",
            "sec-websocket-protocol":
              req.headers["sec-websocket-protocol"] ?? "",
            upgrade: "websocket",
            "sec-websocket-key": req.headers["sec-websocket-key"] ?? "",
            "sec-websocket-version": "13",
          },
        });
        upstream.on("error", () => socket.destroy());
        upstream.on("response", (reply) => {
          reply.resume();
          socket.destroy();
        });
        upstream.on("upgrade", (reply, peer, extra) => {
          socket.write(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Connection: Upgrade",
              "Upgrade: websocket",
              ...(reply.headers["sec-websocket-protocol"]
                ? [
                    "Sec-WebSocket-Protocol: " +
                      reply.headers["sec-websocket-protocol"],
                  ]
                : []),
              "Sec-WebSocket-Accept: " + reply.headers["sec-websocket-accept"],
              "",
              "",
            ].join("\r\n"),
          );
          peer.on("error", () => socket.destroy());
          socket.on("close", () => peer.destroy());
          peer.on("close", () => socket.destroy());
          if (head.length) peer.write(head);
          if (extra.length) socket.write(extra);
          socket.pipe(peer).pipe(socket);
        });
        upstream.end();
      });
      server.on("connection", (s) => {
        sockets.add(s);
        s.on("error", () => s.destroy());
        s.on("close", () => sockets.delete(s));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw Error("No listener");
        while (!signal.aborted) {
          const proc = spawn(
            "/usr/bin/ssh",
            [
              "-NT",
              "-o",
              "BatchMode=yes",
              "-o",
              "StrictHostKeyChecking=yes",
              "-o",
              "ConnectTimeout=20",
              "-o",
              "ExitOnForwardFailure=yes",
              "-o",
              "ServerAliveCountMax=2",
              "-o",
              "HostName=" + config.hostname,
              "-R",
              "127.0.0.1:39886:127.0.0.1:" + address.port,
              config.sshAlias,
            ],
            {
              env: {
                ...process.env,
                PATH:
                  process.env.HOME +
                  "/.local/bin:/opt/homebrew/bin:/usr/local/bin:" +
                  process.env.PATH,
              },
            },
          );
          proc.stderr.on("data", (chunk) =>
            bb.log.warn(String(chunk).slice(0, 280)),
          );
          proc.stdout.resume();
          const stop = () => {
            proc.kill();
          };
          signal.addEventListener("abort", stop, { once: true });
          try {
            await once(proc, "close");
          } finally {
            signal.removeEventListener("abort", stop);
          }
          if (!signal.aborted)
            await wait(60000, undefined, { signal }).catch(() => {});
        }
      } finally {
        server.close();
        for (const s of sockets) s.destroy();
      }
    },
  });
}
