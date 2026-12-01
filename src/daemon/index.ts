import { loadConfig } from "../shared/config.ts";
import { Bridge } from "./bridge.ts";
import { DiscordJsPort } from "./discord.ts";
import { startSocketServer } from "./socket.ts";

export { Bridge } from "./bridge.ts";

const SHUTDOWN_IDLE_MS = 5000;

function log(msg: string): void {
  console.error(`${new Date().toISOString()} ${msg}`);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const port = new DiscordJsPort(config);
  await port.start();
  log(`connected to Discord; forum ${config.forumChannelId}`);

  const bridge = new Bridge(config, port, { log });
  const server = await startSocketServer(config.socketPath, bridge.socketHandlers);
  bridge.attachSocket(server);
  log(`listening on ${config.socketPath}`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received; shutting down`);
    try {
      await bridge.stop(SHUTDOWN_IDLE_MS);
      server.stop();
      await port.stop();
    } catch (err) {
      log(`error during shutdown: ${String(err)}`);
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

if (import.meta.main) {
  main().catch((err) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
