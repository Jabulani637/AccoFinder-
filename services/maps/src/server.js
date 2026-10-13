'use strict';

const path = require('path');

const Config = require('./core/Config');
const Logger = require('./core/Logger');
const { MapsService } = require('./MapsService');
const { MapsApp } = require('./MapsApp');

/** Boot the map service. Nothing here reads a listing — that is the caller's business. */
async function main() {
  const config = Config.load(path.resolve(__dirname, '..'));
  const logger = new Logger({ service: config.service });
  const service = new MapsService({ config, logger });
  const app = new MapsApp({ config, logger, service });

  await app.listen();
  logger.info('providers ready', service.capabilities());

  const shutdown = (signal) => {
    logger.info(`${signal} — stopping`);
    app.close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 4000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return app;
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[maps] FATAL ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { main };
