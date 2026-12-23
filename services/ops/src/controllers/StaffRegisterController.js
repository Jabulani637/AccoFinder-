'use strict';

const { Grants } = require('../core/Grants');
const { HttpError } = require('../core/HttpError');
const { StaffDesks } = require('../core/staffDesks');
const { StaffAccountRepo } = require('../repositories/StaffAccountRepo');

/**
 * StaffRegisterController — GET /admin/staff: the platform's own employee register, and the only desk that can
 * change what the token gate lets a person reach (docs/ops-stage-3-staff-register.md §7, brief §3).
 *
 * HTML: GET   /admin/staff                      the register (?seats=&invites=)
 *       GET   /admin/staff/:id                  one seat, its tokens, and its history
 *       POST  /admin/staff/invite               offer a seat — owner tier (§7)
 *       POST  /admin/staff/invite/:id/cancel    withdraw an offer — narrowing
 *       POST  /admin/staff/:id/tokens           replace a seat's tokens — owner tier
 *       POST  /admin/staff/:id/pause            close a seat's desks for now — narrowing
 *       POST  /admin/staff/:id/resume           open them again — owner tier (widening)
 *       POST  /admin/staff/:id/end              end a seat, with a reason — owner tier
 *       GET   /staff-invite/:token              the public offer page, readable without a session
 *       POST  /staff-invite/:token              turn it in — needs a signed-in account whose mailbox matches
 * JSON: GET   /api/admin/staff                  the same payload `overview()` hands the page
 *
 * **Every permission question here is asked of the service, never decided in this file.** That is not a stylistic
 * echo of `InboxController.js`; it is the only way the page can be trusted to tell the truth about itself. A
 * control the door refuses is a refusal one click later, and a control that was hidden although the door would have
 * admitted it leaves an operator concluding a desk does not exist. So `#verbs()` calls the *same*
 * `StaffRegisterService.gate()` the four door bodies in `core/SessionAuth.js` call, for the exact path each control
 * posts to (`/admin/staff/7/pause`, POST), and the owner-tier half asks `Grants.administrator` — the question
 * `requireAdminPage()` asks, because the owner routes deliberately sit behind a door that does not consult the
 * register (the gate returns for that tier before reading it, which is what keeps the permanent account out of a
 * table that could lock it out).
 *
 * §7's door split is not read-against-write: invite, tokens, resume and end are `adminPage()`, cancel and pause are
 * `formCsrf()` + `boardPage()`. A seat holding `people.act` may therefore make a desk smaller and may not make one
 * bigger, which is the rule §3.1's table actually needs; `staffDesks.js`'s `OWNER_ONLY` refuses the four widening
 * paths by URL as well, so the split survives somebody editing a route line.
 *
 * Redirect-after-post carries a sentence, never a credential. The accept link is printed from the row the next read
 * returns (`?invited=<id>`, the member desk's shape at `StaffController.js:40-49`), because a 48-hex token pasted
 * into a query string ends up in an access log, a browser history, and a screenshot — and this one opens the back
 * office.
 */
class StaffRegisterController {
  /** The filter words the page may ask for; anything else is `all` rather than a mystery empty table. */
  static SEAT_STATES = ['all', ...StaffAccountRepo.STATUSES];
  static INVITE_STATES = ['all', 'pending', 'expired', 'cancelled', 'accepted'];

  /** @param {object} deps @param {import('../services/StaffRegisterService').StaffRegisterService} deps.register */
  constructor({ register, config }) {
    this.register = register;
    this.config = config || {};
  }

  /* --------------------------------------------------------------------- helpers */

