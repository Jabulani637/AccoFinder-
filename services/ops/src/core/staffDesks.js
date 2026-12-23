'use strict';

/**
 * staffDesks — the register's vocabulary, in one file: which platform desk each permission token governs,
 * what each hiring bundle starts with, and which four verbs no token can ever buy.
 *
 * Why a file rather than a column comment (docs/ops-stage-3-staff-register.md §5): the same list is needed by
 * three places that must not disagree — the register page renders a seat's tokens as chips, the gate answers
 * "does this seat hold this route", and the verifier compares the two against `ops.staff_account`. Two copies
 * of a desk's route list drift, and the drift is invisible until a reviewer is refused by a tab they can see,
 * or worse, admitted to one they cannot. `inboxSources.js` was written for exactly this reason in Stage 2.
 *
 * The axis this adds is *not* a door. `core/Grants.js` still answers the standing question (may this account
 * stand in this portal at all, at desk / board / admin tier), and brief §3.1 requires it to keep doing that.
 * A token is a second question asked after the first one passes: this account may be in the back office, and
 * may it touch *this* desk. So `deskForRequest()` answers null for every property-team route (`/`,
 * `/bookings`, `/staff`, `/agencies/…`) — a landlord's own building is not a platform desk, and putting a
 * platform token over it is how a landlord gets refused their own front desk.
 *
 * `members` is in the brief's eleven words and governs nothing here on purpose. The brief's own §3 opens by
 * warning that `ops.member` is "one landlord's property team" and a different population; the surfaces that
 * would carry the word (`/staff`, `/agencies/staff*`) are scoped by `core/Scoped.js`, not by this table. The
 * token stays in the vocabulary because the brief's two role rows name it, so an operator can record the
 * intent on a seat, and `state: 'none'` is what the page prints next to it rather than a silent blank.
 *
 * Two measured facts about the bundle table, because §3.1's cells do not map cleanly onto routes:
 *
 *   * `people.act` governs the whole `/admin/users` surface, which is suspend, unsuspend, verify, unverify and
 *     set-role in one path family. §3.1's Support row asks for "unlock a throttle" and "resend OTP" — neither is
 *     a console verb (measured 2026-12-20, restated 2026-12-21 because the first note here overstated it:
 *     `UserAdminService.js:50` `ACTIONS` is those five words and there is no sixth. `grep -rniE
 *     "resend|unlock|throttle" src` *does* return hits, but only for the signing code —
 *     `CF_SIGNING_CODE_RESEND_MS` in `Config.js:182`, `signer.unlocked_at` in `AgreementRepo.js:270` — never as an
 *     admin route). So Support is *not* given
 *     `people.act`: granting it would hand the seat suspensions, which the same table puts behind owner
 *     approval, to reach two verbs that have no route to reach.
 *   * `money` has one live route until Stage 4 builds the payout batch, and it is narrower than that sounds:
 *     `POST /agencies/statements/raise` (`Router.js:183`), mounted POST-only and scoped to a property the
 *     account holds, so a GET probe answers 404 and an unscoped POST answers 403 "No property yet"
 *     (stage doc §8.8).
 */

/** The twelve words: brief §3.1's eleven, plus `inbox`, which the desk built in Stage 2 made necessary (§10.4). */
const TOKENS = ['people', 'members', 'applications', 'listings', 'providers', 'agencies',
  'money', 'support', 'content', 'health', 'audit', 'inbox'];

/**
 * `live` — routes are mounted and this token decides them.
 * `thin` — one route today.
 * `none` — no platform route exists, so the token records intent only and the page says so.
 * `scoped` — routes exist but belong to a landlord's building, not to the platform (§intro).
 */
