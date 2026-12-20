<?php

declare(strict_types=1);

namespace AccoFinder\Tests;

use AccoFinder\Controllers\InternalController;
use AccoFinder\Controllers\PageController;
use AccoFinder\Core\ApplicationStorage;
use AccoFinder\Core\Config;
use AccoFinder\Core\Crypto;
use AccoFinder\Core\Database;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Logger;
use AccoFinder\Core\NextUrl;
use AccoFinder\Core\ServiceUrls;
use AccoFinder\Core\View;
use AccoFinder\Repositories\AuthProviderRepository;
use AccoFinder\Repositories\AuthThrottleRepository;
use AccoFinder\Repositories\OtpRepository;
use AccoFinder\Repositories\PasskeyRepository;
use AccoFinder\Repositories\PasswordResetRepository;
use AccoFinder\Repositories\ProfileRepository;
use AccoFinder\Repositories\RecoveryCodeRepository;
use AccoFinder\Repositories\RoleApplicationRepository;
use AccoFinder\Repositories\SessionRepository;
use AccoFinder\Repositories\SigninTicketRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;
use AccoFinder\Services\AuthService;
use AccoFinder\Services\DeskLanding;
use AccoFinder\Services\MailerInterface;
use AccoFinder\Services\RoleApplicationService;
use AccoFinder\Services\SmsInterface;
use PDO;
use ReflectionClass;
use ReflectionProperty;
use Throwable;

/**
 * Support code for services/account/tests/run.php — the assertions, the recording transports, the
 * captured log and the one object that builds an AuthService over the disposable test database.
 *
 * It lives beside the cases rather than inside src/ because nothing in the shipped service may
 * depend on it: the autoloader maps AccoFinder\ to src/, and these classes are only ever reached by
 * an explicit require from run.php.
 */

/** A failed expectation. Thrown instead of returned so one case cannot quietly half-run. */
final class TestFailure extends \RuntimeException {}

function assertSame(mixed $expected, mixed $actual, string $what): void
{
    if ($expected !== $actual) {
        throw new TestFailure($what . ': expected ' . describe($expected) . ', got ' . describe($actual));
    }
}

function assertTruthy(bool $condition, string $what): void
{
    if (!$condition) {
        throw new TestFailure($what);
    }
}

function assertContains(string $haystack, string $needle, string $what): void
{
    if (!str_contains($haystack, $needle)) {
        throw new TestFailure($what . ': expected to contain ' . describe($needle) . ', got ' . describe($haystack));
    }
}

function assertMissing(string $haystack, string $needle, string $what): void
{
    if (str_contains($haystack, $needle)) {
        throw new TestFailure($what . ': expected NOT to contain ' . describe($needle) . ', got ' . describe($haystack));
    }
}

/** @param list<string> $keys */
function assertKeys(array $payload, array $keys, string $what): void
{
    foreach ($keys as $key) {
        if (!array_key_exists($key, $payload)) {
            throw new TestFailure($what . ': missing key "' . $key . '" (has ' . implode(', ', array_keys($payload)) . ')');
        }
    }
}

/** @param mixed $value */
function describe(mixed $value): string
{
    if (is_bool($value)) {
        return $value ? 'true' : 'false';
    }
    if ($value === null) {
        return 'null';
    }
    if (is_array($value)) {
        return '{' . implode(', ', array_map(static fn ($k, $v): string => $k . '=' . describe($v), array_keys($value), $value)) . '}';
    }

    return '"' . (string) $value . '"';
}

/**
 * Records instead of sending, and can be told to fail.
 *
 * The specification (§13) says tests must not send real mail, so this stands in for
 * Services\TransportFactory's transports. It keeps the whole message, because the cases read the
 * digits back out of the body the way a member would: nothing about a code is passed in the clear
 * through a return value, so a case that can find the code in the body has also proved the mail
 * carries it.
 */
