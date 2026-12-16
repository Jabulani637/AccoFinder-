'use strict';

/**
 * CategoryRepo — the trade names a provider application is written in (brief §6).
 *
 * A provider picks `trades` and a host picks `services` from the fourteen seeded
 * `maintenance.service_category` rows, and those ids are what `role_application.answers` stores. Shown to a
 * reviewer as "#2, #9" they are useless: the decision is about whether this person really does electrical and
 * gas work, not whether they can read a key.
 *
 * provider owns that table (docs/CONTRACTS.md §8.2), so the purist read is an HTTP call to it — which is what
 * the mart does for its picker (`services/web/src/services/RoleApplicationService.js:59-77`). This portal takes
 * the other option, and it takes it for two reasons that are already true here: ops joins another service's
 * schema for the same kind of static context every time it books a room (`AgencyRepo.js:161` joins
 * `listings.property`), and these are seed rows that do not change under a page. Note that ops does now have a
 * provider peer (`core/ProviderClient.js`, brief §6) — but only for the one call that has to be a write, so the
 * read stays here rather than becoming a second HTTP round trip on every queue page.
 *
 * SELECT only, and the caller degrades to bare ids if this ever fails, because a queue that cannot name a trade
 * is still a queue.
 */
class CategoryRepo {
  constructor({ db }) {
    this.db = db;
  }

  /** @returns {Promise<Array<{id:number, slug:string, name:string}>>} */
  categories() {
    return this.db.all('SELECT id, slug, name FROM maintenance.service_category ORDER BY id');
  }
}

module.exports = { CategoryRepo };
