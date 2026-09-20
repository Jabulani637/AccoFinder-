'use strict';

const Kernel = require('./Kernel');
const Config = require('./core/Config');
const Logger = require('./core/Logger');

/**
 * Entry point for services/web (accofinder.localhost). Thin by design: build the
 * dependency graph, listen on CF_PORT (default 3020), and shut down cleanly so
 * scripts/dev-down.ps1 does not leave a socket behind.
 */
async function main() {
  const config = new Config(process.env);
  const logger = new Logger({ service: 'web' });
  const kernel = new Kernel({ config, logger });

  try {
    await kernel.start();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      logger.error(`port ${config.port} is already in use — set CF_PORT to another port for this run`, {
        hint: 'e.g. CF_PORT=3010 node src/server.js',
      });
    } else {
      logger.error('startup failed', { message: err.message, stack: err.stack });
    }
    process.exitCode = 1;
    await kernel.stop().catch(() => {});
    return;
  }

  const shutdown = async (signal) => {
    logger.info(`${signal} received, closing`);
    try {
      await kernel.stop();
    } catch (err) {
      logger.error('shutdown failed', { message: err.message });
    }
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { message: reason instanceof Error ? reason.message : String(reason) });
  });
}

if (require.main === module) {
  main();
}

module.exports = { main };
