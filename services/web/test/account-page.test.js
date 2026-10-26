'use strict';

/**
 * Hi-fi 15 — the account page, and the rule it is built on: a panel may only appear when
 * something on this platform would put a row in it.
 *
 * `15-account.png` draws six entries in the left rail, a "Re-apply" button on the history rows,
 * a "Student" chip beside the name, and a search box. Four of those six entries have no table and
 * no route behind them — no card or bank detail is stored (a charge is paid through a one-time
 * link the payments service issues), no service takes a document upload, and there is no separate
 * settings page — so they are rendered as shut entries that say why, not as links to a 404. Same
 * reasoning for "Re-apply": `db/schema.sql` puts `UNIQUE (listing_id, applicant_id)` on the
 * applications table, so a second application to a place a member already applied for is refused
 * by the database, and the button would only ever produce a 409.
 *
 * The search box is the one the mock shows empty. Here it is a GET on /profile that filters the
 * rows the page already has (`ProfileController.matchApplications`), because a decorative input on
 * a page whose controller reads no query parameter is the kind of thing a member notices the first
 * time they use it.
 *
 * No Postgres and no HTTP, in keeping with this service's tests: the view and the filter are the
 * two things that changed, and both are checkable from the files they are made of.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const UrlBuilder = require('../src/core/UrlBuilder');
const Template = require('../src/core/Template');
const Application = require('../src/models/Application');
const Profile = require('../src/models/Profile');
const TenantProfile = require('../src/models/TenantProfile');
const ProfileController = require('../src/controllers/ProfileController');

const config = new Config({
  CF_ENV: 'development',
  CF_PUBLIC_URL: 'http://accofinder.test',
  CF_PORTAL: 'http://portal.accofinder.test',
  CF_PAY_URL: 'http://pay.accofinder.test',
  CF_NOTIFY_PUBLIC: 'http://notify.accofinder.test',
});
const urls = new UrlBuilder({ config });
const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });

const memberRow = {
  id: 7, email: 'demo@example.test', phone: '0721234567', full_name: 'Demo Nkosi',
  role: 'seeker', is_verified: true, created_at: '2026-01-04T08:00:00Z',
};
const member = new Profile({
  user: memberRow,
  profile: { city: 'Cape Town', about: 'Two streets away, quiet.', updated_at: '2026-10-02T08:00:00Z' },
});

/**
 * A row as `applications` stores it, with the listing the page joins in. `Application` builds that
 * listing into a real `Listing`, so the two labels the row can print — `appliedRentLabel` and the
 * listing's own `priceLabel` — are the platform's, not fixtures of this test.
 */
const application = (id, status, over = {}) => Application.fromRow({
  id, listing_id: id, applicant_id: 7, status,
  quoted_rent_zar: over.quotedRentZar ?? null,
  message: 'I work two streets away and would like the place.',
  move_in_date: '2026-11-01', occupants: 2, monthly_income: '18000.00',
  created_at: '2026-10-01T09:00:00Z',
}, {
  listing: {
    id, title: over.title || 'Bright flat in Woodstock', city: over.city || 'Cape Town',
    rent_zar: over.rentZar || '6500.00', period: 'month', status: 'live',
  },
});

/** The page as the controller renders it, with the identity service answering or not. */
const render = (over = {}) => template.renderView('profile', Template.locals({
  urls, user: { id: 7, role: 'seeker' }, currentUrl: 'http://accofinder.test/profile',
  profile: member, values: member.formValues(), editable: true,
  tenant: null, identityEditable: false,
  sections: TenantProfile.sections(), refereeFields: TenantProfile.refereeFields,
  applications: [], errors: {}, searchQuery: '',
  ...over,
}));

