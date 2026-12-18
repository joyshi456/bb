import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:http";

const exec = promisify(execFile);
export interface Scope {
  dataDir: string;
  hostId: string;
  projectId: string;
  ownerId: string;
}
const thread = /^thr_[a-z0-9]{10}$/u;
const readRoute =
  /^\/api\/v1\/threads\/(thr_[a-z0-9]{10})(?:\/(?:output|prompt-history|default-execution-options|timeline(?:\?segmentLimit=(?:[1-9][0-9]?|100))?))?$/u;
const create = "/api/v1/threads";
const terminal = "/api/v1/terminals";

export async function workspace(
  scope: Scope,
  caller: string,
  target: string,
  token: string,
) {
  if (
    !thread.test(caller) ||
    !thread.test(target) ||
    !/^bbt_[\w-]{43}$/u.test(token)
  )
    return null;
  const key = (
    await readFile(join(scope.dataDir, "thread-token-key"), "utf8")
  ).trim();
  if (!/^[a-f0-9]{64}$/iu.test(key)) return null;
  const signature = createHmac("sha256", Buffer.from(key, "hex"))
    .update(caller)
    .digest("base64url");
  if (!timingSafeEqual(Buffer.from(token), Buffer.from("bbt_" + signature)))
    return null;
  const { stdout } = await exec(
    "/usr/bin/sqlite3",
    [
      "-batch",
      "-init",
      "/dev/null",
      "-readonly",
      "-json",
      join(scope.dataDir, "bb.db"),
      `SELECT e.id,e.host_id,c.project_id,c.created_by_user_id
 FROM threads c JOIN environments e ON c.environment_id=e.id
 JOIN threads t ON t.environment_id=e.id AND t.project_id=c.project_id
 AND t.created_by_user_id=c.created_by_user_id
 WHERE c.id='${caller}' AND t.id='${target}' AND e.project_id=c.project_id
 AND e.status='ready' AND c.visibility='visible' AND t.visibility='visible'
 AND c.deleted_at IS NULL AND c.archived_at IS NULL
 AND t.deleted_at IS NULL AND t.archived_at IS NULL`,
    ],
    { timeout: 2000, maxBuffer: 4096 },
  );
  if (!stdout.trim()) return null;
  const [row] = JSON.parse(stdout);
  return row?.host_id === scope.hostId &&
    row.project_id === scope.projectId &&
    row.created_by_user_id === scope.ownerId &&
    /^env_[a-z0-9]{10}$/u.test(row.id)
    ? row.id
    : null;
}

