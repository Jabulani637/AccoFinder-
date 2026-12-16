'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * FinanceController — the daily cash-up sheet and the monthly management report.
 * Both are owner/manager surfaces; a housekeeper is refused like the front desk.
 */
class FinanceController {
  constructor({ finance }) {
    this.finance = finance;
  }

  assertFinance(scope) {
    if (scope.isHousekeeper) throw HttpError.forbidden('Cash-up and reports are for the owner and managers');
  }

  renderCashup = async (req, res, { status = 200, error = null, form = {} } = {}) => {
    this.assertFinance(req.scope);
    const data = await this.finance.cashup(req.scope, req.query.date);
    return res.status(status).render('cashup', {
      title: 'Cash-up',
      user: req.user,
      scope: req.scope,
      ...data,
      error,
      form,
      active: 'cashup',
    });
  };

  cashupPage = async (req, res) => this.renderCashup(req, res);

  saveCashup = async (req, res) => {
    this.assertFinance(req.scope);
    try {
      const row = await this.finance.saveCashup(req.scope, req.body, req.user.id);
      const d = row.on_date;
      const day = d instanceof Date
        ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        : String(d).slice(0, 10);
      return res.redirect(303, `/cashup?date=${day}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderCashup(req, res, { status: err.status, error: err.message, form: req.body });
      }
      throw err;
    }
  };

  report = async (req, res) => {
    this.assertFinance(req.scope);
    const data = await this.finance.report(req.scope, req.query.month);
    return res.render('reports', {
      title: 'Monthly report',
      user: req.user,
      scope: req.scope,
      ...data,
      active: 'reports',
    });
  };

  apiReport = async (req, res) => {
    this.assertFinance(req.scope);
    res.json(await this.finance.report(req.scope, req.query.month));
  };
}

module.exports = { FinanceController };
