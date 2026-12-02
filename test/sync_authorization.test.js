import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import {
  create_sync_authorizer,
  is_lab_sync_request,
} from "../handlers/sync_authorization.js";

const env = {
  FRACTO_ADMIN_SYNC_LAB_BYPASS: "true",
  FRACTO_AUTH_MODE: "none",
  FRACTO_AUTH_REQUIRED: "false",
  FRACTO_UI_ORIGIN: "http://localhost:3106",
};
const id = "00000000-0000-4000-8000-000000000001";
test("asset transfer lab access permits only browser job actions, never peer uploads", () => {
  for (const [method, path] of [
    ["GET", "/asset-file-transfer/peers"],
    ["GET", `/asset-file-transfer/jobs/${id}`],
    ["POST", "/asset-file-transfer/jobs"],
    ["POST", `/asset-file-transfer/jobs/${id}/apply`],
    ["POST", `/asset-file-transfer/jobs/${id}/cancel`],
  ]) {
    assert.equal(is_lab_sync_request({ method, path }, env), true);
    assert.equal(
      is_lab_sync_request(
        { method, path },
        { ...env, FRACTO_AUTH_REQUIRED: "true" },
      ),
      false,
    );
  }
  for (const path of [
    "/asset-file-transfer/peer/sessions",
    `/asset-file-transfer/jobs/${id}/files`,
    "/asset-file-transfer/jobs/invalid/apply",
    "/internal/asset-file-transfer/sessions",
  ])
    assert.equal(is_lab_sync_request({ method: "POST", path }, env), false);
});
test("table bundles use the opt-in lab policy with an exact route allowlist", () => {
  for (const [method, path] of [
    ["GET", "/table-transfer/groups"],
    ["POST", "/table-transfer/export"],
    ["POST", "/table-transfer/import"],
  ]) {
    const req = {
      method,
      baseUrl: "/table-transfer",
      path: path.replace("/table-transfer", ""),
    };
    assert.equal(is_lab_sync_request(req, env), true);
    for (const override of [
      { FRACTO_ADMIN_SYNC_LAB_BYPASS: "false" },
      { FRACTO_AUTH_MODE: "oidc" },
      { FRACTO_AUTH_REQUIRED: "true" },
    ])
      assert.equal(is_lab_sync_request(req, { ...env, ...override }), false);
  }
  for (const [method, path] of [
    ["POST", "/table-transfer/groups"],
    ["GET", "/table-transfer/export"],
    ["GET", "/table-transfer/import"],
    ["DELETE", "/table-transfer/import"],
    ["POST", "/table-transfer/import/extra"],
    ["POST", "/table-transfer/peer/sessions"],
  ])
    assert.equal(is_lab_sync_request({ method, path }, env), false);
});

