<?php

declare(strict_types=1);

/**
 * AccoFinder account service — the automated authentication tests (§13 of the secure
 * authentication and account recovery specification), run by:
 *
 *   php -d extension_dir=<ext> -d extension=php_pdo_pgsql.dll -d extension=php_openssl.dll \
 *       services/account/tests/run.php
 *
 * (or, on Windows, the same three -d flags the .scratch probes use — the extensions are what the
 * service needs and nothing else. There is no PHP test framework in this repository, and no
 * composer to fetch one, so this file is the runner: ~120 lines of it, no dependencies.)
 *
 * What it refuses to touch
 * ------------------------
 * Everything here is gated on the connection being a TCP loopback session to a database named
 * accofinder_authtest, checked twice: once against services/account/.env before PDO is opened, and
 * once against the server itself afterwards (current_database() and inet_server_addr()). The cases
 * register, verify, suspend, reset and truncate real rows; the only place that may happen is a
 * database whose entire purpose is to be thrown away.
 *
 * It is also the proof that a fresh install gets the post-migration shape: every run drops the
 * schemas db/schema.sql declares and rebuilds them from db/schema.sql plus
 * db/migrations/2026-10-26-auth-hardening.sql, in exactly the order a new deployment would run them.
 * Pass --keep to reuse the existing DDL for a slow debugging loop.
 *
 * Creating the database once (acco_owner cannot CREATE DATABASE, so this needs the local admin):
 *
 *   CREATE DATABASE accofinder_authtest OWNER acco_owner;
 */

use AccoFinder\Core\Autoload;
use AccoFinder\Core\Config;
use AccoFinder\Core\Database;
use AccoFinder\Tests\Harness;
use AccoFinder\Tests\TestFailure;

$serviceRoot = dirname(__DIR__);
$repoRoot = dirname($serviceRoot, 2);

require $serviceRoot . '/src/Core/Autoload.php';
Autoload::initForProject($serviceRoot . '/src');
require $serviceRoot . '/tests/harness.php';

date_default_timezone_set('UTC');

const TEST_DB_NAME = 'accofinder_authtest';
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** Everything the suite says before dying, on one line, with one named cause. */
function abort(string $cause): never
{
    fwrite(STDERR, "\nAUTH TESTS REFUSED TO RUN: " . $cause . "\n");
    exit(1);
}

// ── 1 · the environment must not be able to steer this run somewhere else ─────────────────────
// Config::get() prefers a real environment variable over the .env file, and Database::connect()
// reads its coordinates through get(). An inherited CF_DB_NAME would therefore point the suite at
// somebody's real data while every value in .env still looked correct, so the variables are refused
// rather than ignored.
foreach (['CF_DB_HOST', 'CF_DB_PORT', 'CF_DB_NAME', 'CF_DB_USER', 'CF_DB_PASS', 'CF_DB_SSLMODE'] as $key) {
    $live = getenv($key);
    if (is_string($live) && $live !== '') {
        abort($key . ' is set in this shell (' . $live . '); unset it so the suite can read its coordinates from services/account/.env');
    }
}

$fromFile = Config::load($serviceRoot . '/.env');
$dbValues = [
    'CF_DB_HOST' => $fromFile->string('CF_DB_HOST', '127.0.0.1'),
    'CF_DB_PORT' => (string) $fromFile->int('CF_DB_PORT', 5433),
    'CF_DB_NAME' => TEST_DB_NAME,
    'CF_DB_USER' => $fromFile->string('CF_DB_USER', 'acco_owner'),
    'CF_DB_PASS' => $fromFile->string('CF_DB_PASS', ''),
];

if (!in_array($dbValues['CF_DB_HOST'], LOOPBACK_HOSTS, true)) {
    abort('CF_DB_HOST in services/account/.env is ' . $dbValues['CF_DB_HOST']
        . ', which is not a loopback address; these cases write and truncate identity rows');
}
if ($dbValues['CF_DB_PASS'] === '') {
    abort('CF_DB_PASS is empty in services/account/.env, so there is no way to reach the test database');
}

// ── 2 · connect, then ask the server where it actually is ──────────────────────────────────────
// Generated, never stored: the cases prove a code is only readable as a keyed digest, and a digest
// of a throwaway database does not need a secret anyone has to keep.
$codeSecret = bin2hex(random_bytes(32));

$config = new Config(array_merge($dbValues, [
    'CF_APP_ENV' => 'test',
    'CF_SERVICE_NAME' => 'account-tests',
    'CF_CODE_SECRET' => $codeSecret,
]));
$db = Database::connect($config);

