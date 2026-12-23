'use strict';

const crypto = require('crypto');

const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');
const { StaffDesks } = require('../core/staffDesks');

/**
 * StaffRegisterService — the platform's own employee register, and the desk that answers the per-desk question
 * `Grants.js` never answered (docs/ops-stage-3-staff-register.md §6, §7; brief §3).
 *
 * Three jobs, and one of them is not a page:
 *
 *   1. **Invite, attach, permission, pause, end.** `ops.staff_invite` holds what waits for an account;
 *      `ops.staff_account` holds what one produced. The register **attaches** accounts and never mints them:
 *      identity will not create a `staff` or `admin` role (`User::INVITED_ROLES` is manager|housekeeper|agency,
 *      plan §2.3), and widening that list would mean any service holding the single shared `CF_INTERNAL_SECRET`
 *      could create back-office staff. Shape 3 costs a new-hire-without-an-account two steps and the page says so
 *      on the invite row, rather than silently minting a seat nobody asked for.
 *   2. **The gate** — `gate()` answers "does this seat open this route" for the six door bodies in
 *      `core/SessionAuth.js`, in three modes so landing the code cannot change a single answer (`CF_STAFF_GATE`).
 *   3. **Refusing to promote anybody**, including themselves. That is a rule about absences: no `role_bundle`
 *      value is `owner` (`schema.sql:2770`), no token buys an owner-only verb, an administrator's own mailbox
 *      cannot be invited by their own hand, and the permanent account is refused a seat — so the base account
 *      bypasses this register rather than being governed by it, which is the only spelling of "no employee can
 *      promote themselves" that survives a door payload with no `is_system` field (plan §2.4).
 *
 * Nothing here sends mail. `controllers/StaffController.js:8-11` states the estate's reason — the mail engine is
 * a shared service, so the link shown in the page *is* the source of truth — and a platform seat is the worst
 * place to invent a departure from it. `core/NotifyClient.js` exists and swallows its own failure by design, and
 * the register does not use it: an operator who was told "we mailed it" and cannot prove it has less than an
 * operator who can copy a link.
 */
class StaffRegisterService {
  /** §3.1's three named principals, in the order the page lists them. */
  static BUNDLES = ['moderator', 'support', 'accounts'];

  /** The verbs the register's own writes are audited under, so `AuditFeedService` can filter on them. */
  static ACTIONS = ['staff_invite', 'staff_invite_cancel', 'staff_accept', 'set_permissions',
    'staff_pause', 'staff_resume', 'staff_end'];

  constructor({ invites, seats, adminLog, identity, config, logger, pendingItems = null }) {
    this.invites = invites;
    this.seats = seats;
    this.adminLog = adminLog;
    this.identity = identity;
    this.config = config;
    this.logger = logger;
    /** Only for §3.2's offboarding promise: ending a seat must not strand the queue it was holding. */
    this.pendingItems = pendingItems;
    /** The seat cache, and by default it holds nothing (config §6: `CF_STAFF_SEAT_TTL_MS=0`). */
    this.seatCache = new Map();
  }

