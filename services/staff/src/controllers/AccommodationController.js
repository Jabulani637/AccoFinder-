'use strict';

const { HttpError } = require('../core/HttpError');

/**
 * AccommodationController — the staff-side screens behind "admin adds accommodations".
 *
 *   GET  /accommodations/new              the form (taxonomy + member picker)
 *   POST /accommodations                  creates a draft THROUGH portal (§8.3)
 *   GET  /accommodations/:id/photos       what the draft holds so far
 *   POST /accommodations/:id/photos       multipart forwarded to portal's photo store (§7)
 *   POST /accommodations/:id/submit       draft → submitted, into the normal review queue
 *
 * Nothing here writes a listing. Portal answers 422 with per-field messages when an entry
 * is incomplete and those are re-rendered on the form, so staff are held to exactly the
 * rules a landlord is rather than a looser staff-only version.
 */
class AccommodationController {
  constructor({ accommodation }) {
    this.accommodation = accommodation;
  }

  async #form(res, values = {}, errors = {}, status = 200) {
    const opts = await this.accommodation.formOptions();
    res.status(status).render('accommodation_new', { title: 'Add an accommodation', opts, values, errors });
  }

  page = async (req, res) => this.#form(res);

  create = async (req, res) => {
    try {
      const { listing } = await this.accommodation.create(req.body || {}, req.user.id);
      return res.redirect(303, `/accommodations/${listing.id}/photos`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 422 && err.details && typeof err.details === 'object') {
        return this.#form(res, req.body, err.details, 422);
      }
      throw err;
    }
  };

  photos = async (req, res) => {
    const listing = await this.accommodation.show(req.params.id);
    if (!listing) throw HttpError.notFound('No listing with that id');
    res.render('accommodation_photos', {
      title: `Photos · ${listing.title}`, listing, notice: String(req.query.notice || ''),
    });
  };

  upload = async (req, res) => {
    const back = `/accommodations/${req.params.id}/photos`;
    try {
      const out = await this.accommodation.addPhotos(req.params.id, req, req.user.id);
      const n = (out && out.photos && out.photos.length) || 0;
      return res.redirect(303, `${back}?notice=${encodeURIComponent(`${n} photo(s) added`)}`);
    } catch (err) {
      return res.redirect(303, `${back}?notice=${encodeURIComponent(err.message)}`);
    }
  };

  submit = async (req, res) => {
    const back = `/accommodations/${req.params.id}/photos`;
    try {
      const moved = await this.accommodation.submit(req.params.id, req.user.id);
      return res.redirect(303, `${back}?notice=${encodeURIComponent(`Sent for review (${moved.from} → ${moved.status})`)}`);
    } catch (err) {
      const missing = err.details && err.details.missing;
      const notice = missing ? `Cannot submit yet — missing ${missing.join(', ')}` : err.message;
      return res.redirect(303, `${back}?notice=${encodeURIComponent(notice)}`);
    }
  };
}

module.exports = { AccommodationController };
