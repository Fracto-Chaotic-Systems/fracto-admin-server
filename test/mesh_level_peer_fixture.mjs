import express from "express";
import {
  launch_service_fixture,
  serve_fixture,
} from "@fracto/sdk/testing/ServiceFixture.js";
import { MeshLevelCoordinator } from "../handlers/mesh_levels.js";
import {
  create_mesh_peer_router,
  peer_mesh_request,
} from "../handlers/mesh_sync.js";

if (process.argv.includes("--serve-fixture")) {
  const owner = await launch_service_fixture(
    new URL(
      "../../fracto-tiles-server/test/mesh_levels_fixture.mjs",
      import.meta.url,
    ),
  );
  const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS || "{}");
  const map = new Map(),
    app = express();
  const local = (_, body) => owner.request("apply", { id: "A", body });
  const coordinator = new MeshLevelCoordinator({
    local,
    remote: peer_mesh_request,
    peers: () => map,
    env: {},
  });
  // Match the pre-onboarding router, which sent unknown policy paths to
  // the browser Origin guard while exposing replication identity proofs.
  if (options.legacy_identity)
    app.use((req, res, next) =>
      req.path.endsWith("/level-policy/identify")
        ? res.status(403).json({ error: "Untrusted request origin" })
        : next(),
    );
  const peerRouter = create_mesh_peer_router({
    local,
    peers: () => map,
    replicationPeers: map,
    levels: coordinator,
  });
  app.use("/mesh-sync/peer", peerRouter);
  app.use("/api/admin/mesh-sync/peer", peerRouter);
  await serve_fixture(app, express, {
    configure({ peers }) {
      map.clear();
      for (const [url, destination] of peers) map.set(url, destination);
      return true;
    },
    discover: async () => {
      await coordinator.discover();
      return coordinator.view();
    },
    read: () => coordinator.snapshot(),
    invite: (body) => coordinator.onboarding.invite(body),
    join: (body) => coordinator.onboarding.join(body),
    approve: (body) => coordinator.onboarding.approve(body),
    tick: () => coordinator.tick(),
    save: (body) => coordinator.save(body),
    send({ url, operation }) {
      return peer_mesh_request(map.get(url), "/level-policy/reserve", {
        operation,
      });
    },
  }, { close: () => owner.close() });
}
