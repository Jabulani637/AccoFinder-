'use strict';
const { Portal } = require('./Portal');
const { Logger } = require('./core/Logger');

/** Entry point for `node src/server.js` (also what scripts/dev-up.ps1 launches). */
(async () => {
  try {
    await new Portal().start();
  } catch (err) {
    Logger.error(`portal failed to start: ${err.message}`);
    process.exit(1);
  }
})();
