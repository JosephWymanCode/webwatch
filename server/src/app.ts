import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { config, paths } from "./config.js";
import { isLoopback, registerAuth, registerHostCheck, trustHops } from "./auth.js";
import { registerRoutes } from "./api/routes.js";
import { registerPickerRoutes } from "./api/picker.js";
import { registerCategoryRoutes } from "./api/categories.js";
import { getDb } from "./db/index.js";

export async function buildApp() {
  const app = Fastify({
    logger: { level: "warn" },
    bodyLimit: 5 * 1024 * 1024,
    // A hop count (not `true`), so a client can't fake its address by sending its own X-Forwarded-For.
    trustProxy: trustHops(config.trustProxy),
  });

  // Optional password — set WEBWATCH_PASSWORD before exposing to a network.
  if (config.password) registerAuth(app, config.password);
  else if (isLoopback(config.host)) registerHostCheck(app);

  // A page on another site must not be able to trigger actions (body-less POSTs like "check now" need no preflight).
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["sec-fetch-site"] === "cross-site") {
      return reply.status(403).send({ error: "Cross-site request blocked" });
    }
  });

  // For Docker/uptime checks: no password needed, and it reports nothing but whether the database answers.
  app.get("/healthz", async (_req, reply) => {
    try {
      getDb().prepare("SELECT 1").get();
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });

  await registerRoutes(app);
  await registerPickerRoutes(app);
  await registerCategoryRoutes(app);

  fs.mkdirSync(paths.snapshots, { recursive: true });
  await app.register(fastifyStatic, { root: paths.snapshots, prefix: "/snapshots/", decorateReply: false });

  const indexHtml = path.join(config.webDist, "index.html");
  if (fs.existsSync(indexHtml)) {
    // wildcard (default) serves files added after startup too, e.g. a rebuilt bundle with new hashes.
    await app.register(fastifyStatic, { root: config.webDist, prefix: "/" });
    // SPA fallback: unknown non-API page URLs serve the dashboard. Missing files (/x.js) stay 404.
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?")[0];
      if (req.method === "GET" && !pathname.startsWith("/api/") && !/\.[a-z0-9]+$/i.test(pathname)) {
        reply.type("text/html").send(fs.readFileSync(indexHtml));
      } else reply.status(404).send({ error: "Not found" });
    });
  } else {
    app.get("/", async (_req, reply) =>
      reply
        .type("text/html")
        .send("<h1>WebWatch API is running</h1><p>The dashboard has not been built yet. Run <code>npm run build</code>, or use <code>npm run dev</code> and open http://localhost:5173.</p>"),
    );
  }
  return app;
}
