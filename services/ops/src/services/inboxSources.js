'use strict';

/**
 * inboxSources — the one spelling of "what is this desk waiting on", for the approvals inbox
 * (docs/ops-console-brief.md §4, docs/ops-stage-2-approvals-inbox.md §2.4).
 *
 * Why this file exists rather than five queries inside InboxService: the brief's proof line is
 * "the inbox count equals the sum of the per-desk pending counts read independently from each desk". That is only
 * a proof if the queue's predicate is the desk's predicate. Two copies of `status = 'submitted'` — one on the
 * moderation page, one in a reconciler — drift the first time somebody adds a state, and the drift is invisible
 * until a reviewer cannot find the item the page says is queued. So every source here is the read its owning desk
 * already makes, cited to the line that makes it:
 *
 *   listing_review      `ListingReviewService.js:227` — `is_reviewable: listing.status === 'submitted'`
 *   provider_verify     `maintenance.provider_profile.verification` = 'pending' (schema.sql:1561)
 *   mandate_signature   `AgencyRepo.js:264` reads `('proposed','active')`; 'proposed' is the unsigned half
 *   support_ticket      `SupportRepo.js:29` — `OPEN_STATUSES`, three states, not the two an earlier draft said
 *   desk_sync_stuck     `DeskSyncRepo.js:20` — `OPEN_STATUSES`, plus `failed`, which is the give-up state a
 *                       human has to read
 *   role_application    `RoleApplicationRepository.php:184` — the queue's own `status IN
 *                       ('pending','action_required')`, reached over HTTP rather than by SQL, because
 *                       `server.js` states this host's layering as "Identity is HTTP only … no query against the
 *                       account schema". The applicant's name and ID live on that side and stay there.
 *
 * Each source returns the same seven columns, so `InboxService` never learns what a listing or a ticket is:
 * `subject_id, subject_label, actor_user_id, age_anchor, own_priority, attempts, desk_path`.
 *
 * Two things are deliberately NOT done in SQL. Priority is derived in one JavaScript function
 * (`derivePriority`) rather than as a CASE repeated in five statements, because the rule is the same rule five
 * times over and a queue that promotes two of its sources differently is a queue whose ordering means nothing.
 * And age is never derived from the moment a pass ran — `age_anchor` is the source's own timestamp, which is what
 * lets an item's age survive a rebuild of the table.
 */

/** Low → urgent. The words are `support.ticket`'s, so one pill vocabulary serves both desks. */
const RANK = ['low', 'normal', 'high', 'urgent'];

/** The reconciler's own ceiling for a label: the column is TEXT, and a source's title is not a promise. */
const LABEL_LIMIT = 120;

/**
 * The rule, in one place: a source's own urgency is a floor, never a ceiling.
 *
 * An item is promoted by age because an unnoticed week is the failure this desk exists to prevent, and by
 * `attempts` because a row that has hit the retry ceiling will never resolve itself — the drain has stopped
 * asking, and only a person can. Nothing here demotes: a ticket a customer marked `urgent` stays urgent whether
 * or not it is young.
 *
 * @param {{own?:string, ageHours?:number, attempts?:number|null}} row
 * @param {{staleHours?:number, giveUpAttempts?:number}} cfg
 * @returns {string} one of RANK
 */
function derivePriority(row = {}, cfg = {}) {
  const staleHours = Number(cfg.staleHours) > 0 ? Number(cfg.staleHours) : 48;
  const giveUp = Number(cfg.giveUpAttempts) > 0 ? Number(cfg.giveUpAttempts) : 12;
  let rank = RANK.includes(row.own) ? RANK.indexOf(row.own) : RANK.indexOf('normal');
  const attempts = Number(row.attempts);
  if (Number.isFinite(attempts) && attempts >= giveUp) rank = Math.max(rank, RANK.indexOf('urgent'));
  const age = Number(row.ageHours) || 0;
  if (age >= staleHours * 2) rank = Math.max(rank, RANK.indexOf('urgent'));
  else if (age >= staleHours) rank = Math.max(rank, RANK.indexOf('high'));
  return RANK[rank];
}

/** Labels are copied from another service's row: trimmed, single-spaced, never empty on the page. */
function label(value, fallback) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return (text || fallback || '').slice(0, LABEL_LIMIT);
}

