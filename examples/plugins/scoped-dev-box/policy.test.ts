import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { safeBody, workspace } from "./policy.ts";

const caller = "thr_aaaaaaaaaa",
  peer = "thr_bbbbbbbbbb",
  env = "env_cccccccccc",
  project = "proj_personal";
await test("only live, same-owner threads on the configured host in one workspace", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-bridge-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const key = randomBytes(32);
  await writeFile(join(dataDir, "thread-token-key"), key.toString("hex"));
  const token =
    "bbt_" + createHmac("sha256", key).update(caller).digest("base64url");
  const scope = {
    dataDir,
    projectId: project,
    hostId: "host_test",
    ownerId: "owner",
  };
  const db = new DatabaseSync(join(dataDir, "bb.db"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE threads(id,environment_id,project_id,created_by_user_id,visibility,deleted_at,archived_at);
 CREATE TABLE environments(id,project_id,host_id,status);
 INSERT INTO environments VALUES ('${env}','${project}','host_test','ready');
 INSERT INTO threads VALUES ('${caller}','${env}','${project}','owner','visible',NULL,NULL),('${peer}','${env}','${project}','owner','visible',NULL,NULL);`);
  assert.equal(await workspace(scope, caller, peer, token), env);
  assert.equal(await workspace(scope, peer, caller, token), null);
  assert.equal(
    await workspace({ ...scope, hostId: "other" }, caller, peer, token),
    null,
  );
  assert.equal(
    await workspace(scope, caller, peer, "bbt_" + "x".repeat(43)),
    null,
  );
  for (const update of [
    "environment_id='other'",
    "project_id='other'",
    "created_by_user_id='other'",
    "visibility='hidden'",
    "deleted_at=1",
    "archived_at=1",
  ]) {
    db.exec(`UPDATE threads SET ${update} WHERE id='${peer}'`);
    assert.equal(await workspace(scope, caller, peer, token), null);
    db.exec(
      "UPDATE threads SET environment_id='env_cccccccccc',project_id='proj_personal',created_by_user_id='owner',visibility='visible',deleted_at=NULL,archived_at=NULL",
    );
  }
  db.exec("UPDATE threads SET archived_at=1 WHERE id='" + caller + "'");
  assert.equal(await workspace(scope, caller, peer, token), null);
});
await test("terminal must be an empty interactive shell in the calling thread", () => {
  const body = {
    target: { kind: "thread", threadId: caller },
    start: { mode: "shell" },
    cols: 120,
    rows: 40,
  };
  const check = (data: unknown) =>
    safeBody("/api/v1/terminals", data, caller, env, project);
  assert.ok(check(body));
  for (const extra of [
    { target: { kind: "thread", threadId: peer } },
    { target: { kind: "host_path", hostId: "other", cwd: "/" } },
    { start: { mode: "command", command: "date" } },
    { start: { mode: "shell", argv: ["date"] } },
    { title: "\u001b[0m" },
    { id: "other" },
  ])
    assert.equal(check({ ...body, ...extra }), null);
});
await test("spawn pins provider, workspace and permissions, with text-only input", () => {
  const body = {
    projectId: project,
    senderThreadId: caller,
    origin: "cli",
    environment: { type: "project-default" },
    input: [{ type: "text", text: "Review", mentions: [] }],
  };
  const check = (data: unknown) =>
    safeBody("/api/v1/threads", data, caller, env, project);
  const result = check(body);
  assert.ok(result && "environment" in result);
  assert.deepEqual(result.environment, { type: "reuse", environmentId: env });
  assert.equal(result.permissionMode, "accept-edits");
  assert.equal(result.parentThreadId, caller);
  assert.equal(result.parentNotifications, "off");
  assert.equal(result.visibility, "visible");
  assert.deepEqual(
    check({ ...body, parentThreadId: caller, parentNotifications: "off" }),
    result,
  );
  for (const extra of [
    { senderThreadId: peer },
    { parentThreadId: peer },
    { parentNotifications: "auto" },
    { projectId: "other" },
    { permissionMode: "full" },
    { environment: { type: "reuse", environmentId: "other" } },
    { providerId: "other" },
    { sourceThreadId: peer },
    { input: [{ type: "file" }] },
  ])
    assert.equal(check({ ...body, ...extra }), null);
});