const DESKS = {
  people: {
    label: 'Member register',
    state: 'live',
    blurb: 'the member directory and everything the console can do to a member account',
    paths: [{ prefix: '/admin/users' }, { prefix: '/api/admin/users' }, { prefix: '/admin/staff' }, { prefix: '/api/admin/staff' }],
  },
  applications: {
    label: 'Desk applications',
    state: 'live',
    blurb: 'the host and provider queue, including the identity document behind each row',
    paths: [{ prefix: '/admin/applications' }],
  },
  listings: {
    label: 'Listing moderation',
    state: 'live',
    blurb: 'the submitted-listing queue and the decision a host is waiting on',
    paths: [{ prefix: '/admin/review' }, { prefix: '/api/admin/review' }],
  },
  providers: {
    label: 'Provider board',
    state: 'live',
    blurb: 'the directory of providers and the verification that publishes one',
    paths: [{ prefix: '/admin/providers' }, { prefix: '/api/admin/providers' }],
  },
  agencies: {
    label: 'Agencies',
    state: 'live',
    blurb: 'the platform\u2019s agency register and the commission statements it reads',
    paths: [{ prefix: '/admin/agencies' }, { prefix: '/agencies/statements' }],
  },
  money: {
    label: 'Money',
    state: 'thin',
    blurb: 'raising and reconciling statements today; the payout batch arrives with Stage 4',
    // `/agencies/leads` is deliberately absent: the recruitment book is an agency's own record of the landlords
    // it approached, reachable on the flat door, and putting a platform token over it would ask a platform seat
    // question of an agency user. Only the statement raise — which creates a document that owes money — is here.
    paths: [{ prefix: '/agencies/statements/raise' }],
  },
  support: {
    label: 'Customer support',
    state: 'live',
    blurb: 'the platform\u2019s own ticket queue — every customer\u2019s mail, notes and calls',
    paths: [{ prefix: '/support' }],
  },
  audit: {
    label: 'Audit log',
    state: 'live',
    blurb: 'who changed what, including the attempts that were refused',
    paths: [{ prefix: '/admin/audit' }, { prefix: '/api/admin/audit' }],
  },
  inbox: {
    label: 'Approvals inbox',
    state: 'live',
    blurb: 'the queue of everything the platform owes somebody, and its claims',
    // A recount writes no decision: it re-reads six desks into this host's own cache. Reading it as `act` would
    // leave a read-only seat staring at a button the door refuses, which is the confusion Stage 2 §5.4 records.
    paths: [{ prefix: '/admin/inbox/recount', want: 'read' }, { prefix: '/admin/inbox' }, { prefix: '/api/admin/inbox' }],
  },
  members: { label: 'Property teams', state: 'scoped', blurb: 'one landlord\u2019s manager and housekeeper rows — scoped, not platform', paths: [] },
  content: { label: 'Content', state: 'none', blurb: 'no platform route yet (brief Stage 7)', paths: [] },
  health: { label: 'Health', state: 'none', blurb: 'no platform route yet (brief Stage 7)', paths: [] },
};

/**
 * The four verbs §3.1 puts above every token, as mounted route patterns.
 *
 * They are a table rather than scattered `if` statements because the rule has to hold when somebody adds a
 * route, and because the register page has to *say* why a control is missing. Two of the four have no route on
 * this host yet — releasing a payout and erasing a person's data — and they stay listed: an owner-only verb
 * that quietly disappears from the table is a verb that becomes a token by accident the day somebody builds it.
 *
 * `staff_end` and `staff_invite`/`staff_tokens`/`staff_resume` are here for the reason brief §3 gives: no
 * employee may promote themselves, and the only spelling of that which survives a new route is the one that
 * refuses by path before any handler runs. Narrowing is deliberately absent — pause and withdraw make a seat
 * smaller, so a holder of `people.act` may do them. That is the *token* axis speaking, and it only speaks when
 * the mode is `shadow` or `enforce`: with `CF_STAFF_GATE=off` the gate returns before reading anything, so those
 * two routes are decided by their door (`formCsrf()` + `boardPage()`, the back-office tier) exactly as the
 * member-suspend routes at `Router.js:205-206` already are. The table below is therefore a statement about what
 * no seat can ever be granted, not about what every seat can.
 */
const OWNER_ONLY = [
  { verb: 'change a role or grant', re: /^\/admin\/users\/\d+\/set-role$/, label: 'Relabel an account' },
  { verb: 'change a role or grant', re: /^\/api\/admin\/users\/\d+\/set-role$/, label: 'Relabel an account' },
  { verb: 'change a role or grant', re: /^\/admin\/staff\/invite$/, label: 'Invite a person into the register' },
  { verb: 'change a role or grant', re: /^\/admin\/staff\/\d+\/tokens$/, label: 'Change a seat\u2019s tokens' },
  { verb: 'change a role or grant', re: /^\/admin\/staff\/\d+\/resume$/, label: 'Resume a paused seat' },
  { verb: 'revoke another staff account', re: /^\/admin\/staff\/\d+\/end$/, label: 'End a seat' },
  { verb: 'release a payout', re: /^\/admin\/payouts\/\d+\/release$/, label: 'Release a payout batch' },
  { verb: 'erase or delete a person\u2019s data', re: /^\/admin\/users\/\d+\/erase$/, label: 'Erase an account\u2019s data' },
];

