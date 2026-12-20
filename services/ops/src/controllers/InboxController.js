'use strict';

const { Grants } = require('../core/Grants');

/**
 * InboxController — GET /admin/inbox on the Operations desk: the queue of everything AccoFinder owes somebody.
 *
 * HTML: GET  /admin/inbox               the queue (?kind=&page=), oldest owed first
 *       POST /admin/inbox/recount       run one reconcile pass now, then show the queue
 *       POST /admin/inbox/:id/claim     put my name on an item
 *       POST /admin/inbox/:id/release   take my name off it (an administrator can take anybody's off)
 *       POST /admin/inbox/:id/void      an administrator takes it out of the queue, with a reason
 *       POST /admin/inbox/prune         an administrator clears settled rows past the retention cut
 * JSON: GET  /api/admin/inbox           the same payload `feed()` hands the page
 *
 * Six routes, and not one of them decides anything. That is the desk's whole bargain (docs/ops-console-brief.md §4,
 * docs/ops-stage-2-approvals-inbox.md §5.2): the inbox tells a person what is owed and who has taken it up, and the
 * decision still happens on the page that owns the row — `/admin/review/:id`, `/admin/applications/:id`,
 * `/support/:id`. Every write here lands in `ops.pending_item`, which is a cache of other people's to-do lists, and
 * `test/inbox.test.js` asserts the rendered page holds no control whose name is approve, decline, verify, refund or
 * suspend. A queue with a convenient approve button beside each row would be a second authority over the same
 * decision, and two authorities is how a listing ends up live in one desk and rejected in another.
 *
 * The tiers, and where they differ from the plan: reading and recounting are the back-office read tier, because a
 * reviewer who cannot see the queue cannot work it. `claim` and `release` are the same read tier plus the form
 * proof, not the write tier — a claim changes one advisory column on ops' own table and decides nothing, so gating it
 * behind the administrator door would strand the feature for the support and moderation roles the console is built
 * for, and make the service's "a reviewer may release only their own claim" rule unreachable. `void` and `prune` are
 * the write tier, matching what the service itself requires: one removes an item a desk still reports as owed, the
 * other deletes rows. Both re-check inside `InboxService`, so a route registered with the wrong guard still cannot
 * do either.
 */
class InboxController {
  /** @param {object} deps @param {import('../services/InboxService').InboxService} deps.inbox */
  constructor({ inbox, config }) {
    this.inbox = inbox;
    this.config = config || {};
  }

  /** The two tiers the page's buttons depend on, asked once per request. */
  #tiers(req) {
    return {
      mayClaim: Grants.board(req.user, this.config),
      mayAdmin: Grants.administrator(req.user, this.config),
    };
  }

  #notice(req) {
    return typeof req.query.notice === 'string' ? req.query.notice : null;
  }

  #error(req) {
    return typeof req.query.error === 'string' ? req.query.error : null;
  }

  /** Redirect back to the queue, carrying one sentence — a posted action must not re-post on refresh. */
  #done(res, req, params) {
    const kind = String(req.body && req.body.kind ? req.body.kind : req.query.kind || '');
    const query = new URLSearchParams();
    // Nulls are dropped rather than stringified: `error=null` would come back through `#error()` as the word
    // "null" in a red box, which is the sort of thing that makes a reviewer think the desk is broken.
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined && value !== '') query.set(key, String(value));
    }
    if (kind) query.set('kind', kind);
    const tail = query.toString();
    return res.redirect(303, `/admin/inbox${tail ? `?${tail}` : ''}`);
  }

  /** GET /admin/inbox */
  index = async (req, res) => {
    const page = await this.inbox.feed(req.query || {}, req.user || null);
    return res.render('admin-inbox', {
      title: 'Approvals inbox',
      user: req.user,
      ...page,
      ...this.#tiers(req),
      notice: this.#notice(req),
      error: this.#error(req),
      active: 'inbox',
    });
  };

  /** GET /api/admin/inbox — the same rows, for a script that wants to know what is owed tonight. */
  api = async (req, res) => {
    const page = await this.inbox.feed(req.query || {}, req.user || null);
    return res.json({ ok: true, ...page });
  };

  /**
   * POST /admin/inbox/recount — one pass, now.
   *
   * The sentence reports what the pass found rather than "done", because the useful answer to "did I miss
   * something?" is a number: how many items the desks reported, how many left the queue, and whether any desk
   * could not be read at all.
   */
  recount = async (req, res) => {
    const summary = await this.inbox.reconcile({ trigger: 'button' });
    if (summary.skipped) return this.#done(res, req, { notice: 'A pass is already running — try again in a moment.' });
    const bits = [`${summary.read} item(s) reported`, `${summary.settled} settled`];
    if (summary.failed) bits.push(`${summary.failed} desk(s) unread`);
    if (summary.error) bits.push(`the queue itself could not be written: ${summary.error}`);
    return this.#done(res, req, {
      notice: `Recounted — ${bits.join(', ')}.`,
      error: summary.failed ? 'One or more desks could not be read, so their items keep their last state.' : null,
    });
  };

  /** POST /admin/inbox/:id/claim */
  claim = async (req, res) => {
    const out = await this.inbox.claim(req.params.id, req.user || {});
    if (out.ok && out.note) {
      return this.#done(res, req, { notice: `Already yours — item #${req.params.id} still names you.` });
    }
    if (out.ok) {
      return this.#done(res, req, { notice: `Claimed — the queue now says you are on #${req.params.id}.` });
    }
    return this.#done(res, req, { error: out.message });
  };

  /** POST /admin/inbox/:id/release */
  release = async (req, res) => {
    const out = await this.inbox.unclaim(req.params.id, req.user || {});
    if (out.ok && out.note) {
      return this.#done(res, req, { notice: `Nothing to release — item #${req.params.id} was already ${out.note}.` });
    }
    if (out.ok) return this.#done(res, req, { notice: `Released — item #${req.params.id} is open again.` });
    return this.#done(res, req, { error: out.message });
  };

  /** POST /admin/inbox/:id/void — administrator only, and a reason is not optional. */
  void = async (req, res) => {
    const out = await this.inbox.markVoid(req.params.id, (req.body && req.body.reason) || '', req.user || {});
    if (out.ok) return this.#done(res, req, { notice: `Taken out of the queue — item #${req.params.id} is void.` });
    return this.#done(res, req, { error: out.message });
  };

  /** POST /admin/inbox/prune — the retention cut, asked for by a person rather than run by a timer. */
  prune = async (req, res) => {
    const out = await this.inbox.prune(req.user || {});
    if (!out.ok) return this.#done(res, req, { error: out.message });
    return this.#done(res, req, {
      notice: out.removed
        ? `Cleared ${out.removed} settled item(s) older than ${out.older_than_days} days.`
        : `Nothing older than ${out.older_than_days} days to clear (${out.counted} counted).`,
    });
  };
}

module.exports = { InboxController };