const SOURCES = [
  {
    kind: 'role_application',
    words: 'Desk applications',
    /** The applications queue re-checks the administrator tier in the service (ApplicationQueueService.js:29). */
    requires: 'admin',
    http: true,
    note: 'account.role_application, over HTTP',
  },
  {
    kind: 'listing_review',
    words: 'Listing reviews',
    requires: 'board',
    note: 'listings.listing · status = submitted',
    sql: `
      SELECT l.id                        AS subject_id,
             l.title                     AS subject_label,
             l.landlord_id               AS actor_user_id,
             l.created_at                AS age_anchor,
             'normal'                    AS own_priority,
             NULL::int                   AS attempts,
             '/admin/review/' || l.id    AS desk_path
        FROM listings.listing l
       WHERE l.status = 'submitted'`,
  },
  {
    kind: 'provider_verify',
    words: 'Provider verifications',
    requires: 'admin',
    // The profile's own creation time is the only age this source has: `verification` is a column that moves
    // without recording when it moved, so an item's age here is "how long this provider has existed while
    // unverified", which is what a reviewer needs, and not "when the paperwork was filed".
    note: 'maintenance.provider_profile · verification = pending',
    sql: `
      SELECT p.user_id                            AS subject_id,
             coalesce(nullif(p.business_name, ''), 'Provider #' || p.user_id) AS subject_label,
             p.user_id                            AS actor_user_id,
             p.created_at                         AS age_anchor,
             'normal'                             AS own_priority,
             NULL::int                            AS attempts,
             '/admin/providers/' || p.user_id     AS desk_path
        FROM maintenance.provider_profile p
       WHERE p.verification = 'pending'`,
  },
  {
    kind: 'mandate_signature',
    words: 'Mandates to sign',
    requires: 'page',
    // The agency's name is in the same schema, so this join costs nothing the console does not already spend
    // (AgencyRepo.js reads the same pair). `proposed_by` is who asked; the signature is owed by the agency.
    note: 'ops.mandate · status = proposed',
    sql: `
      SELECT m.id                    AS subject_id,
             coalesce(nullif(a.name, ''), 'Agency #' || m.agency_id)
               || ' · property #' || m.property_id AS subject_label,
             m.proposed_by           AS actor_user_id,
             m.created_at            AS age_anchor,
             'normal'                AS own_priority,
             NULL::int               AS attempts,
             '/admin/agencies'       AS desk_path
        FROM ops.mandate m
        LEFT JOIN ops.agency a ON a.id = m.agency_id
       WHERE m.status = 'proposed'`,
  },
  {
    kind: 'support_ticket',
    words: 'Support tickets',
    requires: 'admin',
    // `due_at` first: a ticket with a promise on it is aged against the promise, which is the number the
    // customer was given. `SupportRepo.js:106` counts overdue the same way.
    note: 'support.ticket · open, in progress or waiting',
    sql: `
      SELECT t.id                AS subject_id,
             t.ref || ' · ' || t.subject AS subject_label,
             t.created_by        AS actor_user_id,
             coalesce(t.due_at, t.created_at) AS age_anchor,
             t.priority          AS own_priority,
             NULL::int           AS attempts,
             '/support/' || t.id AS desk_path
        FROM support.ticket t
       WHERE t.status IN ('open','in_progress','waiting')`,
  },
  {
    kind: 'desk_sync_stuck',
    words: 'Decisions not delivered',
    requires: 'admin',
    // The one kind the brief's proof line names. `failed` means the drain spent its budget and stopped asking,
    // so it is queued at `high` before any age promotion: a decision that never reached the peer desk is exactly
    // the "approved three days ago and hosts still cannot find them" failure roles brief §6 was written against.
    note: 'ops.desk_sync · owed or failed',
    sql: `
      SELECT d.application_id                          AS subject_id,
             d.kind || ' desk for ' || d.desk          AS subject_label,
             d.requested_by                            AS actor_user_id,
             d.created_at                              AS age_anchor,
             'high'                                    AS own_priority,
             d.attempts                                AS attempts,
             '/admin/applications/' || d.application_id AS desk_path
        FROM ops.desk_sync d
       WHERE d.status IN ('owed','failed')`,
  },
];

const BY_KIND = new Map(SOURCES.map((source) => [source.kind, source]));

module.exports = { SOURCES, BY_KIND, derivePriority, label, RANK, LABEL_LIMIT };