  /* ------------------------------------------------------------------ the gate

  /**
   * May this account reach this route, given the seat it holds?
   *
   * The order is the design (plan §6) and every step is a property rather than a preference:
   *
   *   * `off` returns before any read, so the shipped default costs a query on zero requests.
   *   * Owner-tier answers first and **never consults the register**. `Grants.administrator` is the same test the
   *     door already passed, so this cannot widen anything; it is what keeps "revoke another staff account" an
   *     owner act, and it is why the permanent account cannot be locked out by a table it is not in.
   *   * No seat row means no opinion: the standing tier answer stands. That is a landlord, an agency manager, or
   *     an account that predates the register — three of the four populations on this host. **A former seat is not
   *     in that set**: `#seat` reads `byUserId`, which returns an `ended` row, because the exemption is written for
   *     an account the register has never heard of and must not quietly cover the one it closed.
   *   * A seat row decides its own desks, and `paused`/`ended` decide none (`StaffDesks.seatAllows`) — except its
   *     own card, which a seat can always read (`ownSeatPathId`, below).
   *
   * @param {object} user the door's identity payload
   * @param {string} path @param {string} method
   * @returns {{allow: boolean, mode: string, reason: string, desk: object|null, token: string, want: string,
   *            verb: string, seatId: number|null, selfSeen?: boolean}}
   */
  async gate({ user, path, method = 'GET' }) {
    const mode = this.config.staffGate || 'off';
    const pass = (extra = {}) => ({ allow: true, mode, reason: '', desk: null, token: '', want: '', verb: '',
      seatId: null, ...extra });
    if (mode === 'off') return pass();
    const desk = StaffDesks.deskForRequest(path, method);
    if (!desk) return pass();
    if (Grants.administrator(user, this.config)) return pass({ desk: desk.desk, token: desk.token,
      want: desk.want, verb: desk.verb });

    const userId = Number(user && user.id);
    if (!Number.isInteger(userId) || userId <= 0) return pass({ desk: desk.desk, token: desk.token, want: desk.want });

    let seat = null;
    try {
      seat = await this.#seat(userId, mode);
    } catch (err) {
      // Fail closed, and say which. The alternative — the gate opens when the register cannot be read — is a
      // door that unlocks itself under load, and every page behind it needs the same connection anyway.
      this.logger.error(`staff_gate seat read failed user=${userId} desk=${desk.token}.${desk.want}: ${err.message}`);
      return { allow: false, mode, reason: 'the register could not be read, so the desk is closed',
        desk: desk.desk, token: desk.token, want: desk.want, verb: desk.verb, seatId: null, unreadable: true };
    }
    if (!seat) return pass({ desk: desk.desk, token: desk.token, want: desk.want, verb: desk.verb });

    // An owner-only verb, reached by somebody who is not owner-tier: no token buys it, so this refusal is the
    // §3.1 table speaking, and the message says which of the four verbs it is.
    if (desk.ownerOnly) {
      return { allow: false, mode, reason: `${desk.verb} is an owner action`, desk: desk.desk, token: desk.token,
        want: desk.want, verb: desk.verb, seatId: seat.id };
    }
    if (StaffDesks.seatAllows(seat, desk.token, desk.want)) {
      return pass({ desk: desk.desk, token: desk.token, want: desk.want, seatId: seat.id });
    }
    /**
     * A seat may read its own card, and nothing else in the `people` desk.
     *
     * `/admin/staff/<their seat id>` is governed by `people.read` because that is the desk the *owner* works in, but
     * the same prefix is also the only page that tells a person what they were granted. Refusing it leaves a support
     * hire staring at a tab they can see and cannot open, with no way to learn that their seat is paused rather
     * than missing — and the register's own promise ("withdrawing a tab takes effect on the next click") is only
     * verifiable by the person it happens to. So the exception is narrower than the desk: this path, this method,
     * this row. The list of *everyone*, the JSON of everyone, and every write stay behind their words, because the
     * write on this path is either `people.act` or an owner-only verb, and neither is touched here. Status is not
     * tested on purpose: a paused or ended seat reading the card that says so is the honest answer to the question
     * they are about to ask.
     */
    if (desk.want === 'read' && StaffDesks.ownSeatPathId(path) === Number(seat.id)) {
      return pass({ desk: desk.desk, token: desk.token, want: desk.want, seatId: seat.id, selfSeen: true });
    }
    const word = `${desk.token}.${desk.want}`;
    return {
      allow: false, mode,
      reason: seat.status === 'active'
        ? `this seat does not hold ${word}`
        : `this seat is ${seat.status}, which reaches no desk`,
      desk: desk.desk, token: desk.token, want: desk.want, verb: '', seatId: seat.id,
      // Carried for the refusal page: "your seat does not hold money.act" is the wrong sentence about a paused
      // person, and the verdict is the only place the two are still distinguishable.
      seatStatus: seat.status, missing: word,
    };
  }

