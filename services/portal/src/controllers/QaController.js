'use strict';
const { Controller } = require('./Controller');

/**
 * QaController — the landlord's Questions screen under a listing.
 *
 * The public conversation is written on www; this is where the owner reads the whole thread —
 * including posts they have hidden — answers in place, and pulls or restores a post. Ownership
 * is proved by `listingService.get(me.id, listingId)` before a row is read, and every write in
 * `ListingQaService` re-checks it in SQL, so a guessed id cannot reach another landlord's page.
 */
class QaController extends Controller {
  /** GET /listings/:id/questions */
  async index(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    const board = await this.qa.forListing(me.id, listingId);
    res.render('questions', {
      title: `Questions — ${listing.title}`,
      listing,
      threads: board.threads,
      counts: board.counts,
      active: 'listings',
    });
  }

  /** POST /listings/:id/questions/:postId/reply */
  async reply(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const postId = Controller.requireId(req.params.postId);
    try {
      const post = await this.qa.answer(me.id, listingId, postId, req.body && req.body.body, me);
      return this.done(req, res, {
        json: { post: { id: String(post.id), parent_id: String(post.parent_id) } },
        message: 'Answer posted — it is on the public listing now.',
        redirect: `/listings/${listingId}/questions`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/listings/${listingId}/questions` });
    }
  }

  /** POST /listings/:id/questions/:postId/hide */
  async hide(req, res) {
    return this.setStatus(req, res, true);
  }

  /** POST /listings/:id/questions/:postId/reveal */
  async reveal(req, res) {
    return this.setStatus(req, res, false);
  }

  async setStatus(req, res, hide) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const postId = Controller.requireId(req.params.postId);
    try {
      const post = await this.qa.setStatus(me.id, listingId, postId, hide);
      return this.done(req, res, {
        json: { post },
        message: hide
          ? 'Post hidden. It is off the public listing and can be revealed again.'
          : 'Post revealed — it is back on the public listing.',
        redirect: `/listings/${listingId}/questions`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/listings/${listingId}/questions` });
    }
  }
}

module.exports = { QaController };
