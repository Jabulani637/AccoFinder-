'use strict';

const Controller = require('./Controller');
const CompareService = require('../services/CompareService');
const RoleGate = require('../middleware/RoleGate');

/**
 * CompareController — the seeker's own shortlist, ranked on what AccoFinder can prove (§5).
 *
 * One page, one read, no writes. The units are the ones the seeker saved; the destination is the one
 * they typed; the score is `Compare`'s arithmetic over the four signals the rows answer, with the
 * weights printed beside it and the three signals no table holds named on the page as absences.
 *
 * The route sits behind `requireUser` and nothing stricter: a comparison of saved places is a lookup of
 * the seeker's own bookmarks, the same as `/applications` and `/profile`, and an unverified account can
 * still save a place. `DemandService.canTrack` is the rule that decides whether a bookmark list exists
 * at all, and it is applied in the service — a suspended account gets an empty page, not somebody
 * else's list.
 */
class CompareController extends Controller {
  /** @param {{template, config, urls, logger?, compareService}} deps */
  constructor(deps) {
    super(deps);
    this.compare = deps.compareService;
  }

  /**
   * `GET /compare` — optionally `?to_lat=&to_lng=&to_label=`, which is the destination the trips are
   * measured to. Choosing a place is a form GET to this same page, so the URL a seeker shares is the
   * page they saw: same four units, same destination, same numbers.
   */
  async index(req, res) {
    const user = RoleGate.requireUser(req.user);
    const destination = CompareService.destination(req.query || {});
    const page = await this.compare.forUser(user, { destination });

    return this.render(req, res, 'compare', {
      title: 'Compare your saved places — AccoFinder',
      description: 'Rank the places you saved on what could be measured about each one: the rent, how '
        + 'soon you could move in, how fast this accommodation provider answers, and the trip to the place you chose.',
      activeNav: 'compare',
      page,
      destination,
      loginUrl: this.config.loginUrl('/compare'),
      scripts: ['compare.js'],
    });
  }
}

module.exports = CompareController;