final class StubMailer implements MailerInterface
{
    /** @var list<array{to: string, subject: string, body: string, context: array<string, mixed>}> */
    public array $sent = [];

    public bool $failNext = false;

    public function send(string $to, string $subject, string $body, array $context = []): bool
    {
        $this->sent[] = ['to' => $to, 'subject' => $subject, 'body' => $body, 'context' => $context];

        if ($this->failNext) {
            $this->failNext = false;

            return false;
        }

        return true;
    }

    /** @return array{to: string, subject: string, body: string, context: array<string, mixed>} */
    public function last(): array
    {
        $last = end($this->sent);
        if (!is_array($last)) {
            throw new TestFailure('the mailer recorded nothing to read');
        }

        return $last;
    }

    /** The six digits inside the last message, which is how a case gets a code without a dev flag. */
    public function lastCode(): string
    {
        $body = $this->last()['body'];
        if (preg_match('/\b(\d{6})\b/', $body, $match) !== 1) {
            throw new TestFailure('no 6-digit code in the last mail body: ' . $body);
        }

        return $match[1];
    }

    public function count(): int
    {
        return count($this->sent);
    }

    public function reset(): void
    {
        $this->sent = [];
        $this->failNext = false;
    }
}

/** The SMS twin of StubMailer. */
final class StubSms implements SmsInterface
{
    /** @var list<array{to: string, body: string, context: array<string, mixed>}> */
    public array $sent = [];

    public bool $failNext = false;

    public function send(string $to, string $body, array $context = []): bool
    {
        $this->sent[] = ['to' => $to, 'body' => $body, 'context' => $context];

        if ($this->failNext) {
            $this->failNext = false;

            return false;
        }

        return true;
    }

    public function lastCode(): string
    {
        $body = (string) (end($this->sent)['body'] ?? '');
        if (preg_match('/\b(\d{6})\b/', $body, $match) !== 1) {
            throw new TestFailure('no 6-digit code in the last SMS body: ' . $body);
        }

        return $match[1];
    }

    public function count(): int
    {
        return count($this->sent);
    }

    public function reset(): void
    {
        $this->sent = [];
        $this->failNext = false;
    }
}

/**
 * Logger lines, captured instead of printed.
 *
 * Core\Logger writes to a handle it opens on php://stdout inside bootstrap(), and its constructor
 * is private, so reaching the handle is reflection or nothing. The cases need it for two claims the
 * API cannot make on its own: that a failed delivery was said out loud (§13 case 4) and that a code
 * is never written into a log line.
 */
final class LogCapture
{
    /** @var resource */
    private $handle;

    private function __construct(private readonly Logger $logger)
    {
        $property = new ReflectionProperty(Logger::class, 'handle');
        $property->setAccessible(true);
        $handle = $property->getValue($logger);
        if (!is_resource($handle)) {
            throw new TestFailure('the logger reached this case without a writable handle');
        }

        $this->handle = $handle;
    }

    public static function attach(): self
    {
        $handle = fopen('php://memory', 'w+b');
        if ($handle === false) {
            throw new TestFailure('could not open the in-memory log buffer');
        }

        $class = new ReflectionClass(Logger::class);
        $logger = $class->newInstanceWithoutConstructor();
        $class->getConstructor()?->invoke($logger, 'account-tests', 1, $handle);
        $class->setStaticPropertyValue('instance', $logger);

        return new self($logger);
    }

    public function logger(): Logger
    {
        return $this->logger;
    }

    public function text(): string
    {
        $position = ftell($this->handle);
        rewind($this->handle);
        $contents = (string) stream_get_contents($this->handle);
        if (is_int($position)) {
            fseek($this->handle, $position);
        }

        return $contents;
    }

    public function reset(): void
    {
        rewind($this->handle);
        ftruncate($this->handle, 0);
    }
}

/**
 * Builds the service under test over the disposable database and answers questions about that
 * database, so the cases stay about behaviour rather than about wiring.
 */
