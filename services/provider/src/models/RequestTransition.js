'use strict';
const { Validators } = require('../core/Validators');
const { HttpError } = require('../core/HttpError');

/**
 * RequestTransition — docs/CONTRACTS.md §5 as data, so the maintenance state machine
 * lives in exactly ONE place in this service:
 *
 *   pending ──landlord──▶ approved ──landlord(assign)──▶ assigned
 *     ──provider(accept)──▶ in_progress ──provider(complete)──▶ completed
 *     ──landlord(confirm + rating)──▶ confirmed                              [DONE]
 *   pending|approved ──landlord──▶ declined   (terminal, note required)
 *   pending|approved ──tenant────▶ cancelled  (never once assigned)
 *   assigned ──provider(hand back)▶ approved  (assignment columns cleared)
 *
 * Each edge declares:
 *   actor   who legitimately performs it (label/audit only — no role SQL here),
 *   by      which columns of the row `by_user` must equal. This is the structural
 *           authorisation check: the provider half of the loop is enforced with the
 *           data THIS service owns (`provider_id`), never by reading `account`.
 *   requires which body fields the edge cannot work without,
 *   apply   the columns the guarded UPDATE writes (`NOW` = now(), undefined = leave
 *           the column alone, null = write NULL).
 *
 * Only whitelisted column names are ever emitted, and every value becomes a bound
 * parameter in MaintenanceRepo — no SQL string is built from caller input.
 */
const NOW = 'NOW';

const URGENCIES = ['emergency', 'standard', 'flexible'];
const STATUSES = ['pending', 'approved', 'declined', 'assigned', 'in_progress', 'completed', 'confirmed', 'cancelled'];
const VERIFICATION_STATES = ['unverified', 'pending', 'verified', 'suspended'];

class RequestTransition {
  static get NOW() { return NOW; }

  static get URGENCIES() { return URGENCIES.slice(); }

  static get STATUSES() { return STATUSES.slice(); }

  static get VERIFICATION_STATES() { return VERIFICATION_STATES.slice(); }

  /** @returns {Object<string, object>} "<from>:<to>" → edge spec */
  static edges() {
    return {
      'pending:approved': {
        actor: 'landlord', by: ['landlord'],
        apply: (v) => ({ decided_at: NOW, landlord_note: v.note }),
      },
      'pending:declined': {
        actor: 'landlord', by: ['landlord'], requires: ['note'],
        apply: (v) => ({ decided_at: NOW, landlord_note: v.note }),
      },
      'pending:cancelled': {
        actor: 'tenant', by: ['tenant', 'landlord'],
        apply: () => ({}),
      },
      'approved:assigned': {
        actor: 'landlord', by: ['landlord'], requires: ['provider_id'],
        apply: (v) => ({
          provider_id: v.provider_id,
          assigned_at: NOW,
          quote_zar: v.quote_zar,
          scheduled_for: v.scheduled_for,
          landlord_note: v.note,
        }),
      },
      'approved:declined': {
        actor: 'landlord', by: ['landlord'], requires: ['note'],
        apply: (v) => ({ decided_at: NOW, landlord_note: v.note }),
      },
      'approved:cancelled': {
        actor: 'tenant', by: ['tenant', 'landlord'],
        apply: () => ({}),
      },
      'assigned:in_progress': {
        actor: 'provider', by: ['provider'],
        apply: (v) => ({ started_at: NOW, quote_zar: v.quote_zar, scheduled_for: v.scheduled_for }),
      },
      'assigned:approved': {
        actor: 'provider', by: ['provider'], requires: ['note'],
        apply: () => ({
          provider_id: null, assigned_at: null, quote_zar: null, scheduled_for: null,
        }),
      },
      'in_progress:completed': {
        actor: 'provider', by: ['provider'], requires: ['completion_notes'],
        apply: (v) => ({ completed_at: NOW, completion_notes: v.completion_notes }),
      },
      'completed:confirmed': {
        actor: 'landlord', by: ['landlord'],
        apply: (v) => ({ confirmed_at: NOW, rating: v.rating }),
      },
    };
  }

  /** Edge spec for a move, or null when the pair is not in the machine. */
  static edge(from, to) {
    return this.edges()[`${from}:${to}`] || null;
  }