/**
 * §3.1's table, row by row, translated into the words above.
 *
 * Each bundle is a *starting point* an operator edits, which is what `role_bundle` means in the DDL
 * (`schema.sql:2771-2774`: the bundle "only records what a person was hired to do before an operator edited the
 * list"). Reading the brief's cells literally would grant `people.act` to Support (see the intro), so where a
 * cell cannot be honoured the bundle leaves the word out and `BUNDLE_GAPS` says which — the page prints those
 * sentences instead of pretending the row was reproduced faithfully.
 */
const BUNDLES = {
  moderator: ['listings.read', 'listings.act', 'applications.read', 'applications.act',
    'providers.read', 'providers.act', 'members.read', 'inbox.read', 'inbox.act'],
  support: ['support.read', 'support.act', 'applications.read', 'members.read', 'inbox.read'],
  accounts: ['money.read', 'money.act', 'agencies.read', 'audit.read'],
};

const BUNDLE_GAPS = {
  moderator: 'Refund refusals and tenant-review decisions ride on the same two queues; role changes and bans stay owner actions.',
  support: 'No people.act: suspend, unsuspend and verify share /admin/users with relabel, and this row may not grant suspensions. "Resend OTP" and "unlock a throttle" have no route on this host.',
  accounts: 'Releasing a batch is an owner action (§3.1) and the batch itself is Stage 4, so money.act governs one route today: raising a statement.',
};

const BUNDLE_LABELS = { moderator: 'Moderator', support: 'Support', accounts: 'Accounts' };

class StaffDesks {
  static get TOKENS() { return TOKENS; }
  static get DESKS() { return DESKS; }
  static get BUNDLES() { return BUNDLES; }
  static get OWNER_ONLY() { return OWNER_ONLY; }
  static get BUNDLE_LABELS() { return BUNDLE_LABELS; }
  static get BUNDLE_GAPS() { return BUNDLE_GAPS; }

  /** Every word the vocabulary can hold, both tiers expanded — 24 today, and the page counts them from here. */
  static allWords() {
    const out = [];
    for (const token of TOKENS) for (const tier of ['read', 'act']) out.push(`${token}.${tier}`);
    return out;
  }

  static isKnownToken(word) {
    const [token, tier] = String(word || '').split('.');
    return TOKENS.includes(token) && (tier === 'read' || tier === 'act');
  }

  /**
   * Clean an operator's list into the shape a seat stores: `descope` sorts, dedupes and drops unknown words,
   * and `unknown` is what the caller refuses with. Throwing here would be wrong: the message has to name the
   * word on the page, and the two callers want different verbs (a write refuses, a read of legacy data filters).
   * @param {Array<string>|string|null} input
   * @returns {{tokens: Array<string>, unknown: Array<string>}}
   */
  static descope(input) {
    const raw = Array.isArray(input) ? input : String(input || '').split(/[,\s]+/);
    const seen = new Set();
    const unknown = [];
    for (const item of raw) {
      const word = String(item || '').trim().toLowerCase();
      if (!word) continue;
      if (!StaffDesks.isKnownToken(word)) {
        if (!unknown.includes(word)) unknown.push(word);
        continue;
      }
      seen.add(word);
    }
    return { tokens: Array.from(seen).sort(), unknown };
  }

  /**
   * The tokens a row actually holds, with its bundle's defaults folded in when the caller asks for them.
   *
   * `withBundle` exists for one question — "what would this seat be able to reach if it had been created from
   * that bundle today" — which the register page shows next to the stored list so an edited seat reads as
   * edited rather than as a mystery. It never feeds the gate: the gate reads `permissions` alone, because the
   * bundle is a hiring note and an operator's removal has to be able to stick.
   */
  static tokensFor(row, { withBundle = false } = {}) {
    const stored = StaffDesks.descope(row && row.permissions).tokens;
    if (!withBundle) return stored;
    const bundle = BUNDLES[row && row.role_bundle] || [];
    return Array.from(new Set([...stored, ...bundle])).sort();
  }

