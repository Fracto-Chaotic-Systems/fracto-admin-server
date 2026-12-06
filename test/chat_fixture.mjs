import express from "express";
import { mock } from "node:test";
import { serve_fixture } from "@fracto/sdk/testing/ServiceFixture.js";
import { create_chat_router } from "../handlers/chat.js";

if (process.argv.includes("--serve-fixture")) {
  const options = JSON.parse(process.env.FRACTO_TEST_FIXTURE_OPTIONS || "{}");
  if (options.controlled_timeout) mock.timers.enable({ apis: ["setTimeout"] });
  let credential_reads = 0;
  const app = express();
  app.use(
    "/chat",
    create_chat_router({
      environment: { FRACTO_AI_PORT: String(options.port) },
      authorize: (req, res, next) =>
        !options.require_cookie || req.headers.cookie === "session=admin"
          ? next()
          : res.status(401).json({ error: "UNAUTHORIZED" }),
      get_token: () => {
        credential_reads++;
        return options.token;
      },
      fetch_ai: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...init.headers, Connection: "close" },
        }),
      ...(options.timeout_ms ? { timeout_ms: options.timeout_ms } : {}),
    }),
  );
  await serve_fixture(app, express, {
    stats: () => ({ credential_reads }),
    expire_timeout: () => {
      if (!options.controlled_timeout)
        throw Error("Controlled timeout is disabled");
      mock.timers.tick(options.timeout_ms);
      return { expired: true };
    },
  });
}