  /**
   * The seat, held for `CF_STAFF_SEAT_TTL_MS` (0 by default, which is a pass-through read).
   *
   * **`byUserId`, not `seatFor`.** `seatFor` is the register's *live seat* read and filters `status <> 'ended'`,
   * which is exactly right for a caller that wants the seat a person currently holds (`#inviterSeatId` asks that).
   * The gate asks a different question — "has this account ever been given a desk, and what does its row say now" —
   * because its fallback for a null row is §6's exemption: an account the register has never heard of is left to the
   * standing doors. Feed that fallback `seatFor` and an ended seat arrives as null, so ending a person's desk would
   * hand them back everything `Grants.board` opens — `pause` closes the desk and `end` opens it. Reading the row
   * whatever its status is what makes the two agree: `seatAllows()` already refuses anything not `active`, and the
   * refusal below can then name the ended row, which is the case `views/forbidden.ejs` already has a sentence for.
   */
  async #seat(userId, mode) {
    const ttl = Number(this.config.staffSeatTtlMs) || 0;
    if (!ttl) return this.seats.byUserId(userId);
    const hit = this.seatCache.get(userId);
    if (hit && hit.until > Date.now()) return hit.seat;
    const seat = await this.seats.byUserId(userId);
    // `shadow` is the mode that produces the list the owner reads, so a stale seat there would misreport the
    // future it exists to preview; nothing in `enforce` may be stale either, for the brief's own reason.
    if (mode !== 'shadow') this.seatCache.set(userId, { seat, until: Date.now() + ttl });
    return seat;
  }

  /**
   * Drop the cached seat for an account after a write that changes what the gate would answer for it.
   *
   * `CF_STAFF_SEAT_TTL_MS` is 0 by default, which is what lets the register page state "withdrawing a token takes
   * effect on the next click" as a fact. The moment an operator raises it on a busy host the sentence becomes a
   * lie, and the stale entries are the widening kind as often as the narrowing kind: an owner pauses a seat, the
   * page says the seat reaches no desk, and their own next click still walks in. Clearing on write makes the
   * register's promise unconditional and costs one `Map.delete`. A *null* read is cached too, so this also runs on
   * the write that creates the first seat — otherwise an account refused for the TTL before the invite would keep
   * being refused by the cache after it.
   */
  #forgetSeat(seatOrUserId) {
    const raw = seatOrUserId && typeof seatOrUserId === 'object' ? seatOrUserId.user_id : seatOrUserId;
    const userId = Number(raw);
    if (Number.isInteger(userId) && userId > 0) this.seatCache.delete(userId);
  }

  /* ------------------------------------------------------------------ the desk

  /** The register page's payload: seats, invites, and the numbers above both. */
  async overview({ state = 'pending', seatStatus = 'all', limit = 50 } = {}) {
    const [seats, invites, seatCounts, inviteCounts] = await Promise.all([
      this.seats.list({ status: seatStatus, limit }),
      this.invites.list({ state, limit }),
      this.seats.counts(),
      this.invites.counts(),
    ]);
    // A seat can hold words the vocabulary no longer knows — Stage 1's own harness stores `users:read`, and a
    // token renamed in a later stage leaves the same residue. Surfaced per row so the page can print the word
    // instead of an empty chip list, which is the difference between "this seat is odd" and "this seat is empty".
    for (const seat of seats) seat.unknown = StaffDesks.descope(seat.permissions).unknown;
    return {
      seats, invites, seatCounts, inviteCounts,
      bundles: StaffDesks.bundleRows(),
      // The legend: which word opens which routes, and what state that desk is in. Plan §4's reason for printing it
      // is that a seat's token chips alone cannot answer "did nobody tick anything, or does this word open no
      // route?" — only the table can, and the table has to come from the same file the gate reads.
      desks: StaffDesks.TOKENS.map((token) => ({ token, ...StaffDesks.DESKS[token] })),
      dormant: StaffDesks.dormantTokens(),
      ownerOnly: StaffDesks.OWNER_ONLY,
      mode: this.config.staffGate || 'off',
    };
  }

  /** One seat, with the tokens the page renders and the desks those words open. */
  async detail(id) {
    const seat = await this.seats.get(id);
    if (!seat) throw HttpError.notFound('seat');
    const tokens = StaffDesks.tokensFor(seat);
    return {
      seat,
      tokens,
      unknown: StaffDesks.descope(seat.permissions).unknown,
      wouldHave: StaffDesks.tokensFor(seat, { withBundle: true }),
      history: await this.#history(seat.user_id),
    };
  }

  /* ------------------------------------------------------------------- invites

  /**
   * Invite a person into the register. Owner-tier only, and the tier is the door's business as much as this
   * method's: `assertOwner` re-runs it because a route line is one forgettable edit away.
   *
   * Two refusals are worth their weight in the rest of this file combined:
   *
   *   * **An unknown token is refused by name.** `permissions` has no CHECK (migration §4's last bullet, so the
   *     vocabulary can change without a migration), which means a typo is otherwise a silent empty desk — a seat
   *     that looks permissioned and reaches nothing. `HttpError.badRequest('unknown_token', …)` turns it into a
   *     red line on the page instead.
   *   * **An administrator may not invite their own mailbox.** §3 of the approval asks that no employee promote
   *     themselves; the cheapest way to break that is a register that lets a person hire themselves, so the guard
   *     compares the invited address to the inviter's own before anything is written, and the refusal is audited
   *     with `ok = false` so the attempt is visible to whoever reads the log later.
   */
  async invite({ actor, email = '', fullName = '', title = '', department = '', roleBundle = 'support',
    tokens = [], reason = '' }) {
    this.assertOwner(actor);
    const workEmail = String(email || '').trim();
    const cleanName = String(fullName || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(workEmail)) {
      throw HttpError.badRequest('bad_email', 'A work email address is required');
    }
    if (cleanName.length < 2) throw HttpError.badRequest('bad_name', 'A name is required');
    if (!StaffRegisterService.BUNDLES.includes(roleBundle)) {
      throw HttpError.badRequest('bad_bundle', `bundle must be one of ${StaffRegisterService.BUNDLES.join(', ')}`);
    }
    const clean = StaffDesks.descope(tokens);
    if (clean.unknown.length) {
      throw HttpError.badRequest('unknown_token',
        `Unrecognised permission${clean.unknown.length > 1 ? 's' : ''}: ${clean.unknown.join(', ')}. `
        + `The vocabulary is ${StaffDesks.allWords().join(', ')}.`);
    }
    /*
      A selection that is *absent* — not one that was emptied — means "hire them as this bundle", and the bundle
      table is the only place the brief's §3.1 rows exist as data. Without this the register's own form refuses the
      ordinary path (the checkbox grid sits in a closed `<details>`, so picking "Support" and clicking Create would
      come back `no_tokens`), which is a desk that punishes the operator for reading the page.
      An explicit empty list — `tokens=` sent with the grid open and nothing ticked — is still refused below, because
      that is a person being given a seat that opens nothing, and the notice names where the words came from so the
      stored list is never a surprise.
    */
    if (!clean.tokens.length && !tokens.length) clean.tokens = (StaffDesks.BUNDLES[roleBundle] || []).slice();
    if (!clean.tokens.length) {
      throw HttpError.badRequest('no_tokens', 'An invitation with no tokens invites nobody to any desk');
    }
    if (this.#sameMailbox(actor && actor.email, workEmail)) {
      // The target here is not absent: the mailbox *is* the actor's account, which is the whole reason the act is
      // refused. Naming it means §3's question — has anybody tried to hire themselves into the back office — is
      // `WHERE action = 'staff_invite' AND admin_id = target_id`, with no detail-text parsing. (`staff_accept`
      // always has the two equal, because accepting one's own invitation is what accepting means, so the action
      // word is part of the query rather than an optimisation.)
      await this.#log({ actor, targetId: actor && actor.id, action: 'staff_invite', ok: false,
        detail: `self-invite refused ${workEmail} bundle=${roleBundle}` });
      throw HttpError.forbidden('You cannot invite your own account into the register');
    }

    const holder = await this.#accountHoldingMailbox(workEmail);
    if (holder && holder.seat) {
      throw HttpError.conflict('seat_exists',
        `${workEmail} is already seat #${holder.seat.id} (${holder.seat.status})`);
    }

    const token = crypto.randomBytes(24).toString('hex');
    const row = await this.invites.insert({
      workEmail, fullName: cleanName, title, department, roleBundle, permissions: clean.tokens, token,
      invitedBy: await this.#inviterSeatId(actor), invitedName: this.#nameOf(actor),
      days: this.config.staffInviteDays,
    });
    if (!row) {
      throw HttpError.conflict('invite_open',
        `A live invitation already exists for ${workEmail}; cancel it before sending another`);
    }
    await this.#log({ actor, targetId: holder && holder.user ? Number(holder.user.id) : null,
      action: 'staff_invite', ok: true,
      detail: `${workEmail} as ${roleBundle} · ${clean.tokens.length} token(s)`
        + (reason ? ` · ${String(reason).slice(0, 200)}` : '') });
    this.logger.info(`staff_invite id=${row.id} seat_bundle=${roleBundle} by=${(actor && actor.id) || 'system'}`);
    // The link, not a mail: StaffController.js:8-11. Returned so the controller can print it once.
    //
    // `account` is the mailbox answer from above, carried out rather than re-asked. §3's promise is that the page
    // tells an operator whether the person they just invited already exists, and `#accountHoldingMailbox` is the
    // only code that can say so — asking identity per invite row on every list render would be one HTTP call per
    // row of a table that is read constantly, so the fact is printed once, on the write that had to make it.
    return { invite: row, link: `/staff-invite/${row.token}`, tokens: clean.tokens, account: holder };
  }

  /**
   * Withdraw an invitation — narrowing, so a `people.act` seat may do it.
   *
   * The audit row's target is looked up rather than assumed: if an account holds that mailbox the withdrawal is
   * about *them*, and the member page's history box (`AdminLogRepo.forTarget`) should show that an offer was taken
   * away. If no account holds it, the row carries a null target for the reason migration §2 gives, and `detail`
   * still names the mailbox.
   */
  async cancelInvite({ actor, id, reason = '' }) {
    const before = await this.invites.get(id);
    if (!before) throw HttpError.notFound('invitation');
    if (before.live_state !== 'pending') {
      return { ok: true, already: true, invite: before,
        notice: `That invitation is already ${before.live_state}.` };
    }
    const row = await this.invites.cancel(id, reason || 'cancelled from the register');
    const holder = await this.#accountHoldingMailbox(before.work_email);
    await this.#log({ actor, targetId: holder.user ? Number(holder.user.id) : null, action: 'staff_invite_cancel',
      ok: Boolean(row), detail: `${before.work_email} · ${row ? row.cancel_reason : 'already settled'}` });
    if (!row) throw HttpError.notFound('invitation');
    return { ok: true, invite: row };
  }

  /**
   * The offer, as the public page reads it before anybody signs in.
   *
   * `null` for a link that is not open, and that is the whole answer: unknown, used, cancelled and past-deadline
   * rows are indistinguishable on the page, which is what stops a 48-char link being walked to learn who the
   * platform has invited into its back office and whether they showed up. The rule lives here rather than in the
   * controller so the accept POST below, which must refuse exactly the same set, cannot drift from the read that
   * decides whether a form is even offered.
   *
   * `days_left` is computed rather than selected: `byToken` shares `StaffInviteRepo`'s plain projection, and only
   * `list()` pays for the arithmetic. One number, one rounding, on the page where the deadline is the point.
   * @param {string} token @returns {Promise<object|null>}
   */
  async preview(token) {
    const word = String(token || '');
    // The route's own regex already bounds this to 48 hex characters; the test stays because the method is public
    // and a caller that forgets the pattern would otherwise turn a typo into a database round trip.
    if (!/^[0-9a-fA-F]{48}$/.test(word)) return null;
    const invite = await this.invites.byToken(word);
    if (!invite || invite.live_state !== 'pending') return null;
    const left = this.#when(invite.expires_at) - Date.now();
    if (left <= 0) {
      // Reading the link is what discovers the deadline passed, so the row is settled here and now: the register's
      // `expired` count is then the number of offers that actually lapsed, rather than a column that only becomes
      // true when somebody tries to use it (migration §4's sixth bullet, for the reasoning behind writing it on a
      // read rather than never).
      await this.invites.markExpired(invite.id);
      return null;
    }
    return { ...invite, days_left: Math.ceil(left / 86400000) };
  }

  /**
   * Turn an invitation in.
   *
   * This is the only place in the console that creates a seat, and the two reads it makes are the reason shape 3
   * is safe: the token picks the *offer*, and `identity.user()` — not the session card, not the form, never the
   * visitor — decides who the seat belongs to and which mailbox it records. An invite mailed to the wrong person
   * therefore cannot become a seat for them: the folded addresses have to agree, and the refusal says the mailbox
   * the link was sent to rather than the one presented.
   *
   * The permanent account is refused here as well. It has no reason to hold a seat — owner authority is
   * `account.users.is_system`, and the gate exempts owner-tier before it reads this table — so writing one would
   * be the first step towards a register row that could lock out the only account that can repair the register.
   */
  async accept({ user, token }) {
    const invite = await this.invites.byToken(token);
    if (!invite || invite.live_state !== 'pending') {
      // One answer for unknown, used, cancelled and expired, as `InviteController.js:22-24` does for members: a
      // page that distinguishes them tells an attacker which links exist.
      throw HttpError.notFound('invitation');
    }
    if (this.#when(invite.expires_at) <= Date.now()) {
      const settled = await this.invites.markExpired(invite.id);
      await this.#log({ actor: user, targetId: user && user.id, action: 'staff_accept', ok: false,
        detail: `expired invite ${invite.work_email}` });
      throw HttpError.badRequest('invite_expired',
        `That invitation expired on ${this.#day(settled ? settled.expires_at : invite.expires_at)}.`);
    }
    const userId = Number(user && user.id);
    if (!Number.isInteger(userId) || userId <= 0) throw HttpError.unauthorized('Sign in first');

    const account = await this.#identityOf(userId);
    if (!account) throw HttpError.badGateway('The account service could not confirm this account');
    if (account.is_system) {
      await this.#log({ actor: user, targetId: userId, action: 'staff_accept', ok: false,
        detail: 'refused: the permanent account holds no seat' });
      throw HttpError.forbidden('The platform account is not a register seat. Owner authority is not an invitation.');
    }
    if (!this.#sameMailbox(account.email, invite.work_email)) {
      await this.#log({ actor: user, targetId: userId, action: 'staff_accept', ok: false,
        detail: `mailbox mismatch: invite=${invite.work_email} account=${account.email}` });
      throw HttpError.forbidden(
        `This invitation was sent to ${invite.work_email}, and your account is ${account.email}. `
        + 'Sign in with the invited mailbox, or ask to be re-invited.');
    }
    const existing = await this.seats.byUserId(userId);
    if (existing && existing.status !== 'ended') {
      throw HttpError.conflict('seat_exists',
        `Your account already holds seat #${existing.id} (${existing.status}); ask an owner to change its tokens`);
    }
    if (existing && existing.status === 'ended') {
      // UNIQUE (user_id) means a former employee cannot get a second row: the register keeps one history per
      // person, which is the same reason nothing here ever deletes. Reopening is a deliberate owner act, and the
      // message says who to ask rather than failing with a constraint name.
      throw HttpError.conflict('seat_ended',
        `Seat #${existing.id} for this account was ended. An owner must reopen it rather than accept a new invite.`);
    }
    const seat = await this.seats.attach({
      userId, fullName: account.full_name || invite.full_name, workEmail: account.email,
      title: invite.title, department: invite.department, roleBundle: invite.role_bundle,
      permissions: invite.permissions,
    });
    if (!seat) {
      const raced = await this.seats.byUserId(userId);
      throw HttpError.conflict('seat_exists',
        `This account already holds seat #${(raced && raced.id) || '?'}`);
    }
    // Whatever the gate answered for this account a moment ago — almost certainly "no seat, no opinion" — is now
    // wrong, and a cache that outlives the accept would leave a brand-new hire unable to reach the desk they were
    // just given.
    this.#forgetSeat(userId);
    const done = await this.invites.markAccepted(invite.id, userId);
    if (!done) {
      // The seat is real and the invite was consumed by a concurrent click; the person can reach their desks, so
      // this is a notice rather than a failure, and the audit row says what happened.
      this.logger.warn(`staff_accept seat=${seat.id} invite=${invite.id} already settled`);
    }
    await this.#log({ actor: user, targetId: userId, action: 'staff_accept', ok: true,
      detail: `seat #${seat.id} as ${seat.role_bundle} · ${StaffDesks.tokensFor(seat).length} token(s)` });
    this.logger.info(`staff_accept user=${userId} seat=${seat.id} bundle=${seat.role_bundle}`);
    return { seat, invite: done || invite };
  }

  /* --------------------------------------------------------------- seat writes

  /** Replace a seat's tokens. Owner-tier only: this is the grant write §5 lists. */
  async setTokens({ actor, id, tokens = [] }) {
    this.assertOwner(actor);
    const seat = await this.seats.get(id);
    if (!seat) throw HttpError.notFound('seat');
    if (seat.status === 'ended') throw HttpError.badRequest('seat_ended', 'An ended seat holds no tokens');
    const clean = StaffDesks.descope(tokens);
    if (clean.unknown.length) {
      throw HttpError.badRequest('unknown_token', `Unrecognised permission${clean.unknown.length > 1 ? 's' : ''}: ${clean.unknown.join(', ')}`);
    }
    const before = StaffDesks.tokensFor(seat);
    // A seat written before this vocabulary — Stage 1's own harness stores `users:read` (plan §2.7) — can hold words
    // `tokensFor` drops. Writing the clean list deletes them, and a diff computed only over known words would
    // report "+audit.read" for a change that also closed whatever that older spelling used to open. Named in the
    // audit row rather than silently dropped, because the audit trail is the only place anybody can find out.
    const raw = Array.isArray(seat.permissions) ? seat.permissions.map(String) : [];
    const discarded = raw.filter((word) => !clean.tokens.includes(word) && !before.includes(word));
    const row = await this.seats.setPermissions(id, clean.tokens);
    if (!row) throw HttpError.notFound('seat');
    this.#forgetSeat(row);
    await this.#log({ actor, targetId: row.user_id, action: 'set_permissions', ok: true,
      detail: `seat #${row.id} ${before.length}→${clean.tokens.length}: ${this.#diff(before, clean.tokens)}`
        + (discarded.length ? ` · discarded unrecognised ${discarded.join(', ')}` : '') });
    // A seat whose list just emptied is a person who can no longer reach anything; the page says so in the notice.
    this.logger.info(`set_permissions seat=${row.id} by=${(actor && actor.id) || 'system'} `
      + `before=${before.length} after=${clean.tokens.length}${discarded.length ? ` discarded=${discarded.join('+')}` : ''}`);
    return { seat: row, before, added: clean.tokens.filter((t) => !before.includes(t)),
      removed: before.filter((t) => !clean.tokens.includes(t)), discarded };
  }

  /** Pause a seat — narrowing, available to a `people.act` seat at the administrator door. */
  async pause({ actor, id, reason = '' }) {
    const seat = await this.#requireSeat(id);
    const row = await this.seats.setStatus(id, 'paused');
    this.#forgetSeat(row || seat);
    await this.#log({ actor, targetId: row ? row.user_id : seat.user_id, action: 'staff_pause', ok: Boolean(row),
      detail: `seat #${id} ${seat.full_name}${reason ? ` · ${String(reason).slice(0, 200)}` : ''}` });
    return { seat: row || seat };
  }

  /** Resume a seat — widening, so owner-tier only, on the same reasoning as an invite. */
  async resume({ actor, id }) {
    this.assertOwner(actor);
    const seat = await this.#requireSeat(id);
    if (seat.status === 'active') return { seat, already: true };
    const row = await this.seats.setStatus(id, 'active');
    this.#forgetSeat(row || seat);
    await this.#log({ actor, targetId: seat.user_id, action: 'staff_resume', ok: Boolean(row),
      detail: `seat #${id} ${seat.full_name}` });
    return { seat: row || seat };
  }

  /**
   * End a seat: §3.2's three promises, in one method.
   *
   * The row and its history are kept (`end_date`, `ended_reason`, no DELETE anywhere in this file); the *desk*
   * consequence is immediate, because the gate reads this table and an ended seat grants nothing; and the claims
   * that person held on the approvals queue are released in the same call, with the count returned so the page can
   * say "nine items are free again" rather than leaving a queue full of claims nobody holds.
   *
   * Sessions are deliberately **not** this method's business. `AuthService.php:1978-1981` drops them, and only
   * suspending the account reaches that code — which is a different question ("this person is no longer an
   * employee" against "this seat is closed"), and the page asks it separately, unchecked (§10.7). A register that
   * silently suspended an account would be ops writing an identity through the side door §1 tells it to leave.
   */
  async end({ actor, id, reason = '' }) {
    const seat = await this.#requireSeat(id);
    if (!String(reason || '').trim()) {
      throw HttpError.badRequest('reason_required', 'Ending a seat is permanent; say why');
    }
    const row = await this.seats.end(id, reason);
    if (!row) throw HttpError.notFound('seat');
    // The row leaves `seatFor`'s view but not the gate's, and the gate must see it: an ended seat that reads as
    // "no seat" is an ended seat back inside every desk its identity role opens.
    this.#forgetSeat(row);
    let released = 0;
    if (this.pendingItems) {
      try {
        released = await this.pendingItems.releaseClaimsHeldBy({ staffId: seat.id, name: seat.full_name });
      } catch (err) {
        // The seat is ended either way. A queue that still names them is a smaller fault than a half-ended person.
        this.logger.error(`staff_end claim release failed seat=${seat.id}: ${err.message}`);
      }
    }
    await this.#log({ actor, targetId: seat.user_id, action: 'staff_end', ok: true,
      detail: `seat #${seat.id} ${seat.full_name} · ${String(reason).slice(0, 300)}`
        + (released ? ` · released ${released} claim(s)` : '') });
    this.logger.info(`staff_end seat=${seat.id} user=${seat.user_id} by=${(actor && actor.id) || 'system'} `
      + `released=${released}`);
    return { seat: row, released };
  }

  /* -------------------------------------------------------------------- helpers */

  /**
   * The owner tier, asked of the same primitive the door asked (`Grants.js`), not of a word.
   *
   * Redundant with `adminPage()` by design: §3.1's four verbs must not depend on one route line staying correct,
   * and `InboxService`, `DeskSyncService` and `AgencyController` already re-check their tier for the same reason.
   */
  assertOwner(user) {
    if (Grants.administrator(user, this.config)) return true;
    throw HttpError.forbidden('Only the platform owner tier can change a grant');
  }

  /** Is this request path one of §3.1's four verbs, for a page that has to explain a missing control? */
  ownerRule(path) {
    return StaffDesks.ownerRuleFor(path);
  }

  /** The register's numbers, for `tools/verify-staff-register.mjs`. */
  async shape() {
    const [seats, invites] = await Promise.all([this.seats.counts(), this.invites.counts()]);
    return { seats, invites, mode: this.config.staffGate || 'off', inviteDays: this.config.staffInviteDays };
  }

  async #requireSeat(id) {
    const seat = await this.seats.get(id);
    if (!seat) throw HttpError.notFound('seat');
    if (seat.status === 'ended') {
      throw HttpError.badRequest('seat_ended', `Seat #${id} was ended and stays ended`);
    }
    return seat;
  }

  /**
   * `staff.user_admin_log` is the audit surface; a failed write must never swallow the decision it records.
   *
   * The two id columns are asymmetric on purpose, and the shape was measured rather than assumed
   * (migration §2, schema.sql:1765-1766): `admin_id` stays NOT NULL and a foreign key to `account.users`, which is
   * sound because the actor always came through `SessionAuth` and therefore is an account; `target_id` is now
   * nullable, because an invitation and its withdrawal are acts about a *mailbox* that §3 explains may not be an
   * account yet. A null target therefore means "no account holds this address (yet)" and nothing else — every
   * register write with a real subject on the end of it still names one, and `detail` carries the mailbox either
   * way, which is why the row is worth having when the id is not.
   *
   * A refusal is audited with `ok = false` rather than not at all, exactly as `UserAdminService.js:255-258` does
   * for a peer's no: the attempt is the fact a reader wants.
   */
  async #log({ actor, targetId, action, detail, ok }) {
    const adminId = actor && Number.isFinite(Number(actor.id)) ? Number(actor.id) : null;
    const target = Number.isFinite(Number(targetId)) && Number(targetId) > 0 ? Number(targetId) : null;
    try {
      await this.adminLog.record({ adminId, targetId: target, action, detail, ok });
    } catch (err) {
      // Same reasoning as the caller above: the decision has already been made, and a lost local row must not turn
      // into a 500 on top of it. It is shouted about instead, because an audit table that stops writing is news.
      this.logger.error(`staff register audit write failed action=${action} actor=${adminId} target=${target}: ${err.message}`);
    }
  }

  async #history(userId) {
    try {
      return await this.adminLog.forTarget(userId, 15);
    } catch (err) {
      this.logger.warn(`staff register history read failed user=${userId}: ${err.message}`);
      return [];
    }
  }

  /** The inviter's seat id when the register has one, null when an owner is not itself a seat (§6's exemption). */
  async #inviterSeatId(actor) {
    const userId = Number(actor && actor.id);
    if (!Number.isInteger(userId) || userId <= 0) return null;
    try {
      const seat = await this.seats.seatFor(userId);
      return seat ? Number(seat.id) : null;
    } catch (err) {
      this.logger.warn(`inviter seat read failed user=${userId}: ${err.message}`);
      return null;
    }
  }

  #nameOf(actor) {
    return String((actor && (actor.full_name || actor.name || actor.email)) || 'the platform account').slice(0, 120);
  }

  static sameMailbox(a, b) {
    return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  }

  #sameMailbox(a, b) { return StaffRegisterService.sameMailbox(a, b); }

  /** The identity service's record, or null when it cannot be asked. Never the session card. */
  async #identityOf(userId) {
    try {
      return await this.identity.user(userId);
    } catch (err) {
      this.logger.warn(`identity read failed user=${userId}: ${err.message}`);
      return null;
    }
  }

  /**
   * Does an account already hold this mailbox, and does that account already have a seat?
   *
   * Both halves feed one sentence on the invite row — "waiting: no account holds this mailbox" is the plan's §3
   * promise, and it can only be printed by asking identity, which ops may not join. A failed read returns
   * `{ checked: false }` rather than `null`, because "nobody holds that address" and "nobody could tell" are
   * different statements about a privileged seat, and the page prints the second one differently.
   */
  async #accountHoldingMailbox(email) {
    try {
      const out = await this.identity.search({ q: email, page: 1, perPage: 5 });
      // `null` is IdentityClient's own "this account service has no directory route, remembered for 5 min"
      // (search :296-304). Reading it as an empty result would print "no account holds this mailbox" for a
      // question that was never answered.
      if (!out) return { checked: false, user: null, seat: null };
      const rows = out.users || [];
      const user = rows.find((row) => this.#sameMailbox(row.email, email));
      if (!user) return { checked: true, user: null, seat: null };
      const id = Number(user.id);
      const seat = Number.isInteger(id) && id > 0 ? await this.seats.byUserId(id) : null;
      return { checked: true, user, seat };
    } catch (err) {
      this.logger.warn(`mailbox lookup failed: ${err.message}`);
      return { checked: false, user: null, seat: null };
    }
  }

  /** What changed, spelled for an audit row a person reads months later without the diff tool. */
  #diff(before, after) {
    const added = after.filter((t) => !before.includes(t));
    const removed = before.filter((t) => !after.includes(t));
    if (!before.length && !added.length) return 'none';
    return [added.length ? `+${added.join(',')}` : '', removed.length ? `-${removed.join(',')}` : '']
      .filter(Boolean).join(' ');
  }

  #day(value) {
    if (!value) return 'its deadline';
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? 'its deadline' : d.toISOString().slice(0, 10);
  }

  /** A deadline as milliseconds, whether the driver handed back a Date or a string. */
  #when(value) {
    if (value instanceof Date) return value.getTime();
    const parsed = new Date(value).getTime();
    // An unreadable deadline is treated as long past: an invite whose expiry cannot be parsed must not be the
    // one row the register lets through because of a formatting accident.
    return Number.isNaN(parsed) ? 0 : parsed;
  }
}

module.exports = { StaffRegisterService };