$where = $db->fetchOne(
    'SELECT current_database() AS db, host(inet_server_addr()) AS addr, inet_server_port() AS port',
);
if ($where === null) {
    abort('the test database answered no version query');
}
if ($where['db'] !== TEST_DB_NAME) {
    abort('connected to database "' . $where['db'] . '" instead of ' . TEST_DB_NAME);
}
if (!in_array((string) $where['addr'], ['127.0.0.1', '::1'], true)) {
    abort('the server reports it is answering from ' . describe_or($where['addr']) . ', which is not this machine\'s loopback interface');
}

function describe_or(mixed $value): string
{
    return is_string($value) && $value !== '' ? $value : 'a unix socket';
}

echo "AccoFinder account service — automated auth tests (§13)\n";
echo 'database ' . $where['db'] . ' on ' . $where['addr'] . ':' . $where['port'] . " (loopback gate passed)\n";

// ── 3 · build the schema ───────────────────────────────────────────────────────────────────────
// The DDL is rebuilt from db/schema.sql + the auth-hardening migration on every run, because these
// files are under edit right now: a database left over from an earlier run would be measured against
// a shape nobody ships any more, and a green suite would prove nothing about a fresh install.
// --keep skips the drop for a slow debugging loop, and the shape checks below then catch a stale one.
$keepSchema = in_array('--keep', $argv, true);

/* --only=<text> narrows the sweep to one block of cases, for the case where re-running sixty identity
 * cases to watch one trigger assertion says nothing about the guarantee. It matches the `spec` label, so
 * `--only=Stage` runs the Stage 1 block and `--only=§13.7` runs one case. Nothing about it makes a
 * filtered run look like a whole one: the last line names the filter, and the full sweep stays the thing
 * that has to pass before a change is reported as done.
 */
$only = null;
foreach ($argv as $argument) {
    if (str_starts_with((string) $argument, '--only=')) {
        $only = substr((string) $argument, 7);
    }
}

$hasUsers = $db->fetchOne(
    "SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'account' AND table_name = 'users'",
) !== null;

/** Sends one SQL file as a single simple query, so dollar-quoted blocks and semicolons stay intact. */
function applySqlFile(Database $db, string $path): float
{
    $sql = file_get_contents($path);
    if ($sql === false || $sql === '') {
        abort('cannot read ' . $path);
    }

    $started = microtime(true);
    try {
        $db->pdo()->exec($sql);
    } catch (Throwable $error) {
        abort('while applying ' . basename($path) . ': ' . $error->getMessage());
    }

    return round(microtime(true) - $started, 2);
}

/**
 * The schemas db/schema.sql creates, read from the file rather than listed here, so a tenth schema
 * added to the schema lands in the drop list on its own. Only plain lowercase identifiers are
 * accepted — anything else is a parse failure, not a DROP to build a query out of.
 *
 * @return list<string>
 */
function schemaNames(string $path): array
{
    $sql = file_get_contents($path);
    if ($sql === false) {
        abort('cannot read ' . $path . ' to list its schemas');
    }

    preg_match_all('/CREATE SCHEMA IF NOT EXISTS ([a-z_][a-z0-9_]*)\s*;/i', $sql, $matches);
    $names = array_values(array_unique($matches[1]));
    if ($names === []) {
        abort(basename($path) . ' declares no "CREATE SCHEMA IF NOT EXISTS" statements, so its schemas cannot be listed');
    }

    return $names;
}

if ($keepSchema && $hasUsers) {
    echo "schema kept (--keep); verifying its shape against the migration\n";
} else {
    foreach (schemaNames($repoRoot . '/db/schema.sql') as $name) {
        try {
            $db->pdo()->exec('DROP SCHEMA IF EXISTS "' . $name . '" CASCADE');
        } catch (Throwable $error) {
            abort('while dropping schema ' . $name . ': ' . $error->getMessage());
        }
    }

    $schemaSeconds = applySqlFile($db, $repoRoot . '/db/schema.sql');
    $migrationSeconds = applySqlFile($db, $repoRoot . '/db/migrations/2026-10-26-auth-hardening.sql');
    // Replayed even though db/schema.sql already carries the same shape: that is the point, it is how
    // the suite proves the two files agree on an install that ran them in deployment order.
    $handoffSeconds = applySqlFile($db, $repoRoot . '/db/migrations/2026-10-27-signin-handoff.sql');
    // Same argument for the base-account migration: db/schema.sql carries is_system, the trigger, the
    // recovery kit and ops.staff_account, and a database that ran schema.sql only must end up identical
    // to one that also ran the migration. Applying it over the schema is the test of that claim — an
    // object that disagrees between the two files fails here rather than in production at 03:00.
    $baseSeconds = applySqlFile($db, $repoRoot . '/db/migrations/2026-12-20-base-account.sql');
    echo 'schema rebuilt from the files on disk: db/schema.sql (' . $schemaSeconds . 's) + the auth-hardening migration ('
        . $migrationSeconds . 's) + the sign-in handoff migration (' . $handoffSeconds . 's) + the base-account migration ('
        . $baseSeconds . "s)\n";
}

