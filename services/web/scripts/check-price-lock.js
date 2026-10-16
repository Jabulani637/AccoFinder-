'use strict';
/**
 * check-price-lock.js — §6's frozen price, written into the real table and then un-written.
 *
 * `test/promo-price.test.js` pins the statement text and the model's reading of it against stubs. Five
 * questions can only be answered by Postgres, and they are the reason this script exists:
 *
 *  1. Does the CHECK in *this database* accept `'promotion'`? `db/schema.sql` drops and re-adds that
 *     constraint rather than writing it inline, so a box whose schema apply predates §3's discount still
 *     carries `CHECK (price_source IN ('listed','offer'))` — and every discounted Apply would die with
 *     23514 while every page in the build still renders. That is the failure an offline test cannot see.
 *  2. Does `price_locked_at` follow the quote rather than the clock? The `CASE WHEN $9::numeric IS NULL`
 *     inside the INSERT is the only place the two are tied together, and a quote of `NULL` (a POA unit)
 *     must leave the stamp `NULL` too — a lock with a date on it would claim a price was frozen when
 *     nothing was.
 *  3. Does `INSERT ... RETURNING` come back carrying all four columns, so `Application.fromRow` reads the
 *     figure the seeker was shown instead of falling back to the listing?
 *  4. Does the duplicate guard still translate to `null` now that the statement writes eleven columns? A
 *     23505 that escaped as an error would answer a second Apply with a 500 instead of "you have already
 *     applied for this listing".
 *  5. Does the role web actually connects as hold INSERT on the table? The re-grant in `tools/db-apply.js`
 *     says it should; this prints what is really there.
 *
 * It writes, and it leaves nothing behind: every statement runs inside one transaction on one client, and
 * that transaction is rolled back whatever happened inside it. The row count is re-read after the rollback
 * and compared with the count before, so a leftover is a failed check rather than a surprise next week.
 * The two probes that are *meant* to raise run under savepoints, because in Postgres one raised constraint
 * aborts the whole transaction and would silence every check after it.
 *
 *     node scripts/check-price-lock.js [--listing=7]
 */
const path = require('node:path');

const Config = require('../src/core/Config');
const Db = require('../src/core/Db');
const Application = require('../src/models/Application');
const ApplicationRepository = require('../src/repositories/ApplicationRepository');

const argv = process.argv.slice(2);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

const noise = [];
const logger = {
  error: (msg, meta) => noise.push(['error', msg, meta]),
  warn: (msg, meta) => noise.push(['warn', msg, meta]),
  info: () => {}, debug: () => {}, child: () => logger,
};

let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
};
const note = (label, detail = '') => console.log(`  ·    ${label}${detail ? ` — ${detail}` : ''}`);