final class Harness
{
    public readonly StubMailer $mailer;

    public readonly StubSms $sms;

    public readonly LogCapture $log;

    /** @var array<string, string> the CF_* values every case starts from, DB coordinates included */
    private array $base;

    /** @param array<string, string> $dbValues */
    public function __construct(
        public readonly Database $db,
        array $dbValues,
        private readonly string $codeSecret,
    ) {
        // The Argon2 parameters are dropped to the floor the code allows (1 MiB, one pass) for
        // every case except the one that measures the production shape. Hashing is the slow part of
        // this suite: at the shipped cost the whole sweep spends seconds in password_hash() and says
        // nothing new about behaviour, so the defaults are cheap and case 23 is not.
        $this->base = array_merge([
            'CF_APP_ENV' => 'test',
            'CF_SERVICE_NAME' => 'account-tests',
            'CF_LOG_LEVEL' => 'debug',
            'CF_PUBLIC_URL' => 'http://account.accofinder.test',
            'CF_COOKIE_DOMAIN' => '.accofinder.test',
            'CF_SESSION_COOKIE' => 'cf_session',
            'CF_COOKIE_SECURE' => 'false',
            /* Pinned, because InternalController::guard() has no fallback left to fall back on. The
               cases that use the internal channel now state the credential on both sides — this array
               and the header the request carries — so a case that forgets it gets a 403 instead of
               accidentally authenticating with a literal copied out of the repository. */
            'CF_INTERNAL_SECRET' => 'test-internal-secret',
            'CF_SESSION_TTL_DAYS' => '14',
            'CF_CODE_SECRET' => $this->codeSecret,
            'CF_AUTO_VERIFY_ON_REGISTER' => 'false',
            'CF_REQUIRE_VERIFIED_LOGIN' => 'true',
            'CF_DEV_REVEAL_OTP' => 'false',
            'CF_OTP_TTL_MINUTES' => '10',
            'CF_OTP_MAX_ATTEMPTS' => '5',
            'CF_OTP_RESEND_WINDOW_SECONDS' => '60',
            'CF_OTP_MAX_PER_WINDOW' => '3',
            'CF_RESET_TTL_MINUTES' => '20',
            'CF_RESET_MAX_ATTEMPTS' => '5',
            'CF_LOGIN_WINDOW_MINUTES' => '15',
            'CF_LOGIN_BLOCK_MINUTES' => '15',
            'CF_LOGIN_MAX_ATTEMPTS' => '10',
            'CF_LOGIN_IP_MAX_ATTEMPTS' => '30',
            'CF_PASSWORD_ALGORITHM' => 'argon2id',
            'CF_ARGON2_MEMORY_KIB' => '1024',
            'CF_ARGON2_TIME_COST' => '1',
            'CF_ARGON2_THREADS' => '1',
            'CF_SOCIAL_LOGIN_PROVIDERS' => '',
            /* No CF_MFA_REQUIRED_ROLES pin here, and no CF_STEP_UP_FRESH_MINUTES one either. The role list was the
               setting that asked a code at the sign-in door for every account the legacy word named; #64 retired
               it, and the factor is now a property of the session and the grant, so these cases are isolated from
               it by nothing reading it. Freshness keeps its shipped 15 minutes: the step-up cases make a stale
               verification by moving `mfa_verified_at` back two hours, which is the real condition rather than a
               number tuned until the assertion passes. */
        ], $dbValues);

        $this->mailer = new StubMailer();
        $this->sms = new StubSms();
        $this->log = LogCapture::attach();
    }

    /** @param array<string, string> $overrides */
    public function config(array $overrides = []): Config
    {
        // new Config($values), never putenv(): Config::get() lets a real environment variable beat
        // the array, so an override pushed into the environment would also leak into every case that
        // runs after it in the same process.
        return new Config(array_merge($this->base, $overrides));
    }