test("lab table groups and transfers accept only the trusted browser and preserve admin fallback", async () => {
  const app = express();
  let allowed = 0;
  app.use(
    "/table-transfer",
    create_sync_authorizer({
      env,
      administrator: (_req, res) => res.sendStatus(401),
    }),
  );
  app.use("/table-transfer", (_req, res) => {
    allowed++;
    res.json({ ok: true });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/table-transfer`;
  try {
    for (const [method, path] of [
      ["GET", "/groups"],
      ["POST", "/export"],
      ["POST", "/import"],
    ]) {
      assert.equal(
        (
          await fetch(base + path, {
            method,
            headers: { origin: env.FRACTO_UI_ORIGIN },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + path, {
            method,
            headers: { origin: "http://untrusted.example" },
          })
        ).status,
        403,
      );
      assert.equal((await fetch(base + path, { method })).status, 403);
    }
    assert.equal(
      (
        await fetch(base + "/groups", {
          headers: { referer: env.FRACTO_UI_ORIGIN + "/admin" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(base + "/export", {
          method: "POST",
          headers: { referer: env.FRACTO_UI_ORIGIN + "/admin" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + "/peer/sessions", {
          method: "POST",
          headers: { origin: env.FRACTO_UI_ORIGIN },
        })
      ).status,
      401,
    );
    assert.equal(allowed, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("instrument lab access has an exact browser-only route and method allowlist", () => {
  for (const [method, path] of [
    ["GET", "/instrument-transfer/peers"],
    ["GET", `/instrument-transfer/jobs/${id}`],
    ["POST", "/instrument-transfer/jobs"],
    ["POST", `/instrument-transfer/jobs/${id}/apply`],
    ["POST", `/instrument-transfer/jobs/${id}/cancel`],
  ]) {
    assert.equal(is_lab_sync_request({ method, path }, env), true);
    assert.equal(
      is_lab_sync_request(
        { method, path },
        { ...env, FRACTO_ADMIN_SYNC_LAB_BYPASS: "false" },
      ),
      false,
    );
    assert.equal(
      is_lab_sync_request(
        { method, path },
        { ...env, FRACTO_AUTH_MODE: "oidc" },
      ),
      false,
    );
  }
  for (const [method, path] of [
    ["PUT", `/instrument-transfer/jobs/${id}/apply`],
    ["POST", "/instrument-transfer/peers"],
    ["GET", "/instrument-transfer/jobs"],
    ["POST", "/instrument-transfer/jobs/bad/apply"],
    ["POST", `/instrument-transfer/jobs/${id}/cancel/extra`],
  ])
    assert.equal(is_lab_sync_request({ method, path }, env), false);
});
test("lab sync is opt-in, unavailable in authenticated mode, and restricted to sync routes", () => {
  const req = { method: "POST", path: "/database-sync/jobs" };
  assert.equal(is_lab_sync_request(req, env), true);
  assert.equal(
    is_lab_sync_request(req, { ...env, FRACTO_ADMIN_SYNC_LAB_BYPASS: "false" }),
    false,
  );
  assert.equal(
    is_lab_sync_request(req, { ...env, FRACTO_AUTH_MODE: "oidc" }),
    false,
  );
  assert.equal(
    is_lab_sync_request(req, { ...env, FRACTO_AUTH_REQUIRED: "true" }),
    false,
  );
  for (const path of [
    "/users",
    "/database-sync/peer/sessions",
    "/mesh-sync/peer/sessions",
    "/instrument-transfer/peer/sessions",
    "/internal/instrument-transfer/sessions",
    `/instrument-transfer/jobs/${id}/files`,
    "/query",
    `/database-sync/jobs/${id}/cancel`,
  ])
    assert.equal(is_lab_sync_request({ ...req, path }, env), false);
  assert.equal(
    is_lab_sync_request(
      { method: "POST", baseUrl: "/mesh-sync", path: `/jobs/${id}/apply` },
      env,
    ),
    true,
  );
  assert.equal(
    is_lab_sync_request(
      { method: "DELETE", path: `/mesh-sync/jobs/${id}` },
      env,
    ),
    false,
  );
});

test("lab preview and apply require the exact browser origin, including same-origin GET referrers", async () => {
  const app = express();
  let fallback = 0;
  const authorize = create_sync_authorizer({
    env,
    administrator: (_req, res) => {
      fallback++;
      res.status(401).json({ error: "admin required" });
    },
  });
  for (const prefix of [
    "/database-sync",
    "/mesh-sync",
    "/instrument-transfer",
  ]) {
    const router = express.Router();
    router.get("/peers", (_req, res) => res.json({ ok: true }));
    router.post("/jobs", (_req, res) => res.json({ ok: true }));
    router.post("/jobs/:id/apply", (_req, res) => res.json({ ok: true }));
    router.post("/jobs/:id/cancel", (_req, res) => res.json({ ok: true }));
    router.post("/peer/sessions", (_req, res) => res.json({ ok: true }));
    app.use(prefix, authorize, router);
  }
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const prefix of [
      "/database-sync",
      "/mesh-sync",
      "/instrument-transfer",
    ]) {
      assert.equal(
        (
          await fetch(base + prefix + "/peers", {
            headers: { origin: env.FRACTO_UI_ORIGIN },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + prefix + "/peers", {
            headers: { referer: env.FRACTO_UI_ORIGIN + "/admin" },
          })
        ).status,
        200,
      );
      assert.equal((await fetch(base + prefix + "/peers")).status, 403);
      assert.equal(
        (
          await fetch(base + prefix + "/jobs", {
            method: "POST",
            headers: { origin: env.FRACTO_UI_ORIGIN },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + prefix + `/jobs/${id}/apply`, {
            method: "POST",
            headers: { origin: "http://untrusted.example" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(base + prefix + "/peer/sessions", {
            method: "POST",
            headers: { origin: env.FRACTO_UI_ORIGIN },
          })
        ).status,
        401,
      );
    }
    assert.equal(
      (
        await fetch(base + `/instrument-transfer/jobs/${id}/cancel`, {
          method: "POST",
          headers: { origin: env.FRACTO_UI_ORIGIN },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(base + `/instrument-transfer/jobs/${id}/cancel`, {
          method: "POST",
          headers: { origin: "http://untrusted.example" },
        })
      ).status,
      403,
    );
    assert.equal(fallback, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