const liveEntries = (html) => [...html.matchAll(/<a class="cf-acct-nav-item[^"]*" href="([^"]*)"/g)].map((m) => m[1]);
const shutEntries = (html) => [...html.matchAll(/<button[^>]*class="cf-acct-nav-item is-off"[\s\S]*?<\/button>/g)].map((m) => m[0]);
/** The history rows, split on the markup that opens one, so each test reads its own row. */
const histRows = (html) => html.split('<article class="cf-hist-row"').slice(1).map((part, i, all) => (i + 1 < all.length ? part.slice(0, part.indexOf('<article class="cf-hist-row"')) : part));

/** The words on the identity card's chips — the row the mock draws "Verified · Student" in. */
const chips = (html) => {
  const start = html.indexOf('class="cf-acct-tags"');
  assert.ok(start > -1, 'the identity card has its chip row');
  return [...html.slice(start, html.indexOf('</div>', start)).matchAll(/<span class="cf-status[^"]*">([\s\S]*?)<\/span>/g)]
    .map((m) => m[1].trim());
};

/* ---- the rail ------------------------------------------------------------------------------ */

/**
 * The cross-file half of the guard: a rail entry is only live if `WebApp` mounts a route at that
 * path. Reading the mount table instead of restating it means a route renamed or removed on the
 * server fails this test rather than handing a member a 404.
 */
test('the three live rail entries are routes this service actually answers', async () => {
  const mounts = new Set(
    [...fs.readFileSync(path.join(__dirname, '..', 'src', 'WebApp.js'), 'utf8')
      .matchAll(/app\.(?:get|post)\(\s*'([^']+?)'\s*[,)]/g)].map((m) => m[1]),
  );
  const hrefs = liveEntries(await render());
  assert.deepEqual(hrefs, ['/profile', '/applications', '/compare'], 'profile, applications, saved places');
  for (const href of hrefs) assert.ok(mounts.has(href), `${href} is mounted`);
});

test('the other three are shut, and each one says why', async () => {
  const html = await render();
  const entries = shutEntries(html);
  assert.equal(entries.length, 3, 'payment methods, documents, settings');
  for (const entry of entries) {
    assert.match(entry, /aria-disabled="true"/, 'a member can read it but not follow it');
    assert.match(entry, /title="[^"]{40,}"/, 'and the reason is on the entry itself, not on a 404 page');
    assert.ok(!/<a[\s>]/.test(entry), 'a shut entry is not a link');
  }
  for (const invented of ['/payment-methods', '/documents', '/settings']) {
    assert.ok(!html.includes(`href="${invented}"`), `nothing points at ${invented}, which does not exist`);
  }
});

test('the current page marks itself, and the mock\'s Re-apply is not built', async () => {
  const html = await render();
  assert.match(html, /<a class="cf-acct-nav-item is-current" href="\/profile" aria-current="page"/);
  assert.ok(!html.includes('Re-apply'), 'one application per listing per member is a database constraint');

  const ddl = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'db', 'schema.sql'), 'utf8');
  const table = /CREATE TABLE IF NOT EXISTS application \(([\s\S]*?)\n\);/.exec(ddl);
  assert.ok(table, 'the applications table is in the schema');
  assert.match(table[0], /UNIQUE \(listing_id, applicant_id\)/,
    'which is what the view\'s comment claims, so the absent button is a fact and not an oversight');
});

/* ---- the history rows ---------------------------------------------------------------------- */

test('an accepted row hands over the money link and nothing else does', async () => {
  const html = await render({ applications: [application(41, 'pending'), application(42, 'accepted')] });
  const rows = histRows(html);
  assert.equal(rows.length, 2, 'both rows are on the page');
  const [pending, accepted] = rows;
  assert.ok(!pending.includes('Rent &amp; payments'), 'no lease yet, so no money page to visit');
  assert.equal((accepted.match(/Rent &amp; payments/g) || []).length, 1);
  assert.ok(accepted.includes(`href="${config.paymentsUrl}/"`), 'the same absolute handover the applications page makes');
  for (const row of rows) {
    assert.match(row, /href="\/applications\/\d+"/, 'every row can still be tracked');
  }
});

test('a row prints the figure it was filed at, and the number the platform issued', async () => {
  const quoted = application(42, 'pending', { quotedRentZar: '6200.00' });
  const html = await render({ applications: [quoted] });
  const [row] = histRows(html);
  assert.match(row, /<span class="cf-ref">#42<\/span>/, 'the mock prints an invented ACC-OBS-48219; this is the real key');
  assert.ok(row.includes(`>${quoted.appliedRentLabel}<`), 'the rent this member offered');
  assert.notEqual(quoted.appliedRentLabel, quoted.listing.priceLabel,
    'and it is a different figure from the one on the listing today — which is the whole point');

  const unquoted = application(43, 'pending');
  assert.equal(unquoted.quotedRentZar, null, 'a row from before the column has no quote of its own');
  const [fallback] = histRows(await render({ applications: [unquoted] }));
  assert.ok(fallback.includes(`>${unquoted.listing.priceLabel}<`),
    'so it shows the listing rather than printing an empty box');
});

test('a row links its own listing, so the title is not dead text', async () => {
  const html = await render({ applications: [application(44, 'withdrawn')] });
  assert.match(histRows(html)[0], /<a class="cf-app-title" href="\/listing\/44">Bright flat in Woodstock<\/a>/);
});

/* ---- the search box ------------------------------------------------------------------------ */

test('the box is a GET on this page and repeats what was typed', async () => {
  const html = await render({ searchQuery: 'woodstock' });
  assert.match(html, /<form class="cf-acct-search" method="get" action="\/profile">/);
  assert.match(html, /<label class="cf-visually-hidden" for="cf-acct-q">/);
  assert.match(html, /name="q"[^>]*value="woodstock"/, 'the input keeps the query so the member can edit it');
  assert.match(html, /Nothing you have applied for matches “woodstock”/);
  assert.match(html, /<a href="\/profile">Show all applications<\/a>/, 'and offers the way back to every row');
});

test('a query is escaped where it is repeated', async () => {
  const html = await render({ searchQuery: '"><script>alert(1)</script>' });
  assert.ok(!html.includes('<script>alert(1)'), 'nothing typed into the box becomes markup');
  assert.ok(html.includes('&lt;script&gt;'), 'it comes back as text');
});

test('an empty history says so and points at the listings', async () => {
  const html = await render();
  assert.match(html, /You have not applied for anything yet/);
  assert.match(html, /<a href="\/search">Browse rooms and flats<\/a>/);
});

/* ---- the filter itself --------------------------------------------------------------------- */

const searchable = [
  application(41, 'pending', { title: 'Bright flat in Woodstock', city: 'Cape Town' }),
  application(42, 'withdrawn', { title: 'Quiet room in Mowbray', city: 'Cape Town' }),
];

test('matchApplications reads the place, the suburb and the number', () => {
  const ids = (q) => ProfileController.matchApplications(searchable, q).map((a) => a.id);
  assert.deepEqual(ids(''), [41, 42], 'an empty box filters nothing');
  assert.deepEqual(ids('   '), [41, 42], 'and neither does a box of spaces');
  assert.deepEqual(ids('mowbray'), [42], 'the suburb is part of the match');
  assert.deepEqual(ids('WOODSTOCK'), [41], 'case does not matter');
  assert.deepEqual(ids('42'), [42], 'a number alone');
  assert.deepEqual(ids('#42'), [42], 'or with the hash the row prints');
  assert.deepEqual(ids('nothing here'), [], 'and a query that matches nothing returns nothing');
});

/* ---- the identity card --------------------------------------------------------------------- */

test('the card says verified only when the account is', async () => {
  const verified = await render();
  assert.match(verified, /cf-status-verified">\s*verified/);
  assert.ok(!verified.includes('still needs confirming'), 'no nag when there is nothing to nag about');

  const unproven = await render({ profile: new Profile({ user: { ...memberRow, is_verified: false } }) });
  assert.match(unproven, /cf-status-pending">\s*not verified/);
  assert.match(unproven, /still needs confirming/);
  const step = urls.loginUrl('http://accofinder.test/profile');
  assert.ok(step.includes('/login?next='), 'the account service, arriving back on this page');
  assert.ok(unproven.includes(`href="${step}"`), 'and the card points at the one door that fixes it');
});

/**
 * The mock prints "Student" beside the tick. This platform only knows that word if the member
 * chose it in their rental details, so it is read back from `tenant_profiles.employment_status`
 * and left off when the row is empty — the account's `seeker` role is not a profession.
 */
test('the employment chip is read back from the details, not guessed from the role', async () => {
  const blank = await render({
    tenant: new TenantProfile({ tenant: {}, readiness: { percent: 0, missing: [] } }),
    identityEditable: true,
  });
  assert.deepEqual(chips(blank), ['verified'], 'only the verification tick, because nothing else is known');
  assert.ok(blank.includes('<option value="" selected>Choose one</option>'),
    'the select still shows its placeholder — that word belongs in the form, not on the card');

  const student = await render({
    tenant: TenantProfile.fromBody({ employment_status: 'student' }),
    identityEditable: true,
  });
  assert.deepEqual(chips(student), ['verified', 'Student'], 'a chosen answer appears where the mock puts it');
});

test('Edit profile only points at a form that is on the page', async () => {
  const open = await render();
  assert.match(open, /href="#cf-profile-form">Edit profile/);
  assert.ok(open.includes('id="cf-profile-form"'), 'the anchor lands');

  const paused = await render({ editable: false, values: null });
  assert.ok(!paused.includes('Edit profile'), 'with identity down there is no form to scroll to');
  assert.match(paused, /Editing is paused/, 'and the page says what happened instead');
  assert.ok(paused.includes('id="cf-profile-form"') === false, 'the form really is absent');
});