  /**
   * Pure list test: does *this seat row* grant this desk? Null answers false, and that is not the gate's rule.
   *
   * The gate's rule is in `StaffRegisterService.seatAccess()`: an account with **no** seat row keeps the
   * standing `Grants` answer, because that is a landlord, an agency manager, or an account predating the
   * register (docs/ops-stage-3-staff-register.md §6), and the permanent account must never acquire a row that
   * could lock it out. Confusing the two would be the one way this stage could strand an operator, so the
   * difference is stated at both ends.
   * @param {object|null} seat a row from `ops.staff_account`
   * @param {string} token @param {'read'|'act'} want
   * @returns {boolean}
   */
  static seatAllows(seat, token, want = 'read') {
    if (!seat) return false;
    // `invited` has no tokens to spend yet — the seat exists because somebody accepted an invite, and an
    // accepted-but-not-started person reaching a queue is the case §3.1's "before an operator edited the list"
    // is about. `ended` and `paused` decide nothing, the second being the brief's "withdrawing a tab takes
    // effect on the next click".
    if (seat.status !== 'active') return false;
    return StaffDesks.tokensFor(seat).includes(`${token}.${want}`);
  }

  /**
   * Which desk does this request belong to? Null for anything that is not a platform desk, and the caller must
   * let a null through untouched — that is the property-team case, and it is the reason the gate can be added
   * to `requireOpsPage()` without changing a single landlord's answer.
   *
   * Longest prefix wins, so `/agencies/statements/raise` reads as `money` while `/agencies/statements` reads as
   * `agencies`. Method decides the tier, with per-path overrides for the POSTs that read.
   * @param {string} path @param {string} [method]
   * @returns {{token: string, want: string, desk: object, ownerOnly: boolean, verb: string}|null}
   */
  static deskForRequest(path, method = 'GET') {
    const clean = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
    const want = ['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase()) ? 'read' : 'act';
    let best = null;
    for (const [token, desk] of Object.entries(DESKS)) {
      for (const entry of desk.paths || []) {
        if (clean !== entry.prefix && !clean.startsWith(`${entry.prefix}/`)) continue;
        if (best && best.prefix.length > entry.prefix.length) continue;
        best = { token, desk, prefix: entry.prefix, want: entry.want || want };
      }
    }
    if (!best) return null;
    const owner = OWNER_ONLY.find((rule) => rule.re.test(clean));
    return {
      token: best.token,
      want: best.want,
      desk: { label: best.desk.label, state: best.desk.state, blurb: best.desk.blurb },
      ownerOnly: Boolean(owner),
      verb: owner ? owner.verb : '',
    };
  }

  /**
   * The account whose seat card this path is, or null.
   *
   * Written as its own function because exactly one shape counts: `/admin/staff/<digits>` and nothing else. The
   * register *list* (`/admin/staff`), its JSON (`/api/admin/staff`) and every write on the same family stay out,
   * because the one desk a seat may see without holding `people.read` is its own row. GET only, and the caller
   * decides that; this answers the question "which seat is this path about".
   *
   * The number is a **seat id** (`ops.staff_account.id`), which is what `detail()` reads and what the register
   * links. It is not the account id, and for every row in the table the two are different numbers — a seat created
   * by accepting an invite gets the next id in that sequence, so a comparison against `user_id` opens nobody's card.
   * @param {string} path @returns {number|null}
   */
  static ownSeatPathId(path) {
    const clean = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
    const hit = /^\/admin\/staff\/(\d+)$/.exec(clean);
    return hit ? Number(hit[1]) : null;
  }

  /** The owner-tier-only words, for a page that has to explain a missing control. */
  static ownerRuleFor(path) {
    const clean = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
    return OWNER_ONLY.find((rule) => rule.re.test(clean)) || null;
  }

  /** Every word in the vocabulary that opens nothing, so the register can mark it rather than hide it. */
  static dormantTokens() {
    return TOKENS.filter((token) => (DESKS[token].paths || []).length === 0)
      .map((token) => ({ token, ...DESKS[token] }));
  }

  /**
   * §3.1's three rows, as the page renders them: a key, a word for the radio, the tokens it starts from, and the
   * sentence about the cell that could not be honoured.
   *
   * One builder rather than two loops, because the register list, the seat page's "what this bundle would have
   * given", and the invite form's radios all print this table, and a bundle described differently in two of them is
   * the drift this file exists to prevent.
   * @returns {Array<{key: string, label: string, tokens: Array<string>, gap: string}>}
   */
  static bundleRows() {
    return Object.entries(BUNDLES).map(([key, tokens]) => ({
      key, label: BUNDLE_LABELS[key] || key, tokens, gap: BUNDLE_GAPS[key] || '',
    }));
  }
}

module.exports = { StaffDesks, TOKENS, DESKS, BUNDLES, OWNER_ONLY, BUNDLE_LABELS, BUNDLE_GAPS };