    /** @param array<string, string> $overrides */
    public function service(array $overrides = []): AuthService
    {
        $config = $this->config($overrides);

        return new AuthService(
            $config,
            $this->db,
            new UserRepository($this->db),
            new SessionRepository($this->db),
            new SigninTicketRepository($this->db),
            new OtpRepository($this->db),
            \AccoFinder\Core\CodeHash::fromConfig($config),
            new AuthThrottleRepository($this->db),
            new PasswordResetRepository($this->db),
            new ProfileRepository($this->db),
            new AuthProviderRepository($this->db),
            new UserMfaRepository($this->db),
            new PasskeyRepository($this->db),
            $this->mailer,
            $this->sms,
            $this->log->logger(),
            new RecoveryCodeRepository($this->db),
        );
    }

    public function codeSecret(): string
    {
        return $this->codeSecret;
    }

    /**
     * The same desk-landing collaborators App::bootstrap() builds, from the same settings and the same
     * database. PageController grew ServiceUrls and DeskLanding when the landing page became a decision
     * instead of a template branch (brief §4), and a harness that kept passing four arguments would make
     * every page case die before it reached the thing it means to test.
     */
    public function urls(array $overrides = []): ServiceUrls
    {
        return new ServiceUrls($this->config($overrides));
    }

    public function desks(array $overrides = []): DeskLanding
    {
        return new DeskLanding($this->urls($overrides), new UserRepository($this->db));
    }

    /**
     * The HTML pages over the same settings and the same database, so a case can call a browser route
     * the way the kernel does. The template directory is the one the shipped service reads, which is
     * the point: a page case that parsed a stand-in template would prove nothing about the screen a
     * member sees.
     *
     * @param array<string, string> $overrides
     */
    public function pages(array $overrides = []): PageController
    {
        $config = $this->config($overrides);

        return new PageController(
            new View(dirname(__DIR__) . '/templates'),
            $this->service($overrides),
            $config,
            new NextUrl($config->allowedHostSuffix()),
            $this->urls($overrides),
            $this->desks($overrides),
        );
    }

    /**
     * The queue and the machine-facing directory over the same database. Built here rather than in a
     * case because the application service is nine collaborators deep: a case that assembled it by hand
     * would spend more lines on wiring than on the assertion, and a wiring mistake reads as a bug in
     * the service. The mailer and the logger are the recording ones, so an approval that sends a notice
     * is visible to the case that approved it.
     *
     * @param array<string, string> $overrides
     */
    public function applications(array $overrides = []): RoleApplicationService
    {
        $config = $this->config($overrides);
        $logger = $this->log->logger();

        return new RoleApplicationService(
            $config,
            $this->db,
            new RoleApplicationRepository($this->db),
            new UserRepository($this->db),
            Crypto::fromConfig($config),
            new ApplicationStorage($config, $logger),
            $this->mailer,
            $this->urls($overrides),
            $logger,
        );
    }

    /** @param array<string, string> $overrides */
    public function internals(array $overrides = []): InternalController
    {
        return new InternalController(
            $this->service($overrides),
            $this->config($overrides),
            $this->applications($overrides),
        );
    }