function only(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => keys.includes(k))
  );
}
export function safeBody(
  path: string,
  b: unknown,
  caller: string,
  env: string,
  projectId: string,
) {
  if (path === terminal) {
    if (
      !only(b, ["cols", "rows", "target", "start", "title"]) ||
      !only(b.target, ["kind", "threadId"]) ||
      b.target.kind !== "thread" ||
      b.target.threadId !== caller ||
      !only(b.start, ["mode"]) ||
      b.start.mode !== "shell"
    )
      return null;
    if (
      b.title !== undefined &&
      (typeof b.title !== "string" ||
        !b.title.trim() ||
        b.title.length > 100 ||
        /\p{C}/u.test(b.title))
    )
      return null;
    if (
      !Number.isInteger(b.cols) ||
      !Number.isInteger(b.rows) ||
      typeof b.cols !== "number" ||
      typeof b.rows !== "number" ||
      b.cols < 1 ||
      b.rows < 1 ||
      b.cols > 500 ||
      b.rows > 300
    )
      return null;
    return {
      target: { kind: "thread", threadId: caller },
      start: { mode: "shell" },
      cols: b.cols,
      rows: b.rows,
      title: b.title,
    };
  }
  if (
    path !== create ||
    !only(b, [
      "projectId",
      "senderThreadId",
      "parentThreadId",
      "parentNotifications",
      "providerId",
      "permissionMode",
      "environment",
      "input",
      "origin",
      "startedOnBehalfOf",
      "originKind",
    ]) ||
    b.projectId !== projectId ||
    b.senderThreadId !== caller ||
    (b.parentThreadId !== undefined && b.parentThreadId !== caller) ||
    (b.parentNotifications !== undefined && b.parentNotifications !== "off") ||
    b.origin !== "cli" ||
    b.startedOnBehalfOf != null ||
    b.originKind != null ||
    (b.providerId !== undefined && b.providerId !== "codex") ||
    (b.permissionMode !== undefined && b.permissionMode !== "accept-edits") ||
    !only(b.environment, ["type", "environmentId"]) ||
    !(
      (b.environment.type === "project-default" &&
        b.environment.environmentId === undefined) ||
      (b.environment.type === "reuse" && b.environment.environmentId === env)
    ) ||
    !Array.isArray(b.input) ||
    b.input.length !== 1
  )
    return null;
  const [item] = b.input;
  if (
    !only(item, ["type", "text", "mentions"]) ||
    item.type !== "text" ||
    typeof item.text !== "string" ||
    !item.text.trim() ||
    !Array.isArray(item.mentions) ||
    item.mentions.length
  )
    return null;
  return {
    projectId,
    senderThreadId: caller,
    parentThreadId: caller,
    parentNotifications: "off",
    origin: "cli",
    environment: { type: "reuse", environmentId: env },
    providerId: "codex",
    permissionMode: "accept-edits",
    visibility: "visible",
    input: [{ type: "text", text: item.text, mentions: [] }],
  };
}

export function scopedCli(scope: Scope, port: number) {
  const cooldown = new Map<string, number>();
  return async (req: IncomingMessage, res: ServerResponse) => {
    const deny = () => {
      if (!res.headersSent) res.writeHead(403);
      res.end();
    };
    try {
      const path = req.url ?? "";
      const read = req.method === "GET" ? readRoute.exec(path) : null;
      const write =
        req.method === "POST" && (path === terminal || path === create);
      const h = req.headers,
        caller = h["x-bb-caller-thread"],
        token = h["x-bb-caller-thread-token"];
      if (
        (!read && !write) ||
        typeof caller !== "string" ||
        typeof token !== "string" ||
        h["x-bb-cli"] !== "1" ||
        !h.authorization?.startsWith("Bearer ") ||
        h.origin !== undefined ||
        h["sec-fetch-site"] !== undefined ||
        h["transfer-encoding"] !== undefined ||
        h["content-encoding"] !== undefined
      )
        return deny();
      const size = Number(h["content-length"] ?? 0);
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 32768 ||
        (!write && size !== 0)
      )
        return deny();
      let raw: unknown;
      if (write) {
        if (
          !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(
            h["content-type"] ?? "",
          ) ||
          !size
        )
          return deny();
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      const env = await workspace(scope, caller, read?.[1] ?? caller, token);
      if (!env) return deny();
      let body: string | undefined;
      if (write) {
        const data = safeBody(path, raw, caller, env, scope.projectId);
        if (!data) return deny();
        const now = Date.now();
        for (const [key, end] of cooldown) if (end <= now) cooldown.delete(key);
        if (cooldown.has(path)) {
          res.writeHead(429).end();
          return;
        }
        cooldown.set(path, now + 5000);
        body = JSON.stringify(data);
      }
      const upstream = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: req.method,
          headers: {
            authorization: h.authorization,
            "x-bb-cli": "1",
            "x-bb-caller-thread": caller,
            "x-bb-caller-thread-token": token,
            ...(body
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(body),
                }
              : {}),
          },
        },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
          reply.on("error", () => res.destroy());
          reply.pipe(res);
        },
      );
      res.on("close", () => upstream.destroy());
      upstream.setTimeout(30000, () => upstream.destroy());
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      upstream.end(body);
    } catch {
      return deny();
    }
  };
}
