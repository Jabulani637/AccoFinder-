'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * StatementService — the desk's month split and the invoice that settles it.
 *
 * One statement is one property, one month, one active mandate:
 *
 *   desk receipts − refunds = gross
 *   gross × mandate fee %   = commission   (what the operator earned)
 *
 * Who receives that commission depends on the model, and the payment instrument follows:
 *
 *   • AccoFinder Hosting (the platform's own agency): the whole commission is platform
 *     revenue, collected with a `hosting_fee` charge (fee policy `none`, no payout).
 *   • A third-party agency: the commission is billed with an `invoice` charge that names the
 *     agency owner as `provider_user_id`. payments carves its own platform percentage out of
 *     an invoice and pays the provider the rest, so the split shown here (platform cut /
 *     agency net) is the split payments will execute when the landlord pays.
 *
 * Online rent is shown read-through only. It was settled by payments, which already applied
 * the platform fee at that point (docs/rent-payments-brief.md §5); commissioning it again here
 * would bill the same rand twice.
 */
class StatementService {
  constructor({ statements, payments, logger }) {
    this.statements = statements;
    this.payments = payments;
    this.logger = logger;
  }

  // ---------------------------------------------------------------- helpers

  static cents(value) {
    return Math.round(Number(value || 0) * 100);
  }

  static money(cents) {
    return (Math.round(cents) / 100).toFixed(2);
  }

  static monthRange(month) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ''));
    if (!m) return null;
    const year = Number(m[1]);
    if (year < 2000 || year > 2100) return null;
    const monthIndex = Number(m[2]);
    const last = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
    return {
      month: `${m[1]}-${m[2]}`,
      start: `${m[1]}-${m[2]}-01`,
      end: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}`,
    };
  }

  static currentMonth() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  /** The property this request may speak about, or 404 — never a property outside scope. */
  propertyFor(scope, requestedId) {
    const id = Number.parseInt(String(requestedId || (scope.property && scope.property.id) || ''), 10) || 0;
    const property = (scope.properties || []).find((p) => Number(p.id) === id);
    if (!property) throw HttpError.notFound('property');
    return property;
  }

  static split(mandate, revenue, platformPct) {
    const receiptsCents = StatementService.cents(revenue && revenue.receipts_zar);
    const refundsCents = StatementService.cents(revenue && revenue.refunds_zar);
    const grossCents = Math.max(receiptsCents - refundsCents, 0);
    const feePct = Number(mandate.fee_pct);
    const commissionCents = Math.round((grossCents * feePct) / 100);
    const platformCutCents = mandate.is_platform
      ? commissionCents
      : Math.round((commissionCents * Number(platformPct || 0)) / 100);
    return {
      bookings: Number((revenue && revenue.bookings) || 0),
      receiptsCents,
      refundsCents,
      grossCents,
      feePct,
      commissionCents,
      platformPct: mandate.is_platform ? null : Number(platformPct || 0),
      platformCutCents,
      agencyNetCents: commissionCents - platformCutCents,
      landlordNetCents: grossCents - commissionCents,
    };
  }

  static display(split) {
    const money = StatementService.money;
    return {
      bookings: split.bookings,
      receipts: money(split.receiptsCents),
      refunds: money(split.refundsCents),
      gross: money(split.grossCents),
      fee_pct: split.feePct,
      commission: money(split.commissionCents),
      platform_pct: split.platformPct,
      platform_cut: money(split.platformCutCents),
      agency_net: money(split.agencyNetCents),
      landlord_net: money(split.landlordNetCents),
    };
  }

  async #platformPct(mandate) {
    return mandate.is_platform ? null : this.payments.platformFeePct();
  }

  async #splitFor(mandate, property, range) {
    const [revenue, listingIds] = await Promise.all([
      this.statements.revenue(property.id, range.start, range.end),
      this.statements.listingIds(property.id),
    ]);
    const platformPct = await this.#platformPct(mandate);
    const split = StatementService.split(mandate, revenue, platformPct);
    const online = await this.payments.onlineRent({ listingIds, from: range.start, to: range.end });
    return { split, online };
  }

  async #mandateView(mandate) {
    return {
      id: Number(mandate.id),
      agency_id: Number(mandate.agency_id),
      agency_name: mandate.agency_name,
      is_platform: !!mandate.is_platform,
      owner_user_id: mandate.owner_user_id,
      landlord_id: Number(mandate.landlord_id),
      fee_pct: Number(mandate.fee_pct),
      scope: mandate.scope,
      decided_at: mandate.decided_at || mandate.created_at,
    };
  }

  // ---------------------------------------------------------------- reads

  async preview(scope, { propertyId = null, month = null } = {}) {
    if (!['owner', 'agency'].includes(scope.kind)) {
      throw HttpError.forbidden('Commission statements are for the property owner and the operator');
    }
    const property = this.propertyFor(scope, propertyId);
    const range = StatementService.monthRange(month || StatementService.currentMonth());
    if (!range) throw HttpError.badRequest('invalid_month', 'Choose a month like 2026-11');

    const mandate = await this.statements.activeMandate(property.id);
    const base = {
      property,
      range,
      mandate: mandate ? await this.#mandateView(mandate) : null,
      canRaise: false,
      split: null,
      online: null,
      statement: null,
      charge: null,
    };
    if (!mandate) return base;

    const { split, online } = await this.#splitFor(mandate, property, range);
    const existing = await this.statements.statementForPeriod(mandate.id, range.start);
    const statement = existing ? await this.#statementView(existing) : null;
    return {
      ...base,
      split: StatementService.display(split),
      online,
      statement,
      charge: statement ? await this.payments.charge(statement.charge_id) : null,
      canRaise: scope.kind === 'owner' && !statement && split.commissionCents >= 100,
    };
  }

  async history(scope, propertyId = null) {
    const property = this.propertyFor(scope, propertyId);
    const rows = await this.statements.statementsForProperty(property.id);
    const out = [];
    for (const row of rows) {
      out.push({
        ...(await this.#statementView(row)),
        charge: row.charge_id ? await this.payments.charge(row.charge_id) : null,
      });
    }
    return { property, statements: out };
  }

  async #statementView(row) {
    return {
      id: Number(row.id),
      period_start: row.period_start,
      period_end: row.period_end,
      gross_zar: StatementService.money(StatementService.cents(row.gross_zar)),
      commission_zar: StatementService.money(StatementService.cents(row.commission_zar)),
      platform_cut_zar: StatementService.money(StatementService.cents(row.platform_cut_zar)),
      agency_net_zar: StatementService.money(StatementService.cents(row.agency_net_zar)),
      landlord_net_zar: StatementService.money(StatementService.cents(row.landlord_net_zar)),
      online_zar: StatementService.money(StatementService.cents(row.online_zar)),
      fee_pct: Number(row.fee_pct),
      charge_id: row.charge_id === null || row.charge_id === undefined ? null : Number(row.charge_id),
      charge_kind: row.charge_kind,
      raised_at: row.raised_at,
      agency_name: row.agency_name || null,
      is_platform: row.is_platform === undefined ? null : !!row.is_platform,
    };
  }

  // ---------------------------------------------------------------- write

  async raise(scope, form = {}) {
    if (scope.kind !== 'owner') {
      throw HttpError.forbidden('Only the property owner settles the commission invoice');
    }
    const property = this.propertyFor(scope, form.property_id);
    const range = StatementService.monthRange(form.month);
    if (!range) throw HttpError.badRequest('invalid_month', 'Choose a month like 2026-11');
    if (range.month > StatementService.currentMonth()) {
      throw HttpError.badRequest('invalid_month', 'That month has not started yet');
    }

    const mandate = await this.statements.activeMandate(property.id);
    if (!mandate) {
      throw HttpError.badRequest('no_operator', `${property.name} has no active operator to pay`);
    }
    const existing = await this.statements.statementForPeriod(mandate.id, range.start);
    if (existing) {
      throw HttpError.conflict('statement_exists', `An invoice for ${range.month} has already been raised`);
    }

    const { split, online } = await this.#splitFor(mandate, property, range);
    if (split.commissionCents < 100) {
      throw HttpError.badRequest(
        'nothing_to_invoice',
        `There is no commission over R 1.00 on ${property.name}'s desk receipts for ${range.month}`,
      );
    }
    if (!mandate.is_platform && !mandate.owner_user_id) {
      throw HttpError.badRequest('agency_no_payee', `${mandate.agency_name} has no owner account to pay`);
    }

    const kind = mandate.is_platform ? 'hosting_fee' : 'invoice';
    const metadata = {
      statement_key: `stmt-${mandate.id}-${range.start}`,
      property_id: String(property.id),
      agency_id: String(mandate.agency_id),
      period: range.month,
      note: `${mandate.agency_name} commission on desk receipts, ${range.month}`,
    };
    if (kind === 'invoice') metadata.provider_user_id = Number(mandate.owner_user_id);

    const response = await this.payments.createCharge({
      user_id: Number(mandate.landlord_id),
      kind,
      amount_zar: StatementService.money(split.commissionCents),
      metadata,
      initiate: true,
    });
    if (response.status >= 400 || !response.data || !response.data.charge) {
      const message = (response.data && response.data.error && response.data.error.message)
        || `payments replied ${response.status}`;
      throw HttpError.badRequest('invoice_failed', `Could not raise the invoice: ${message}`);
    }

    const chargeId = Number(response.data.charge.id);
    const row = await this.statements.insertStatement({
      mandateId: Number(mandate.id),
      propertyId: Number(property.id),
      agencyId: Number(mandate.agency_id),
      periodStart: range.start,
      periodEnd: range.end,
      receipts: StatementService.money(split.receiptsCents),
      refunds: StatementService.money(split.refundsCents),
      gross: StatementService.money(split.grossCents),
      feePct: split.feePct,
      commission: StatementService.money(split.commissionCents),
      platformPct: split.platformPct,
      platformCut: StatementService.money(split.platformCutCents),
      agencyNet: StatementService.money(split.agencyNetCents),
      landlordNet: StatementService.money(split.landlordNetCents),
      online: StatementService.money(StatementService.cents(online && online.total)),
      chargeId,
      chargeKind: kind,
      raisedBy: Number(scope.userId),
    });

    this.logger.info(
      `statement raised property=${property.id} agency=${mandate.agency_id} period=${range.month} `
      + `commission=${StatementService.money(split.commissionCents)} charge=${chargeId} kind=${kind}`,
    );
    return {
      statement: await this.#statementView({ ...row, agency_name: mandate.agency_name }),
      charge: response.data.charge,
      checkout_url: response.data.checkout_url || null,
    };
  }
}

module.exports = { StatementService };
