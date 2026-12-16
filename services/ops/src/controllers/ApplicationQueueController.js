'use strict';
const { HttpError } = require('../core/HttpError');
const { ApplicationQueueService } = require('../services/ApplicationQueueService');

/**
 * ApplicationQueueController — /admin/applications on the ops site: the desk-approval queue (brief §8).
 *
 * Admin-only, and the rule lives in the service (`assertAdmin`) rather than in a route middleware, because
 * `pageGuard()` lets landlord, manager, housekeeper and agency sessions onto this site at all
 * (`core/Config.js:80`) and the support desk set the precedent for a second check
 * (`controllers/SupportController.js:17-19`). A staff member who guesses the URL gets the 403 page.
 *
 * Every failure below 500 re-renders the page it came from with the sentence the identity service used. A
 * reviewer whose decline was refused for want of a reason must not lose the paragraph they typed, and a decision
 * is the one thing on this site that must never be re-typed from memory.
 */
class ApplicationQueueController {
  constructor({ applications }) {
    this.applications = applications;
  }

  /** @param {Error} err */
  #denied(err) {
    return err instanceof HttpError && err.status === 403;
  }

  #forbidden(res, user) {
    return res.status(403).render('forbidden', {
      title: 'Desk applications', reason: 'admin', user,
    });
  }

  // ------------------------------------------------------------------ the queue

  renderList = async (req, res, { status = 200, error = null } = {}) => {
    try {
      const data = await this.applications.queue(req.user, req.query || {});
      return res.status(status).render('admin-applications', {
        title: 'Desk applications',
        user: req.user,
        ...data,
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
        error,
        kinds: ApplicationQueueService.KINDS,
        kindWords: ApplicationQueueService.KIND_WORDS,
        statuses: ApplicationQueueService.STATUSES,
        statusWords: ApplicationQueueService.STATUS_WORDS,
        pills: ApplicationQueueService.STATUS_PILL,
        active: 'applications',
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      throw err;
    }
  };

  index = (req, res) => this.renderList(req, res);

  // ---------------------------------------------------------------- one application

  renderOne = async (req, res, { status = 200, error = null, notice = null } = {}) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      const data = await this.applications.detail(req.user, id);
      return res.status(status).render('admin-application', {
        title: `Application ${data.application.kindWord} #${id}`,
        user: req.user,
        ...data,
        notice: notice || (typeof req.query.notice === 'string' ? req.query.notice : null),
        error,
        actions: ApplicationQueueService.ACTION_WORDS,
        statusWords: ApplicationQueueService.STATUS_WORDS,
        pills: ApplicationQueueService.STATUS_PILL,
        active: 'applications',
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      if (err instanceof HttpError && err.status === 404) {
        return this.renderList(req, res, { status: 404, error: 'That application does not exist' });
      }
      throw err;
    }
  };

  show = (req, res) => this.renderOne(req, res);

  // --------------------------------------------------------------------- decision

  /**
   * One form posts here with `action` naming the decision, so approve, ask, decline and suspend share the
   * redirect-and-sentence shape the support desk uses: a refresh of a posted decision must not post it twice.
   *
   * The sentence carries the peer sync's outcome because the two facts are not the same fact: "approved" is a
   * decision account committed, "published" is the provider desk having taken the profile. A reviewer who is told
   * only the first will assume the second happened and spend an afternoon wondering why hosts cannot find the
   * plumber they approved (brief §6).
   */
  decide = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      const data = await this.applications.decide(req.user, id, req.body || {});
      const action = String((req.body || {}).action || '').trim().toLowerCase();
      let notice = {
        approve: 'Approved — the desk is open and the member has been told.',
        request: 'Asked for the missing item. The member sees what to send.',
        decline: 'Declined, with the reason sent to the member.',
        suspend: 'Suspended — the desk is closed and the member has been told.',
      }[action] || 'Decision recorded.';
      const attempt = data && data.syncAttempt;
      if (attempt) {
        // `synced` says the peer accepted the write; whether that means "findable" or "hidden" is the target, so
        // the sentence reads both. A reviewer who suspends someone must not be told hosts can now find them.
        const hidden = attempt.target === 'suspended';
        notice += {
          synced: hidden
            ? ' The provider desk has hidden their profile: hosts can no longer find them.'
            : ' The provider desk has the profile: hosts can find them now.',
          void: ' Nothing needed publishing for this decision.',
          owed: ` The directory push is queued and will be retried (${attempt.problem || 'provider desk busy'}).`,
          failed: ` The provider desk refused the directory push (${attempt.problem || 'see the sync card'}). `
            + 'The decision itself stands.',
        }[attempt.status] || '';
      }
      return res.redirect(303, `/admin/applications/${id}?${new URLSearchParams({ notice })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderOne(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  /**
   * POST /admin/applications/:id/sync — ask the provider desk for the last time, now.
   *
   * Only the outbox is touched: no second decision is sent to account, because a row that has been approved cannot
   * be approved again (`RoleApplicationService.php:359`) and pretending otherwise would turn a retry into an error
   * page about something the reviewer already did correctly.
   */
  sync = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      const out = await this.applications.retrySync(req.user, id);
      const hidden = out.target === 'suspended';
      const notice = {
        synced: hidden
          ? 'Hidden — the provider desk closed the profile and hosts can no longer find this provider.'
          : 'Published — the provider desk has the profile and hosts can find this provider.',
        void: 'Nothing is owed for this application: the account holds no provider profile to publish or hide.',
        owed: `Still waiting on the provider desk (${out.problem || 'not answering'}). It will be tried again.`,
        failed: `The provider desk refused it (${out.problem || 'see the reason below'}). Nothing was decided again.`,
      }[out.status] || `Sync attempt finished: ${out.status}.`;
      return res.redirect(303, `/admin/applications/${id}?${new URLSearchParams({ notice })}`);
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      if (err instanceof HttpError && err.status < 500) {
        return this.renderOne(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  // -------------------------------------------------------------------- the proof

  /**
   * The attached document, proxied. The browser cannot fetch it from the account service itself (that route
   * speaks only to `X-Internal-Token`), so ops reads the bytes and writes them back with the peer's own
   * no-store/nosniff headers rather than dropping them: a title deed has no business sitting in a shared
   * browser's cache, and it must not be reinterpreted as anything other than what it is.
   */
  document = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      const file = await this.applications.document(req.user, id);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', file.mime || 'application/octet-stream');
      res.setHeader('Content-Length', String(file.bytes));
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name || `application-${id}`)}`);
      return res.status(200).end(file.buffer);
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      if (err instanceof HttpError && err.status < 500) {
        return this.renderOne(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };
}

module.exports = { ApplicationQueueController };
