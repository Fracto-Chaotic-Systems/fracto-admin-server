import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { internal_service_headers } from "@fracto/sdk/utils/ServiceAuthorization.js";
import {
  create_mesh_peer_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";
import { mesh_request } from "../handlers/mesh_sync_transport.js";
import {
  replicate_batch,
  start_replication,
} from "../handlers/mesh_replication.js";
import { randomUUID } from "node:crypto";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { build_browser_mesh } from "@fracto/sdk/terrain/BrowserMesh.js";

if (!isMainThread) {
  const headers = {
    ...internal_service_headers(),
    origin: "http://localhost:3106",
    "X-Fracto-Mesh-Client": randomUUID(),
    "Content-Type": "application/octet-stream",
  };
  async function request(route, method, body) {
    const response = await fetch(workerData + "/mesh-work/" + route, {
      headers,
      method,
      body,
      signal: AbortSignal.timeout(30000),
    });
    if (response.status !== 200)
      throw Error(
        route + " " + response.status + " " + (await response.text()),
      );
    return response.json();
  }
  parentPort.on("message", async (count) => {
    const samples = [];
    for (let i = 0; i < count; i++) {
      const start = performance.now();
      const { token, metadata } = await request("claim", "POST");
      const tile = await request(token + "/source", "GET");
      const { compressed } = await build_browser_mesh(tile, metadata);
      await request(token + "/result", "PUT", compressed);
      samples.push({
        ms: performance.now() - start,
        bytes: compressed.byteLength,
      });
    }
    parentPort.postMessage(samples);
  });
  parentPort.postMessage("ready");
} else
  test("two isolated mesh servers", { timeout: 180000 }, async (t) => {
    const old = process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
    process.env.FRACTO_INTERNAL_SERVICE_TOKEN = randomUUID();
    const token = randomUUID(),
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-canary-")),
      servers = [],
      fixtures = [],
      workers = [];
    let timer;
    t.after(async () => {
      clearInterval(timer);
      await Promise.all(workers.map((w) => w.terminate()));
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      for (const fixture of fixtures) await fixture.close();
      if (old === undefined) delete process.env.FRACTO_INTERNAL_SERVICE_TOKEN;
      else process.env.FRACTO_INTERNAL_SERVICE_TOKEN = old;
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    const make = async (name, peer, layout) => {
      const root = path.join(directory, name);
      await fs.mkdir(root);
      const f = await launch_service_fixture(
        new URL(
          "../../fracto-tiles-server/test/mesh_fixture.mjs",
          import.meta.url,
        ),
        {
          root,
          layout,
          identity: { source_generation: "replication-v1" },
          canary: true,
          paged: true,
          replica: peer,
        },
      );
      fixtures.push(f);
      const local = (route, body) =>
        mesh_request(
          f.base + "/internal/mesh-sync" + route,
          body,
          internal_service_headers(),
        );
      const app = express();
      app.use(
        "/mesh-sync/peer",
        create_mesh_peer_router({
          local,
          peers: () => new Map(),
          replicationPeers: new Map([[peer, { token }]]),
        }),
      );
      const server = app.listen(0, "127.0.0.1");
      servers.push(server);
      await once(server, "listening");
      return {
        peer,
        f,
        local,
        status: () => local("/replication/status", { peer }),
        clients: await Promise.all(
          Array.from({ length: 4 }, async () => {
            const w = new Worker(new URL(import.meta.url), {
              workerData: f.base,
            });
            workers.push(w);
            await once(w, "message");
            return w;
          }),
        ),
        destination: {
          token,
          endpoint: "http://127.0.0.1:" + server.address().port,
        },
      };
    };
    const a = await make("A", "B", "shortcode"),
      b = await make("B", "A", "level");
    const pair = [a, b];
    async function configure(
      node,
      enabled,
      direction = "both",
      batch = 8,
      parallel = 2,
    ) {
      const { settings } = await node.status();
      const saved = await node.local("/replication/save", {
        peer: node.peer,
        settings: {
          ...settings,
          enabled,
          direction,
          batch,
          parallel,
          retry: 5,
        },
      });
      assert.equal(saved.settings.enabled, enabled);
    }
    async function generate(node, prefix, n, clients) {
      const codes = Array.from(
        { length: n },
        (_, i) => prefix + i.toString(4).padStart(node === a ? 11 : 12, "0"),
      );
      const id = await node.f.request("begin", { codes });
      const samples = (
        await Promise.all(
          node.clients.slice(0, clients).map((w) => {
            const result = once(w, "message");
            w.postMessage(n / clients);
            return result.then(([s]) => s);
          }),
        )
      ).flat();
      const job = await node.f.request("complete", { id });
      assert.equal(job.status, "completed");
      assert.equal(job.created, n);
      return { codes, samples };
    }
    async function verify(codes) {
      const hashes = await Promise.all(
        pair.map((node) => node.f.request("hashes", { codes })),
      );
      assert.deepEqual(...hashes);
    }
    const send = (remote) =>
      replicate_batch("B", b.destination, a.local, remote);
    await configure(b, true, "receive", 1, 1);
    await configure(a, true, "send", 1, 1);
    const pilot = await generate(a, "0", 1, 1);
    await assert.rejects(
      send(async (...args) => {
        const response = await peer_mesh_request(...args);
        if (args[1] === "/replication/receive")
          throw Error("lost acknowledgement");
        return response;
      }),
      /lost acknowledgement/,
    );
    await verify(pilot.codes);
    await configure(a, false);
    assert.equal(await send(), 0);
    await delay(5100);
    await configure(a, true, "send", 1, 1);
    assert.equal(await send(), 1);
    assert.equal((await a.status()).stats.duplicates, 1);
    await b.f.request("loseReplica", { code: pilot.codes[0] });
    await a.f.request("expireCheck");
    await send();
    await send();
    assert.equal((await a.status()).stats.repairs, 1);
    await verify(pilot.codes);
    assert.equal(
      (await b.f.request("replica", { code: pilot.codes[0] })).queue.length,
      0,
    );
    const configureBoth = (enabled) =>
      Promise.all(pair.map((node) => configure(node, enabled)));
    await configureBoth(false);
    await Promise.all(pair.map((node) => generate(node, "1", 4, 4)));
    const stats = async () =>
      Promise.all(pair.map(async (node) => (await node.status()).stats));
    let active = 0,
      errors = [];
    timer = start_replication(
      new Map([
        ["B", b.destination],
        ["A", a.destination],
      ]),
      async (peer, dest) => {
        active++;
        try {
          return await replicate_batch(
            peer,
            dest,
            peer === "B" ? a.local : b.local,
          );
        } catch (e) {
          errors.push(e);
          throw e;
        } finally {
          active--;
        }
      },
    );
    const count = 64;
    async function run(enabled, prefix) {
      await configureBoth(enabled);
      const before = await stats(),
        start = performance.now();
      const results = await Promise.all(
        pair.map((node) => generate(node, prefix, count, 4)),
      );
      const end = performance.now(),
        samples = results.flatMap((r) => r.samples).sort((x, y) => x.ms - y.ms);
      let after,
        peak = 0,
        storedAtFinish;
      do {
        after = await stats();
        storedAtFinish ??= after.map((s, i) => s.stored - before[i].stored);
        peak = Math.max(peak, ...after.map((s) => s.pending));
        assert.ok(performance.now() - end < 45000, JSON.stringify(after));
        if (errors.length) throw errors[0];
        if (
          !active &&
          after.every(
            (s, i) =>
              s.pending === 0 &&
              s.active === 0 &&
              s.retrying === 0 &&
              s.stored - before[i].stored === (enabled ? count : 0),
          )
        )
          break;
        await delay(100);
      } while (true);
      const drain = performance.now() - end;
      const bytes = samples.reduce((sum, s) => sum + s.bytes, 0);
      if (enabled) {
        await verify(results.flatMap((r) => r.codes));
        assert.equal(
          after.reduce((sum, s, i) => sum + s.bytes - before[i].bytes, 0),
          bytes,
        );
      }
      for (const [i, node] of pair.entries()) {
        const { queue } = await node.f.request("replica", {
          code: results[i].codes[0],
        });
        assert.equal(queue.length, (i === 0 ? 1 : 0) + (enabled ? count : 0));
        assert.ok(queue.every((row) => row.state === "delivered"));
      }
      console.log({
        enabled,
        bytes,
        ms: Math.round(end - start),
        rate: (samples.length * 1000) / (end - start),
        p50: samples[Math.ceil(samples.length * 0.5) - 1].ms,
        p95: samples[Math.ceil(samples.length * 0.95) - 1].ms,
        storedAtFinish,
        peakAtDrain: peak,
        drainMs: Math.round(drain),
      });
    }
    await run(false, "2");
    await run(true, "3");
    await configureBoth(false);
    const rollback = await generate(b, "0", 1, 1);
    await delay(2200);
    assert.equal((await b.status()).stats.pending, 0);
    assert.equal(
      (await a.f.request("replica", { code: rollback.codes[0] })).validated,
      false,
    );
    assert.deepEqual(errors, []);
  });