  static nextStates(from) {
    const prefix = `${from}:`;
    return Object.keys(this.edges())
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  /**
   * Validates a POST /internal/requests/:id/transition body
   * `{to, by_user, note?, quote_zar?, scheduled_for?, provider_id?, rating?, completion_notes?}`.
   * @returns {{values: object, errors: object}}
   */
  static validate(input = {}) {
    const errors = {};
    const source = input || {};

    const to = Validators.oneOf(source.to, STATUSES, { name: 'to' });
    if (to.error) errors.to = to.error;

    const byUser = Validators.positiveId(
      source.by_user !== undefined && source.by_user !== null ? source.by_user : source.actor
    );
    if (!byUser) errors.by_user = 'by_user must be the positive id of the user making the change.';

    const note = Validators.text(source.note, { max: 1000, name: 'note' });
    if (note.error) errors.note = note.error;

    const quote = Validators.money(source.quote_zar, { name: 'quote_zar' });
    if (quote.error) errors.quote_zar = quote.error;

    const when = Validators.isoDate(source.scheduled_for, { name: 'scheduled_for' });
    if (when.error) errors.scheduled_for = when.error;

    let providerId;
    if (source.provider_id === undefined || source.provider_id === null || source.provider_id === '') {
      providerId = undefined;
    } else {
      providerId = Validators.positiveId(source.provider_id);
      if (!providerId) errors.provider_id = 'provider_id must be a positive user id.';
    }

    const rating = Validators.rating(source.rating, { name: 'rating' });
    if (rating.error) errors.rating = rating.error;

    const completionNotes = Validators.text(source.completion_notes, { max: 2000, name: 'completion_notes' });
    if (completionNotes.error) errors.completion_notes = completionNotes.error;

    // `undefined` = "the caller did not give this" → the column is left alone.
    // A literal `null` (only from an edge table) = "write NULL".
    const given = (v) => (v === '' ? undefined : v);

    return {
      values: {
        to: to.value,
        by_user: byUser,
        note: given(note.value),
        quote_zar: given(quote.value),
        scheduled_for: given(when.value),
        provider_id: providerId,
        rating: given(rating.value),
        completion_notes: given(completionNotes.value),
      },
      errors,
    };
  }

  /**
   * The §5 legality + authorisation check for one move.
   * @param {object} request the current service_request row
   * @param {object} values  validate().values
   * @param {object} errors  validate().errors
   * @throws {HttpError} 400 bad shape, 403 wrong actor, 409 illegal edge,
   *                     422 required field missing
   */
  static resolve(request, values, errors = {}) {
    if (Object.keys(errors || {}).length > 0) {
      throw HttpError.validation('Check the highlighted fields', errors);
    }
    if (!values.to) throw HttpError.badRequest('bad_transition', 'to is required');
    if (!values.by_user) throw HttpError.badRequest('bad_actor', 'by_user is required');

    const edge = this.edge(request.status, values.to);
    if (!edge) {
      const next = this.nextStates(request.status);
      throw HttpError.conflict(
        `service_request ${request.id} cannot go ${request.status} → ${values.to}`
        + ` (allowed next: ${next.join(', ') || 'none — terminal state'})`
      );
    }

    // §5 writers: a landlord move must come from the row's landlord, a provider move
    // from the assigned provider, a cancellation from the tenant (or the landlord).
    const owners = new Map([
      ['landlord', request.landlord_id],
      ['provider', request.provider_id],
      ['tenant', request.tenant_id],
    ]);
    const allowed = edge.by.map((who) => owners.get(who)).filter((id) => id !== null && id !== undefined);
    if (allowed.length && !allowed.map(Number).includes(Number(values.by_user))) {
      throw HttpError.forbidden(
        `a ${request.status} → ${values.to} move must be performed by the ${edge.by.join(' or ')}`
        + (edge.by.includes('provider') && !request.provider_id ? ' — this request is not assigned to anyone yet' : '')
      );
    }

    const missing = (edge.requires || []).filter((field) => {
      const v = values[field];
      return v === null || v === undefined || v === '';
    });
    if (missing.length) {
      throw new HttpError(422, 'transition_field_required',
        `Moving to "${values.to}" requires: ${missing.join(', ')}`, { fields: missing });
    }
    return edge;
  }

  /** The columns this edge writes, with the caller's values substituted. */
  static columnsFor(edge, values) {
    const set = edge.apply(values) || {};
    const out = {};
    for (const [column, value] of Object.entries(set)) {
      if (value === undefined) continue; // caller gave nothing → column untouched
      out[column] = value;
    }
    return out;
  }
}

module.exports = { RequestTransition };