  #query(req, key, allowed, fallback) {
    const asked = String((req.query || {})[key] || '').trim().toLowerCase();
    return allowed.includes(asked) ? asked : fallback;
  }

  /** The list page's own filters, so a redirect from a write lands where the operator was working. */
  #filters(req) {
    return {
      seatStatus: this.#query(req, 'seats', StaffRegisterController.SEAT_STATES, 'all'),
      inviteState: this.#query(req, 'invites', StaffRegisterController.INVITE_STATES, 'pending'),
    };
  }

  /** Back to the register, carrying one sentence and the two open filters. */
  #done(req, params) {
    const { seatStatus, inviteState } = this.#filters(req);
    const query = new URLSearchParams({ seats: seatStatus, invites: inviteState, ...params });
    // Defaults are dropped so the common redirect stays short; empty values would print `notice=` as an empty
    // flash box, which reads as a broken desk.
    if (seatStatus === 'all') query.delete('seats');
    if (inviteState === 'pending') query.delete('invites');
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === undefined || value === '') query.delete(key);
    }
    const tail = query.toString();
    return `/admin/staff${tail ? `?${tail}` : ''}`;
  }

  /**
   * Which controls this viewer may be offered.
   *
   * Asked per verb, because the paths differ: `/admin/staff/:id/pause` and `/admin/staff/invite/:id/cancel` are
   * narrowing writes any `people.act` seat may make, while the four widening paths belong to the owner tier and to
   * nothing else. `mayNarrow` therefore asks the gate for a pause path and `mayOwner` asks `Grants` for the tier the
   * admin door asks — two questions, each answered by the code that enforces it. With the mode `off` the gate
   * returns allow, which is exactly right: the route's door is then the flat back-office one, and the button
   * matches the door rather than a table the console is not consulting.
   *
   * The third question (`mayReadMembers`) is for the links out of this desk rather than the writes inside it. A
   * `people.read` seat may legitimately visit a member page while it may not pause anything, so offering the link on
   * `mayNarrow` would hide a page the door admits and — worse — printing it unconditionally would hand the operator
   * a 403 for a click the register page invited.
   * @param {object} req @param {number} id a seat id, so the probed path is a real one
   */
  async #verbs(req, id) {
    const user = req.user || null;
    const seatId = Number.isFinite(Number(id)) && Number(id) > 0 ? Number(id) : 1;
    let mayNarrow = Grants.board(user, this.config);
    if (mayNarrow) {
      const verdict = await this.register.gate({ user, path: `/admin/staff/${seatId}/pause`, method: 'POST' });
      mayNarrow = Boolean(verdict.allow);
    }
    // Whether this viewer may follow the seat's *account* link. Asked on `/admin/users/1` because the answer is a
    // property of the desk (`people.read`) and not of the id: the gate matches prefixes, so any well-formed path
    // under it returns the same verdict, and probing it costs one pass over the same table the row already read.
    let mayReadMembers = Grants.board(user, this.config);
    if (mayReadMembers) {
      const verdict = await this.register.gate({ user, path: '/admin/users/1', method: 'GET' });
      mayReadMembers = Boolean(verdict.allow);
    }
    return {
      mayOwner: Grants.administrator(user, this.config),
      mayNarrow,
      mayReadMembers,
      gateMode: this.config.staffGate || 'off',
      // The word this desk's own read was admitted by. `req.staffGate` is what `SessionAuth.#deskGate` left behind:
      // an allow verdict on `/admin/staff` carries `{token: 'people', want: 'read'}`, which is what the column
      // heading prints, so the page names the token the reader is holding rather than recapping the whole grid.
      // A self-viewer has no such word, and saying `people.read` there would be a lie about a grant nobody made:
      // the gate admitted them because the row is theirs (`selfSeen`), so `myDesk` goes empty and `mySelf` carries
      // the reason instead.
      myDesk: (req.staffGate && !req.staffGate.selfSeen && req.staffGate.token) || '',
      myWant: (req.staffGate && !req.staffGate.selfSeen && req.staffGate.want) || '',
      mySelf: Boolean(req.staffGate && req.staffGate.selfSeen),
      mySeat: (req.staffGate && req.staffGate.seatId) || null,
      // The sentence for a missing control, spelled from the table that refuses the route — so the page and the
      // gate quote the same reason, and a fifth owner-only verb appears here the day it is added to `OWNER_ONLY`.
      ownerRule: this.register.ownerRule(`/admin/staff/${seatId}/tokens`),
    };
  }

  /**
   * The vocabulary, in the shape a page prints it: one row per token with its two words, plus the counts the
   * legend's own sentence needs.
   *
   * The register page and the seat page both render this table, and the seat page's copy is the editor. Two EJS
   * loops over `StaffDesks` would be two places to update when a thirteenth token arrives, which is the drift
   * `staffDesks.js` was written to prevent — so the rows are assembled once here and the seat page adds the
   * seat's own state on top (`#deskRows`).
   */
  #legend() {
    const vocabulary = StaffDesks.TOKENS.map((token) => {
      const desk = StaffDesks.DESKS[token];
      return {
        token, label: desk.label, state: desk.state, blurb: desk.blurb,
        paths: desk.paths || [],
        read: `${token}.read`, act: `${token}.act`,
        route_words: (desk.paths || [])
          .map((entry) => entry.prefix + (entry.want ? ` (${entry.want} even on a POST)` : ''))
          .join(', ') || 'nothing on this console',
      };
    });
    const deskStates = {};
    for (const row of vocabulary) deskStates[row.token] = row.state;
    return {
      vocabulary, deskStates,
      tokenCount: StaffDesks.TOKENS.length,
      vocabCount: StaffDesks.allWords().length,
    };
  }

  /** The absolute accept link, for a page whose whole purpose is pasting it into a mail client. */
  #acceptUrl(token) {
    const base = String(this.config.selfUrl || '').replace(/\/+$/, '');
    return `${base}/staff-invite/${token}`;
  }

  /** The list page, rendered with whatever filters and sentence the caller is carrying. */
  async #list(req, res, { status = 200, error = null, notice = null, form = null, openInviteId = null,
    seatStatus = null, inviteState = null } = {}) {
    const filters = this.#filters(req);
    // A caller that re-renders after a refused POST states the filters explicitly, because the submitted form and
    // the query string are different places and the panel the operator needs is the one they were looking at.
    const seats = seatStatus || filters.seatStatus;
    const invites = inviteState || filters.inviteState;
    const page = await this.register.overview({ seatStatus: seats, state: invites, limit: 100 });
    const verbs = await this.#verbs(req, page.seats.length ? page.seats[0].id : 1);
    const asked = openInviteId !== null ? Number(openInviteId) || null : Number(req.query && req.query.invited) || null;
    const openInvite = asked ? (page.invites.find((row) => Number(row.id) === asked) || null) : null;
    return res.status(status).render('admin-staff', {
      title: 'Staff register',
      user: req.user,
      ...page,
      ...verbs,
      seatStatus: seats,
      seatStates: StaffRegisterController.SEAT_STATES,
      inviteState: invites,
      inviteStates: StaffRegisterController.INVITE_STATES,
      ...this.#legend(),
      openInvite,
      // Shown only while the offer is open: the row's token is the credential, and printing it for a settled row
      // would put a spent link back on the page as though it still worked.
      openInviteUrl: openInvite && openInvite.live_state === 'pending' ? this.#acceptUrl(openInvite.token) : null,
      form,
      notice: notice || (typeof req.query.notice === 'string' ? req.query.notice : null),
      error: error || (typeof req.query.error === 'string' ? req.query.error : null),
      active: 'staff',
    });
  }

  /** One seat page, rendered with the token grid the editor needs. */
  async #seat(req, res, id, { status = 200, error = null, notice = null } = {}) {
    const detail = await this.register.detail(id);
    const verbs = await this.#verbs(req, id);
    return res.status(status).render('admin-staff-seat', {
      title: `Seat #${detail.seat.id} · ${detail.seat.full_name}`,
      user: req.user,
      ...detail,
      ...verbs,
      ...this.#legend(),
      desks: this.#deskRows(detail),
      bundles: this.#bundles(),
      notice: notice || (typeof req.query.notice === 'string' ? req.query.notice : null),
      error: error || (typeof req.query.error === 'string' ? req.query.error : null),
      active: 'staff',
    });
  }

  /** §3.1's three bundles, for the "what this seat was hired as beside what it now holds" panel. */
  #bundles() {
    return StaffDesks.bundleRows();
  }

  /**
   * The token grid: one row per desk, its two words, the state of that desk's vocabulary, and whether this seat
   * holds each.
   *
   * Built on top of `#legend()` rather than from `StaffDesks` again, so the read-only table on the register page and
   * the editor on the seat page cannot disagree about what a desk is called or which routes answer to it — the seat
   * page adds only the seat's own two states (`on`, from `permissions`; `would`, from the bundle folded in).
   */
  #deskRows(detail) {
    const held = new Set(detail.tokens);
    const would = new Set(detail.wouldHave);
    return this.#legend().vocabulary.map((row) => ({
      ...row,
      read: { word: row.read, on: held.has(row.read), would: would.has(row.read) },
      act: { word: row.act, on: held.has(row.act), would: would.has(row.act) },
    }));
  }

  /* ----------------------------------------------------------------------- reads */

  /** GET /admin/staff — the live register, the open offers, and the ended list. */
  index = async (req, res) => this.#list(req, res);

  /** GET /api/admin/staff — the register for a script that wants to know who holds which desk tonight. */
  api = async (req, res) => {
    const { seatStatus, inviteState } = this.#filters(req);
    const page = await this.register.overview({ seatStatus, state: inviteState, limit: 100 });
    return res.json({ ok: true, ...page });
  };

  /** GET /admin/staff/:id — one seat, what it opens, and the writes that named it. */
  show = async (req, res) => {
    const id = Number(req.params.id) || 0;
    try {
      return await this.#seat(req, res, id);
    } catch (err) {
      // A bad id is a fact about the URL, not a page of its own: name the missing seat and put the operator back on
      // the list they can read, as `UserAdminController.renderOne` does for a member.
      if (err instanceof HttpError && err.status === 404) {
        return this.#list(req, res, { status: 404, error: `No seat is numbered #${id}`, openInviteId: 0 });
      }
      throw err;
    }
  };

  /* -------------------------------------------------------------------- the writes */

  /** POST /admin/staff/invite — owner tier. The link comes back on the page; nothing is mailed. */
  invite = async (req, res) => {
    const body = req.body || {};
    const form = {
      email: String(body.email || '').trim(),
      full_name: String(body.full_name || '').trim(),
      title: String(body.title || '').trim(),
      department: String(body.department || '').trim(),
      role_bundle: String(body.role_bundle || 'support'),
      reason: String(body.reason || '').trim(),
      tokens: this.#tokensFrom(body),
    };
    try {
      const out = await this.register.invite({
        actor: req.user,
        email: form.email,
        fullName: form.full_name,
        title: form.title,
        department: form.department,
        roleBundle: form.role_bundle,
        tokens: form.tokens,
        reason: form.reason,
      });
      return res.redirect(303, this.#done(req, {
        invited: out.invite.id,
        notice: `Invitation #${out.invite.id} is open for ${out.invite.work_email} as ${out.invite.role_bundle} `
          + `(${out.tokens.length} token(s)${form.tokens.length ? '' : ` from the ${out.invite.role_bundle} bundle`}). `
          + 'Nothing was mailed — copy the link below. '
          + this.#mailboxSentence(out.account),
      }));
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        // The form is re-rendered rather than redirected back. A refused token list has to still show what was
        // ticked, or an operator re-does six checkboxes to find out which word was misspelt.
        return this.#list(req, res, {
          status: err.status, error: err.message, form, openInviteId: 0,
          seatStatus: 'all', inviteState: 'pending',
        });
      }
      throw err;
    }
  };

  /**
   * The second half of the invite notice: what the register knows about an *account* for that mailbox.
   *
   * Shape 3's cost is that an invitation waits for an identity rather than creating one (§1 of the plan), and an
   * operator who does not know which half is missing will mail the wrong person. `seat_exists` is unreachable here
   * because `invite()` refuses it, so only three states are spelled: an account with no seat, no account, and the
   * lookup that could not answer.
   */
  #mailboxSentence(account) {
    if (!account || account.checked !== true) {
      return 'The account service could not be asked whether a member holds that address, so the offer will tell them '
        + 'at the door.';
    }
    if (account.user) {
      return `They already hold account #${account.user.id}, so they can accept it straight away.`;
    }
    return `No member account holds that address yet, so the seat opens only after they register — this offer will not `
      + 'create an account.';
  }

  /**
   * The checkbox shape a browser sends, cleaned to a list of words.
   *
   * Both `tokens` and `tokens[]` are read because a form's box name is a server choice and an array-typed field is a
   * client habit. An empty selection is passed through empty rather than refused here: `invite()` answers that with
   * `no_tokens`, so the sentence comes from the desk that owns the rule.
   */
  #tokensFrom(body) {
    const raw = body.tokens !== undefined ? body.tokens : body['tokens[]'];
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw === 'string') return raw.split(/[,\s]+/).filter(Boolean);
    return [];
  }

  /** POST /admin/staff/invite/:id/cancel — narrowing: back-office tier, the form proof, and the gate. */
  cancelInvite = async (req, res) => {
    try {
      const out = await this.register.cancelInvite({
        actor: req.user, id: req.params.id, reason: String((req.body || {}).reason || ''),
      });
      const notice = out.already
        ? out.notice
        : `Withdrawn — invitation #${out.invite.id} for ${out.invite.work_email} is cancelled.`;
      return res.redirect(303, this.#done(req, { notice }));
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return res.redirect(303, this.#done(req, { error: err.message }));
      }
      throw err;
    }
  };

  /** POST /admin/staff/:id/tokens — the grant write: owner tier, full replacement, the diff in the notice. */
  tokens = async (req, res) => {
    const id = Number(req.params.id) || 0;
    try {
      const out = await this.register.setTokens({ actor: req.user, id, tokens: this.#tokensFrom(req.body || {}) });
      const bits = [];
      if (out.added.length) bits.push(`+${out.added.join(', ')}`);
      if (out.removed.length) bits.push(`−${out.removed.join(', ')}`);
      if (out.discarded.length) bits.push(`dropped unrecognised ${out.discarded.join(', ')}`);
      const held = (out.seat.permissions || []).length;
      const notice = `Seat #${out.seat.id} now holds ${held} token(s): `
        + `${bits.length ? bits.join(' · ') : 'the list was already exactly that'}.`
        + (held ? '' : ' With no tokens the seat reaches no desk, though the person keeps their account.');
      return res.redirect(303, `/admin/staff/${out.seat.id}?${new URLSearchParams({ notice })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        try {
          return await this.#seat(req, res, id, { status: err.status, error: err.message });
        } catch (inner) {
          if (inner instanceof HttpError && inner.status === 404) {
            return res.redirect(303, this.#done(req, { error: err.message }));
          }
          throw inner;
        }
      }
      throw err;
    }
  };

  /**
   * The two one-button status writes, in one builder so neither can end up with a different guard, a different
   * sentence shape, or a missing audit call.
   *
   * Both land the operator back on the seat page rather than the list: the fact they asked about is that person,
   * and a pause that returned them to a hundred-row register makes them hunt for the row they just changed.
   */
  #statusWrite(run, sentence) {
    return async (req, res) => {
      const id = Number(req.params.id) || 0;
      try {
        const out = await run({ actor: req.user, id, reason: String((req.body || {}).reason || '') });
        return res.redirect(303, `/admin/staff/${id}?${new URLSearchParams({ notice: sentence(out) })}`);
      } catch (err) {
        if (err instanceof HttpError && err.status < 500) {
          return res.redirect(303, this.#done(req, { error: err.message }));
        }
        throw err;
      }
    };
  }

  pause = this.#statusWrite(
    (args) => this.register.pause(args),
    (out) => `Paused — seat #${out.seat.id} for ${out.seat.full_name} reaches no desk until an owner resumes it.`,
  );

  resume = this.#statusWrite(
    (args) => this.register.resume(args),
    (out) => (out.already
      ? `Seat #${out.seat.id} was already active; nothing changed.`
      : `Resumed — seat #${out.seat.id} for ${out.seat.full_name} reaches its desks again.`),
  );

  /**
   * POST /admin/staff/:id/end — the irreversible one, and the only write whose notice spells out what it did **not**
   * do.
   *
   * Ending a seat does not sign anybody out: sessions belong to services/account, and `StaffRegisterService.end`'s
   * docblock carries the reason. §3.2's promise is that the operator knows which of the two questions they asked, so
   * the sentence says the account is untouched and links to the member page that asks the other question — rather
   * than the register reaching an identity write through a side door, which plan §7's "suspend the account checkbox"
   * would have done. The checkbox was dropped in favour of the link for that reason, and the seat page prints the
   * same sentence next to the End control so it is read *before* the click.
   */
  end = async (req, res) => {
    const id = Number(req.params.id) || 0;
    try {
      const out = await this.register.end({
        actor: req.user, id, reason: String((req.body || {}).reason || ''),
      });
      const notice = `Ended — seat #${out.seat.id} for ${out.seat.full_name} is closed and its row stays as history`
        + (out.released ? `, with ${out.released} inbox claim(s) released.` : '.')
        + ' Their account is untouched: only suspending the account ends their sessions.';
      return res.redirect(303, `/admin/staff/${out.seat.id}?${new URLSearchParams({ notice })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        try {
          return await this.#seat(req, res, id, { status: err.status, error: err.message });
        } catch (inner) {
          if (inner instanceof HttpError && inner.status === 404) {
            return res.redirect(303, this.#done(req, { error: err.message }));
          }
          throw inner;
        }
      }
      throw err;
    }
  };

  /* --------------------------------------------------------------- the public offer */

  /**
   * GET /staff-invite/:token — the offer, before anybody signs in.
   *
   * Readable without a session, because the link is the thing that was handed over. The row is shown only while the
   * offer is open: a spent link answers the same 404 as a made-up one, so the page cannot be walked to find out
   * whether a named person was invited into the back office, or whether they turned up. `StaffRegisterService.preview`
   * holds that rule so this read and the accept POST cannot disagree about what "open" means.
   */
  invitePage = async (req, res, next) => {
    try {
      const invite = await this.register.preview(req.params.token);
      if (!invite) return res.status(404).render('staff-invite-invalid', { title: 'Invitation not open' });
      return res.render('staff-invite', {
        title: 'Join the AccoFinder team',
        user: req.user || null,
        invite,
        tokens: StaffDesks.tokensFor(invite),
        // Signed out, the only honest instruction is to sign in *with the invited mailbox* and come back, so the
        // control is a link to account with `next=` aimed at this very URL rather than a form that would refuse.
        loginUrl: `${this.config.accountUrl}/login?next=${encodeURIComponent(this.#acceptUrl(req.params.token))}`,
        error: null,
      });
    } catch (err) {
      return next(err);
    }
  };

  /** POST /staff-invite/:token — accept, which is where the mailbox test happens. */
  inviteAccept = async (req, res, next) => {
    const token = String(req.params.token || '');
    try {
      const out = await this.register.accept({ user: req.user, token });
      return res.status(200).render('staff-invite-done', {
        title: 'Seat opened',
        seat: out.seat,
        tokens: StaffDesks.tokensFor(out.seat),
        // The gate is what makes a token mean anything, so the done page states the mode it was opened under rather
        // than promising a desk the shipped default has not switched on yet.
        mode: this.config.staffGate || 'off',
        accountUrl: this.config.accountUrl,
      });
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        // Re-render the offer with the refusal on it. This is the one place the register tells a person their
        // mailbox is wrong, and they need the offer still in front of them to act on it — sign in as the invited
        // address, or ask to be re-invited.
        const invite = await this.register.preview(token);
        if (!invite) return res.status(404).render('staff-invite-invalid', { title: 'Invitation not open' });
        return res.status(err.status).render('staff-invite', {
          title: 'Join the AccoFinder team',
          user: req.user || null,
          invite,
          tokens: StaffDesks.tokensFor(invite),
          loginUrl: `${this.config.accountUrl}/login?next=${encodeURIComponent(this.#acceptUrl(token))}`,
          error: err.message,
        });
      }
      return next(err);
    }
  };
}

module.exports = { StaffRegisterController };