// Checked in both branches, because the suite's whole claim is about this shape. These are the facts
// the service code depends on and that arrive only through the migration.
$missing = [];
$columns = $db->fetchAll(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'account'",
);
$have = [];
foreach ($columns as $row) {
    $have[$row['table_name'] . '.' . $row['column_name']] = true;
}
foreach (['users.email_normalized', 'users.status', 'users.email_verified_at', 'users.password_changed_at',
    'users.is_system', 'recovery_code.code_hash', 'recovery_code.status',
    'otp_codes.code_hash', 'otp_codes.attempts', 'otp_codes.max_attempts', 'password_resets.attempts'] as $expected) {
    if (!isset($have[$expected])) {
        $missing[] = $expected;
    }
}
if (($have['otp_codes.code'] ?? null) === true) {
    $missing[] = 'otp_codes.code is still present (the migration must drop it)';
}
if ($missing !== []) {
    abort('database ' . TEST_DB_NAME . ' is missing ' . implode(', ', $missing)
        . '; the files under db/ would have provided them — run without --keep');
}

// The migration's own promises, and the one that cost a whole deploy cycle to find: services/account
// connects as acco_owner, so a grant that names only acco_service leaves the login route
// permission-denied on its first failed password. Checked rather than assumed, every run.
$grants = $db->fetchOne(
    "SELECT has_table_privilege('acco_owner','account.auth_throttle','INSERT') AS owner_insert,
            has_table_privilege('acco_owner','account.auth_throttle','UPDATE') AS owner_update,
            has_table_privilege('acco_owner','account.auth_throttle','DELETE') AS owner_delete,
            has_table_privilege('acco_service','account.auth_throttle','SELECT') AS service_read",
);
if ($grants === null) {
    abort('the database answered nothing about account.auth_throttle privileges');
}
foreach (['owner_insert', 'owner_update', 'owner_delete', 'service_read'] as $privilege) {
    if ($grants[$privilege] !== true) {
        abort('account.auth_throttle is missing the ' . $privilege . ' grant the migration states; apply the GRANT lines of db/migrations/2026-10-26-auth-hardening.sql');
    }
}

// The handoff migration creates its table after the grant pass too, and a cross-host sign-in is the
// first thing to find out when it did not: the ticket INSERT would be permission-denied. Checked only
// when the table is there, so --keep over a pre-handoff database names the missing migration instead
// of reporting a privilege that was never grantable.
if ($db->fetchOne("SELECT to_regclass('account.signin_tickets') IS NOT NULL AS present")['present'] !== true) {
    abort('account.signin_tickets does not exist; db/migrations/2026-10-27-signin-handoff.sql would create it — run without --keep');
}
$ticketGrants = $db->fetchOne(
    "SELECT has_table_privilege('acco_owner','account.signin_tickets','INSERT') AS owner_insert,
            has_table_privilege('acco_owner','account.signin_tickets','UPDATE') AS owner_update,
            has_table_privilege('acco_service','account.signin_tickets','SELECT') AS service_read",
);
foreach (['owner_insert', 'owner_update', 'service_read'] as $privilege) {
    if ($ticketGrants[$privilege] !== true) {
        abort('account.signin_tickets is missing the ' . $privilege . ' grant the migration states; apply the GRANT lines of db/migrations/2026-10-27-signin-handoff.sql');
    }
}