    /** @return array<string, mixed>|null */
    public function userRow(int $id): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, email, email_normalized, phone, password_hash, full_name, role, is_verified, is_suspended,
                    status, email_verified_at, password_changed_at, last_login_at
             FROM account.users WHERE id = :id',
            ['id' => $id],
        );
    }

    /** @return array<string, mixed>|null */
    public function otpRow(int $userId, string $purpose): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, user_id, channel, purpose, code_hash, attempts, max_attempts, expires_at, consumed_at, created_at
             FROM account.otp_codes WHERE user_id = :user_id AND purpose = :purpose ORDER BY id DESC LIMIT 1',
            ['user_id' => $userId, 'purpose' => $purpose],
        );
    }

    /** @return array<string, mixed>|null */
    public function resetRow(string $tokenHash): ?array
    {
        return $this->db->fetchOne('SELECT * FROM account.password_resets WHERE token_hash = :h', ['h' => $tokenHash]);
    }

    public function count(string $table): int
    {
        $row = $this->db->fetchOne('SELECT count(*)::int AS n FROM account.' . $table);

        return (int) ($row['n'] ?? 0);
    }

    public function sql(string $statement, array $bindings = []): int
    {
        return $this->db->execute($statement, $bindings);
    }

    /** @return array<string, mixed>|null */
    public function fetchOne(string $statement, array $bindings = []): ?array
    {
        return $this->db->fetchOne($statement, $bindings);
    }

    /**
     * A second, independent connection to the same database.
     *
     * Only the concurrency cases need it, and they need exactly this: a transaction that holds a
     * row while the service reaches for the same row. One connection cannot race itself.
     *
     * @return array{0: PDO, 1: string} handle plus the token/row it needs for cleanup
     */
    public function rawPdo(): PDO
    {
        $pdo = new PDO(
            sprintf(
                'pgsql:host=%s;port=%s;dbname=%s',
                $this->base['CF_DB_HOST'],
                $this->base['CF_DB_PORT'],
                $this->base['CF_DB_NAME'],
            ),
            $this->base['CF_DB_USER'],
            $this->base['CF_DB_PASS'],
            [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
            ],
        );
        $pdo->exec("SET TIME ZONE 'UTC'");

        return $pdo;
    }

    /**
     * Runs |$work| expecting the HTTP failure the case names, and hands the exception back so the
     * case can go on to assert its details. Anything else — a return, or a different code — is a
     * failure, because a wrong-status answer is exactly the kind of half-fix a green suite hides.
     */
    public function expectHttp(callable $work, int $status, string $errorCode): HttpException
    {
        try {
            $result = $work();
        } catch (HttpException $error) {
            assertSame($status, $error->status(), 'HTTP status');
            assertSame($errorCode, $error->errorCode(), 'error code');

            return $error;
        } catch (Throwable $error) {
            throw new TestFailure('expected ' . $status . ' ' . $errorCode . ', got '
                . $error::class . ': ' . $error->getMessage());
        }

        throw new TestFailure('expected ' . $status . ' ' . $errorCode . ', but the call returned ' . describe($result));
    }

    /**
     * Empties the identity schema between cases.
     *
     * RESTART IDENTITY matters: the cases talk about "the user this register() returned" by id, and
     * a sequence that carried over from the previous case would make two cases disagree about which
     * row is whose without anything failing loudly.
     */
    public function wipe(): void
    {
        $tables = $this->db->fetchAll("SELECT tablename FROM pg_tables WHERE schemaname = 'account' ORDER BY tablename");
        if ($tables === []) {
            throw new TestFailure('the test database has no account schema to wipe');
        }

        $names = array_map(static fn (array $row): string => 'account.' . $row['tablename'], $tables);
        $this->db->execute('TRUNCATE TABLE ' . implode(', ', $names) . ' RESTART IDENTITY CASCADE');

        $this->mailer->reset();
        $this->sms->reset();
        $this->log->reset();
    }

    /** A mailbox that belongs to no case but this one. @return string */
    public function email(string $tag): string
    {
        return strtolower($tag) . '@accofinder.test';
    }

    /** @return array<string, mixed> the register() payload for a plain seeker, no phone */
    public function seekerPayload(string $tag, string $password = 'Sunfl0wer-9'): array
    {
        return [
            'full_name' => 'Case ' . $tag,
            'email' => $this->email($tag),
            'password' => $password,
            'role' => 'seeker',
        ];
    }

    /** The digits that would collide with |$code| in one position, so a "wrong code" is provably wrong. */
    public function wrongCode(string $code): string
    {
        $digit = (int) substr($code, -1);

        return substr($code, 0, -1) . (($digit + 5) % 10);
    }
}
