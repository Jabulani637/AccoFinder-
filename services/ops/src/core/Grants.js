'use strict';

const { IdentityClient } = require('./IdentityClient');

/**
 * Grants — one spelling of "does this account hold this tier?", for the places that must answer it
 * themselves rather than trusting a route line.
 *
 * Why this exists (#59, roles brief §3 + §9): Operations grew the tier question five times in four files —
 * `core/SessionAuth.js` for the three router doors, `ListingReviewService.#holds`, `ProviderBoardService.mayRead`
 * /`mayDecide`, `ApplicationQueueService.assertAdmin`, `DeskSyncService.assertAdmin`, `AgencyController.assertAdmin`,
 * `SupportService.assertStaff`. The last three read `user.role` alone, which is the mirror this brief says may lag,
 * and worse: it made one word answer two different questions. A member who holds the host desk and was hired as an
 * agent elsewhere, or a reviewer the platform promoted by granting `admin` in `capabilities[]` while the mirror still
 * says `staff`, was refused either way. A member may be seeker, host and provider at once, so one word cannot answer
 * a tier question.
 *
 * What the list can and cannot overrule is `core/IdentityClient.js`'s rule, restated here because it bounds this
 * module's promise: `can_host` and `can_provider` are real columns, so where a payload states one, the column wins
 * and a stale `landlord`/`provider` label opens nothing. `staff` and `admin` have no column — the word *is* the
 * grant, and taking one away is a `set-role` write that moves the word too. `Grants` does not pretend otherwise; it
 * makes every door on this host ask the same question in the same order, and lets an operator change the vocabulary
 * (CF_OPS_BOARD_CAPABILITIES, CF_OPS_ADMIN_CAPABILITIES) without a code change.
 *
 * The order is fixed here and nowhere else: **the grant list decides when the payload states one** — including
 * stating none, which is what a revocation looks like; see `Grants.states`; the role word stands in only for a
 * payload that states neither (an account service predating the tokens). Since #59 the three router doors in
 * `core/SessionAuth.js` are three calls to this module, so a route line and the service check that re-runs it
 * cannot drift into meaning different things. `IdentityClient.capabilities()` is what normalises the payload — it
 * folds `capabilities[]`, the two columns and the word into one list — so this module never re-implements that
 * reading, only the comparison against a configured vocabulary.
 *
 * `config` is optional everywhere because these services are constructed with a partial config in tests and in the
 * composition root alike; the fallbacks are the shipped defaults in `core/Config.js`, not a second policy.
 */
const DEFAULTS = {
  ops: { capabilities: ['host', 'ops', 'staff', 'admin'], roles: ['landlord', 'manager', 'housekeeper', 'admin', 'agency'] },
  board: { capabilities: ['staff', 'admin'], roles: ['staff', 'admin'] },
  admin: { capabilities: ['admin'], roles: ['admin'] },
};

class Grants {
  /**
   * Does this payload speak about grants at all?
   *
   * It is a different question from "is the list non-empty", and the difference is the hole brief §11.4 describes:
   * an account whose `capabilities` array came back **empty** because the platform withdrew the desk — while
   * `account.users.role` still carries the old word, because the mirror is only rewritten where a decision bothers
   * to rewrite it. Reading "empty list" as "nothing said" would hand that account its door back from the label.
   * A session card from `IdentityClient.sessionUser()` always states, which is why the derived word arms still work:
   * the fold turns `role landlord` into the token `host` only for a payload that said nothing about that desk.
   * @param {object} user @returns {boolean}
   */
  static states(user) {
    return Array.isArray(user.capabilities)
      || user.can_host !== undefined
      || user.can_provider !== undefined;
  }

  /**
   * The primitive: is any token this account holds in the vocabulary the door is asking about?
   * @param {object|null} user the identity payload (a session card, a directory row, either shape)
   * @param {string[]|null} capabilities the grant tokens that open this door
   * @param {string[]|null} roles the role words allowed as a fallback for a payload with no list
   * @returns {boolean}
   */
  static holds(user, capabilities, roles) {
    if (!user) return false;
    // Where the payload states grants, the grants answer and nothing else does — an operator who empties
    // CF_OPS_ADMIN_CAPABILITIES has closed the door, and falling back to the word would reopen it by accident.
    if (Grants.states(user)) {
      const caps = IdentityClient.capabilities(user);
      return caps.some((cap) => (capabilities || []).includes(cap));
    }
    return (roles || []).includes(String(user.role || ''));
  }

  /** Same question, spelled against this deployment's config for one of the three known doors. */
  static desk(user, config) { return Grants.#tier(user, config, 'ops'); }
  static board(user, config) { return Grants.#tier(user, config, 'board'); }
  static administrator(user, config) { return Grants.#tier(user, config, 'admin'); }

  /**
   * Does this account hold the host desk — properties of its own — whatever the mirror calls it?
   *
   * Used for copy, not for authority: a page that says "you do not own a property yet" is wrong advice for a member
   * whose word is `provider` and whose cottage is in `org.properties` under another spelling, and it is wrong in the
   * other direction for a revoked host whose label survived the decision. No permission reads this.
   * @param {object|null} user @returns {boolean}
   */
  static hostDesk(user) {
    if (!user) return false;
    return IdentityClient.capabilities(user).includes('host');
  }

  static #tier(user, config, key) {
    const shape = DEFAULTS[key];
    const prefix = { ops: 'ops', board: 'backOffice', admin: 'admin' }[key];
    return Grants.holds(
      user,
      (config && config[`${prefix}Capabilities`]) || shape.capabilities,
      (config && config[`${prefix}Roles`]) || shape.roles,
    );
  }
}

module.exports = { Grants, DEFAULTS };
