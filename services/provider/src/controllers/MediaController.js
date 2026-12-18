'use strict';

const fs = require('fs');
const { HttpError } = require('../core/HttpError');

/**
 * MediaController — the photographs and clips on a maintenance thread.
 *
 * These bytes used to come off the static mount in `core/App`, which meant a URL was the only
 * thing between the internet and the inside of somebody's home: no session, no party check, no
 * record of who looked. The mount now stops short of this prefix (CONTRACTS §7) and every read
 * runs through here, so the rule is the one the thread page already applies — tenant, host, or
 * the provider assigned to that job — and a file whose row was deleted answers 404.
 *
 * `IssueThreadService.fileFor` decides; this class only turns the answer into a response.
 */
class MediaController {
  constructor({ thread, config, logger = null }) {
    this.thread = thread;
    this.config = config;
    this.logger = logger;
    this.file = this.file.bind(this);
  }

  /** GET /media/<issue-media>/<file> — a party to the job, or nothing. */
  async file(req, res, next) {
    try {
      const user = req.user;
      if (!user || !user.id) throw HttpError.unauthenticated('Sign in to open this file');

      const found = await this.thread.fileFor(user.id, `${this.config.uploads.issuePrefix}/${req.params.file}`);
      res.set({
        'Content-Type': found.mime,
        'Content-Length': String(found.bytes),
        /*
         * `private` keeps a shared cache from holding a home's photographs; `no-store` because the
         * answer changes the moment somebody stops being a party to the job, and a 7-day copy in a
         * browser on a shared laptop is not how that should be discovered.
         */
        'Cache-Control': 'private, no-store',
        // The stored mime came from a proved header, but a browser should still not guess.
        'X-Content-Type-Options': 'nosniff',
        // Without this, a page that embeds the file names it in a Referrer to whoever is linked next.
        'Referrer-Policy': 'no-referrer',
      });

      const stream = fs.createReadStream(found.path);
      stream.on('error', (err) => {
        if (this.logger) this.logger.warn(`thread file ${req.params.file} could not be read: ${err.code || err.message}`);
        if (!res.headersSent) return res.status(404).json({ error: { code: 'no_such_file', message: 'No such file' } });
        return res.destroy();
      });
      return stream.pipe(res);
    } catch (err) {
      return next(err);
    }
  }
}

module.exports = { MediaController };