// The base-account guarantee is the one shape in this repository that a green application test cannot
// notice. If the trigger is absent — an older db/schema.sql, a --keep over a pre-migration database, a
// restore that dropped it — every case below still passes, because the PHP refusals would be the only
// thing standing, and the whole point of the trigger is that PHP is not trusted with it. So the database
// is asked directly whether it is enforcing, before any case runs.
$guard = $db->fetchOne(
    "SELECT (SELECT count(*) FROM pg_trigger t
               JOIN pg_class c ON c.oid = t.tgrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'account' AND c.relname = 'users'
                AND t.tgname = 'account_users_protect_system' AND NOT t.tgisinternal) AS trigger_rows,
            (SELECT count(*) FROM pg_indexes
              WHERE schemaname = 'account' AND tablename = 'users'
                AND indexname = 'users_one_system') AS unique_rows",
);
if ($guard === null) {
    abort('the database answered nothing about the base-account guard');
}
if ((int) $guard['trigger_rows'] !== 1) {
    abort('account.users has no account_users_protect_system trigger; the protected-account guarantee would be unenforced — apply db/migrations/2026-12-20-base-account.sql without --keep');
}
if ((int) $guard['unique_rows'] !== 1) {
    abort('account.users has no users_one_system partial unique index, so a second platform account could be inserted — apply db/migrations/2026-12-20-base-account.sql without --keep');
}

// Both new tables are created by the migration *after* tools/db-apply.js has run its grant pass, and
// GRANT … ON ALL TABLES only covers what exists at that moment, so the migration owes its own grants and
// this is where that debt is collected. services/account connects as acco_owner and every Node desk
// connects as acco_service; a missing name here is a permission-denied on the first recovery-code mint.
$baseGrants = $db->fetchOne(
    "SELECT has_table_privilege('acco_owner','account.recovery_code','INSERT') AS owner_recovery_insert,
            has_table_privilege('acco_service','account.recovery_code','SELECT') AS service_recovery_read,
            has_table_privilege('acco_owner','ops.staff_account','INSERT') AS owner_staff_insert,
            has_table_privilege('acco_service','ops.staff_account','SELECT') AS service_staff_read,
            has_table_privilege('acco_service','ops.staff_account','UPDATE') AS service_staff_update",
);
foreach (['owner_recovery_insert', 'service_recovery_read', 'owner_staff_insert', 'service_staff_read', 'service_staff_update'] as $privilege) {
    if ($baseGrants[$privilege] !== true) {
        abort('the base-account tables are missing the ' . $privilege . ' grant the migration states; apply the GRANT lines of db/migrations/2026-12-20-base-account.sql');
    }
}

$harness = new Harness($db, $dbValues, $codeSecret);

// ── 4 · run the cases ─────────────────────────────────────────────────────────────────────────
/** @var list<array{spec: string, name: string, body: Closure}> $cases */
$cases = require $serviceRoot . '/tests/cases.php';

$passed = 0;
$skipped = 0;
$failures = [];
$started = microtime(true);

foreach ($cases as $index => $case) {
    $label = sprintf('%02d', $index + 1);
    $caseStarted = microtime(true);

    if ($only !== null && !str_contains($case['spec'], $only)) {
        $skipped++;
        continue;
    }

    try {
        $harness->wipe();
        $case['body']($harness);
        $passed++;
        printf("  %s  PASS  %-46s %5d ms\n", $label, $case['name'], (int) round((microtime(true) - $caseStarted) * 1000));
    } catch (TestFailure $failure) {
        $failures[] = [$case, $failure, $harness->log->text()];
        printf("  %s  FAIL  %-46s %s\n", $label, $case['name'], $failure->getMessage());
    } catch (Throwable $error) {
        $failures[] = [$case, new TestFailure($error::class . ': ' . $error->getMessage()
            . ' at ' . $error->getFile() . ':' . $error->getLine()), $harness->log->text()];
        printf("  %s  FAIL  %-46s %s\n", $label, $case['name'], $error::class . ': ' . $error->getMessage());
    }
}

$total = round(microtime(true) - $started, 1);

if ($failures !== []) {
    echo "\n" . count($failures) . " failing case(s), with the service log each one produced:\n";
    foreach ($failures as [$case, $failure, $log]) {
        echo "\n── " . $case['spec'] . ' — ' . $case['name'] . "\n   " . $failure->getMessage() . "\n";
        $lines = array_slice(array_filter(explode("\n", trim($log))), -6);
        foreach ($lines as $line) {
            echo '   log | ' . $line . "\n";
        }
    }
}

printf(
    "\n%d passed, %d failed%s in %.1f s (database %s, %d queries)\n",
    $passed,
    count($failures),
    $skipped > 0 ? ', ' . $skipped . ' not run (--only=' . $only . ')' : '',
    $total,
    $where['db'],
    $db->queryCount(),
);

exit($failures === [] ? 0 : 1);