async function main() {
  const config = new Config(process.env, path.join(__dirname, '..'));
  const db = new Db({ dbConfig: config.db, logger });
  console.log(`\nfrozen price — ${config.db.host}:${config.db.port}/${config.db.database} as ${config.db.user}\n`);

  const before = await db.one('SELECT count(*)::int AS n FROM applications.application');
  const client = await db.pool.connect();
  // One client and not the pool: a transaction lives and dies on a connection, and a pooled query would be
  // handed a different session and rolled back by nobody.
  const repo = new ApplicationRepository({ db: {
    async one(sql, params) { const r = await client.query(sql, params); return r.rows.length ? r.rows[0] : null; },
  } });

  try {
    await client.query('BEGIN');

    // ============================================================ 1. the columns and the live constraint
    const cols = await db.all(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = 'applications' AND table_name = 'application'
          AND column_name IN ('quoted_rent_zar','agreed_rent_zar','price_source','price_locked_at')`,
    );
    const have = new Set(cols.map((c) => c.name));
    check('the four price columns exist here',
      ['quoted_rent_zar', 'agreed_rent_zar', 'price_source', 'price_locked_at'].every((n) => have.has(n)),
      [...have].sort().join(', ') || 'db/schema.sql §6 never applied to this database');

    const lockCol = await db.one(
      `SELECT column_default AS d FROM information_schema.columns
        WHERE table_schema='applications' AND table_name='application' AND column_name='price_locked_at'`,
    );
    check('the stamp has no server-side default',
      Boolean(lockCol) && !lockCol.d,
      lockCol ? (lockCol.d ? `defaults to ${lockCol.d}` : 'nothing but the insert\'s own CASE decides it')
        : 'the column is missing, so the check above is the real finding');

    const constraint = await db.one(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'applications.application'::regclass
          AND conname = 'application_price_source_check'`,
    );
    const def = String(constraint ? constraint.def : '');
    check('the CHECK names all three sources',
      /'listed'/.test(def) && /'offer'/.test(def) && /'promotion'/.test(def),
      def || 'no such constraint in this database');

    // ===================================================== 2. two pairs with no application on them
    const listings = opt('listing')
      ? [{ id: Number(opt('listing')) }]
      : await db.all(`SELECT id FROM listings.listing WHERE status = 'live' ORDER BY id LIMIT 5`);
    const seekers = await db.all(`SELECT id FROM account.users WHERE role = 'seeker' ORDER BY id LIMIT 5`);
    const pairs = [];
    for (const l of listings) {
      for (const u of seekers) {
        if (pairs.length >= 2) break;
        const held = await db.one(
          `SELECT count(*)::int AS n FROM applications.application WHERE listing_id = $1 AND applicant_id = $2`,
          [l.id, u.id],
        );
        if (held && held.n === 0) pairs.push({ listingId: Number(l.id), applicantId: Number(u.id) });
      }
      if (pairs.length >= 2) break;
    }
    check('two clean (listing, seeker) pairs to write on',
      pairs.length >= 2,
      pairs.map((p) => `listing ${p.listingId} / seeker ${p.applicantId}`).join(', ')
        || 'pass --listing= for a live one; nothing below could be proved');

    if (pairs.length >= 2) {
      // ================================================== 3. the discounted Apply, as the row actually lands
      const asked = await repo.insertIfAbsent({
        listingId: pairs[0].listingId, applicantId: pairs[0].applicantId,
        message: 'Written by scripts/check-price-lock.js, and rolled back.',
        moveInDate: null, occupants: 1, monthlyIncome: null, employment: '',
        disclosureToken: '', quotedRentZar: 6000, priceSource: 'promotion',
      });
      check('a discounted Apply is accepted by this database',
        Boolean(asked && asked.price_source === 'promotion'),
        asked ? `price_source = ${asked.price_source}`
          : 'the repository answered null, which is a duplicate guard rather than a CHECK');
      check('the row comes back carrying its own price',
        Boolean(asked) && String(asked.quoted_rent_zar) === '6000.00',
        `quoted_rent_zar = ${asked && asked.quoted_rent_zar}`);
      check('the quote stamped the lock',
        Boolean(asked && asked.price_locked_at instanceof Date),
        asked && asked.price_locked_at ? asked.price_locked_at.toISOString() : 'NULL — the CASE did not fire');

      const model = Application.fromRow(asked, {
        listing: { id: pairs[0].listingId, title: 'Probe', city: 'Cape Town', rent_zar: '6500.00', period: 'month' },
      });
      check('web reads the frozen figure and not the listing',
        model.appliedRent === 'R6 000'
        && model.priceSourceLabel === 'a discount that was running when you applied',
        `${model.appliedRentLabel} — ${model.priceSourceLabel}`);

      // ================================================== 4. a POA quote freezes nothing
      const poa = await repo.insertIfAbsent({
        listingId: pairs[1].listingId, applicantId: pairs[1].applicantId,
        message: 'Written by scripts/check-price-lock.js, and rolled back.',
        moveInDate: null, occupants: 1, monthlyIncome: null, employment: '',
        disclosureToken: '', quotedRentZar: null, priceSource: 'listed',
      });
      check('a unit with no rent quotes nothing',
        Boolean(poa) && poa.quoted_rent_zar === null, `quoted_rent_zar = ${poa && poa.quoted_rent_zar}`);
      check('and nothing was locked',
        Boolean(poa) && poa.price_locked_at === null,
        poa && poa.price_locked_at ? `stamped ${poa.price_locked_at.toISOString()}` : 'NULL, which is the truth');

      // ================================= 5. the two refusals, each inside its own savepoint
      await client.query('SAVEPOINT duplicate');
      const dup = await repo.insertIfAbsent({
        listingId: pairs[0].listingId, applicantId: pairs[0].applicantId,
        message: 'second try', moveInDate: null, occupants: 1, monthlyIncome: null, employment: '',
        quotedRentZar: 6000, priceSource: 'promotion',
      }).then((v) => ({ value: v }), (err) => ({ error: err }));
      check('a second Apply to the same place answers null, not an error',
        !dup.error && dup.value === null,
        dup.error ? `${dup.error.code}: ${String(dup.error.message).split('\n')[0]}`
          : 'the UNIQUE guard still holds with eleven columns');
      await client.query('ROLLBACK TO SAVEPOINT duplicate');

      await client.query('SAVEPOINT bogus');
      const bogus = await client.query(
        `INSERT INTO applications.application (listing_id, applicant_id, message, price_source)
         VALUES ($1, $2, 'constraint probe', 'nonsense') RETURNING id`,
        [pairs[0].listingId, 999999999],
      ).then((r) => ({ row: r.rows[0] }), (err) => ({ error: err }));
      check('a source word the schema does not know is refused by the server',
        Boolean(bogus.error && bogus.error.code === '23514'),
        bogus.error ? `${bogus.error.code} — ${String(bogus.error.message).split('\n')[0]}`
          : 'the row was accepted, so this database has no CHECK protecting the column');
      if (bogus.error && bogus.error.code === '23503') {
        note('how to read that', '23503 is the foreign key on applicant_id, and a CHECK violation fires '
          + 'before a foreign key trigger: reaching the key means there was no CHECK to fail');
      }
      check('the repository would not have sent that word either',
        !ApplicationRepository.PRICE_SOURCES.has('nonsense'),
        `PRICE_SOURCES = ${[...ApplicationRepository.PRICE_SOURCES].join(', ')}`);
      await client.query('ROLLBACK TO SAVEPOINT bogus');
    }

    // ============================================================ 6. what this role may do
    const privs = (await db.all(
      `SELECT privilege_type AS p FROM information_schema.table_privileges
        WHERE grantee = current_user AND table_schema='applications' AND table_name='application'`,
    )).map((r) => r.p);
    check('the role web runs as can file an application',
      privs.includes('INSERT') && privs.includes('SELECT'),
      `granted: ${privs.sort().join(', ') || 'nothing'}`);
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch (err) {
      check('the transaction rolled back', false, err.message);
    }
    client.release();
    const after = await db.one('SELECT count(*)::int AS n FROM applications.application');
    check('nothing was left behind',
      after.n === before.n, `${before.n} row(s) before, ${after.n} after`);
    if (failures) for (const line of noise) console.log('  db log:', JSON.stringify(line));
  }
  return finish(db);
}

async function finish(db) {
  await db.close().catch(() => {});
  console.log(`\n${failures ? `FAILED: ${failures} check(s)` : 'all checks passed'}\n`);
  return process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.log(`\nFAILED to run: ${err.message}`);
  for (const line of noise) console.log('  db log:', JSON.stringify(line));
  process.exit(1);
});
