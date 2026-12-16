'use strict';

/**
 * JobController — GET /jobs (+ ?state=open|active|done), GET /jobs/:id and the three
 * provider transitions from docs/CONTRACTS.md §4. Pages render HTML, the transitions
 * are JSON APIs behind the X-Requested-With guard and answer with the fresh job row
 * so the page can re-render its action bar without a second request.
 */
class JobController {
  constructor({ jobs }) {
    this.jobs = jobs;
    this.page = this.page.bind(this);
    this.detail = this.detail.bind(this);
    this.apiList = this.apiList.bind(this);
    this.apiDetail = this.apiDetail.bind(this);
    this.accept = this.accept.bind(this);
    this.complete = this.complete.bind(this);
    this.decline = this.decline.bind(this);
  }

  /** GET /jobs?state=open|active|done|returned|invitations */
  async page(req, res, next) {
    try {
      const list = await this.jobs.list(req.user, req.query.state);
      res.render('jobs', {
        title: 'My jobs',
        state: list.state,
        // The invitations lane carries agreements instead of jobs, and only one of the two is ever
        // populated: the tab strip stays one component, and each lane renders its own row shape.
        jobs: list.jobs || [],
        contracts: list.contracts || [],
        counts: list.counts,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /jobs/:id */
  async detail(req, res, next) {
    try {
      const { job, history, chatUrl, evidence, money } = await this.jobs.detail(req.user, req.params.id);
      res.render('job-detail', {
        title: `Job #${job.id} · ${job.title}`,
        job,
        history,
        chatUrl,
        evidence,
        // The money block reads its own `state`, so the page needs no second source of truth about it.
        money,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/jobs?state= */
  async apiList(req, res, next) {
    try {
      const list = await this.jobs.list(req.user, req.query.state);
      res.json({
        state: list.state, counts: list.counts,
        jobs: list.jobs || [], contracts: list.contracts || [],
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/jobs/:id */
  async apiDetail(req, res, next) {
    try {
      res.json(await this.jobs.detail(req.user, req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/jobs/:id/accept {quote_zar?, scheduled_for?, note?} assigned → in_progress */
  async accept(req, res, next) {
    try {
      const job = await this.jobs.accept(req.user, req.params.id, req.body);
      res.json({ ok: true, job, redirect: `/jobs/${req.params.id}` });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/jobs/:id/complete {completion_notes} in_progress → completed */
  async complete(req, res, next) {
    try {
      const job = await this.jobs.complete(req.user, req.params.id, req.body);
      res.json({ ok: true, job, message: 'Marked complete — waiting for the landlord to confirm and rate.' });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/jobs/:id/decline-assignment {reason} assigned → approved */
  async decline(req, res, next) {
    try {
      const job = await this.jobs.declineAssignment(req.user, req.params.id, req.body);
      res.json({ ok: true, job, redirect: '/jobs?state=open', message: 'Handed back to the landlord.' });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { JobController };
