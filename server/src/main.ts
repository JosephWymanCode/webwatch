import { config, ensureDataDirs, paths, VERSION } from "./config.js";
import { openDb, setDb } from "./db/index.js";
import { buildApp } from "./app.js";
import { startScheduler, stopScheduler } from "./engine/scheduler.js";
import { closeBrowser } from "./fetch/browser.js";
import { log } from "./log.js";
import { openBindError } from "./auth.js";

const refusal = openBindError(config.host, config.password, config.allowNoPassword);
if (refusal) {
  log.error(refusal);
  process.exit(1);
}

ensureDataDirs();
setDb(openDb(paths.db));

const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
log.info(`WebWatch ${VERSION} running at http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}`);
log.info(`Data folder: ${config.dataDir}`);
if (config.scheduler) startScheduler();

async function shutdown() {
  log.info("Shutting down…");
  stopScheduler();
  await closeBrowser();
  await app.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
