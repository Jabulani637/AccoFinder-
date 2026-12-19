<?php

declare(strict_types=1);

namespace AccoFinder\Core;

use PDO;
use PDOStatement;
use RuntimeException;
use Throwable;

/**
 * PDO singleton wrapper. The account service is the ONLY writer of schema
 * "account" and connects as acco_owner (ARCHITECTURE.md §3).
 *
 * Every statement goes through query($sql, $params) with bound parameters —
 * no string interpolation of user input anywhere (CONVENTIONS.md security).
 */
final class Database
{
    private static ?Database $instance = null;

    /**
     * Null until the first query needs it. Connecting lazily is not a micro-optimisation: it is
     * what lets GET /api/health answer 503 "database unreachable" instead of dying in
     * App::bootstrap() before any route exists. See HealthController's note on unhealthy being
     * a health answer, and the reason index.php now has an error boundary.
     */
    private ?PDO $pdo = null;

    private int $queryCount = 0;

    private function __construct(
        private readonly string $dsn,
        private readonly string $user,
        private readonly string $password,
    ) {
    }

    private function connection(): PDO
    {
        if ($this->pdo instanceof PDO) {
            return $this->pdo;
        }

        // The refusal. It is here rather than in connect() because this method runs on the first
        // query, inside the try block of whichever controller made it, so a missing credential costs
        // the request and not the process: GET /api/health still answers its 503 with
        // "database unreachable" and every other route still renders. One cause, named, with the two
        // places the value can come from, and never the value itself — PHP prints the arguments of
        // every frame of an uncaught trace, which is how a password gets into a log stream.
        // tests/run.php has refused to run without this setting since before this line existed, so
        // the suite and the service hold the same rule.
        if ($this->password === '') {
            throw new RuntimeException(
                'CF_DB_PASS is not set, and this class will not fall back to a committed value.'
                . " Put it in services/account/.env for a development box, or in the app's deployment"
                . " settings for a server. The login it belongs to is '{$this->user}'."
            );
        }

        // "could not find driver" is what PDO says when PHP itself has no pdo_pgsql, and a health
        // payload that reports it as `database: unreachable` sends you to Postgres for a problem that
        // lives in the php -S command line. Name the one cause that is actually fixable here: the
        // extension flags the dev server was started with. docs/auth-account-recovery.md has the line.
        if (!in_array('pgsql', PDO::getAvailableDrivers(), true)) {
            throw new RuntimeException(
                'PHP has no pdo_pgsql driver, so no Postgres host is reachable from this process. '
                . 'Start the dev server with -d extension_dir=<php ext dir> -d extension=php_pdo_pgsql.dll '
                . '(loaded drivers: ' . (implode(', ', PDO::getAvailableDrivers()) ?: 'none') . ').'
            );
        }

        $pdo = new PDO($this->dsn, $this->user, $this->password, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::ATTR_STRINGIFY_FETCHES => false,
        ]);
        $pdo->exec("SET TIME ZONE 'UTC'");

        return $this->pdo = $pdo;
    }

    public static function connect(Config $config): Database
    {
        $dsn = sprintf(
            'pgsql:host=%s;port=%d;dbname=%s',
            $config->string('CF_DB_HOST', '127.0.0.1'),
            $config->int('CF_DB_PORT', 5433),
            $config->string('CF_DB_NAME', 'accofinder'),
        );
        // Azure Database for PostgreSQL refuses non-TLS clients by default; left
        // unset, libpq keeps its own `prefer` so local development is untouched.
        $sslmode = $config->string('CF_DB_SSLMODE', '');
        if ($sslmode !== '') {
            $dsn .= ';sslmode=' . $sslmode;
        }
        // sslmode=verify-full needs a trust anchor, and libpq's default location is
        // $HOME/.postgresql/root.crt — in the deployed container the process home is /var/www,
        // which has no such file, so the handshake fails before the server is even asked for a
        // password. Naming the image's bundle is the part of the TLS story that belongs in the DSN
        // rather than in a platform environment variable. docs/deploy-azure.md §6.3 has the error
        // line this replaces.
        $rootcert = $config->string('CF_DB_SSLROOTCERT', '');
        if ($rootcert !== '') {
            $dsn .= ';sslrootcert=' . $rootcert;
        }

        // The login. There is deliberately no second argument to either of these reads of the
        // password, and this paragraph is why the line used to have one.
        //
        // `CF_DB_PASS` used to fall back to this repository's development password. The file is in a
        // public git host, so that literal was published from the day it was written: anyone who
        // cloned the repository held a username and a password that they could try against any server
        // they believed ran this code. It did not reach production — the deployed app sets
        // CF_DB_PASS as an app setting (measured on 2026-12-18: the live value is 32 characters, the
        // committed fallback was 14, so they are different secrets and the nine DB-connected desks all
        // carry the 32-character shape) — but "not today" is not a control. The failure mode this
        // replaced was silent: an environment that forgot the setting would connect to whatever it
        // could reach using a credential printed in the source, and the operator would learn about it
        // from a data incident rather than from the boot log.
        //
        // A username keeps its default. `acco_owner` is a role name that appears in db/roles.sql and
        // docs/ in plain text already; knowing it grants nothing on its own, and every dev box and
        // every deployment that overrides it does so explicitly.
        $user = $config->string('CF_DB_USER', 'acco_owner');
        // Read with no fallback, and *not* checked here: see connection(), which is where the refusal
        // lives. A container that came up without CF_DB_PASS still boots, still routes, and still
        // answers its own 503 with "database unreachable" — the property account.yml's
        // "Prove the container answers on its port" step asserts, and the property the 2026-10-14
        // build lost when connecting moved into App::bootstrap().
        return self::$instance ??= new self($dsn, $user, $config->string('CF_DB_PASS', ''));
    }

    public static function instance(): Database
    {
        if (self::$instance === null) {
            throw new RuntimeException('Database::connect($config) must run before any query.');
        }

        return self::$instance;
    }

    public static function hasInstance(): bool
    {
        return self::$instance !== null;
    }

    /**
     * Parameterised query. Supports named (:token_hash) and positional (?) binds.
     *
     * @param array<string|int, mixed> $params
     */
    public function query(string $sql, array $params = []): PDOStatement
    {
        $statement = $this->connection()->prepare($sql);
        foreach ($params as $key => $value) {
            $param = is_int($key) ? $key + 1 : $key;
            $type = match (true) {
                is_int($value) => PDO::PARAM_INT,
                is_bool($value) => PDO::PARAM_BOOL,
                $value === null => PDO::PARAM_NULL,
                default => PDO::PARAM_STR,
            };
            $statement->bindValue($param, $value, $type);
        }
        $statement->execute();
        $this->queryCount++;

        return $statement;
    }

    /**
     * @param array<string|int, mixed> $params
     * @return array<string, mixed>|null
     */
    public function fetchOne(string $sql, array $params = []): ?array
    {
        $row = $this->query($sql, $params)->fetch();

        return $row === false ? null : $row;
    }

    /**
     * @param array<string|int, mixed> $params
     * @return list<array<string, mixed>>
     */
    public function fetchAll(string $sql, array $params = []): array
    {
        /** @var list<array<string, mixed>> $rows */
        $rows = $this->query($sql, $params)->fetchAll();

        return $rows;
    }

    /** @param array<string|int, mixed> $params number of affected rows */
    public function execute(string $sql, array $params = []): int
    {
        return $this->query($sql, $params)->rowCount();
    }

    /** The live handle, connecting on first use — calling this is itself a database operation. */
    public function pdo(): PDO
    {
        return $this->connection();
    }

    /**
     * Run |$work| as one unit: either every write it makes is committed or none is.
     *
     * The repositories have so far made atomicity a problem of statement shape — a spend is one
     * UPDATE with its eligibility in the WHERE clause, so its rowCount is the whole answer. That
     * works for one row and falls down for a transition that touches several tables at once, which
     * is exactly what a password reset is: the new hash, the burned link and the revoked sessions
     * have to land together, or a crash between them leaves a member with a changed password,
     * a live link and old sessions still signed in.
     *
     * @template T
     * @param callable(self): T $work
     * @return T
     */
    public function transaction(callable $work): mixed
    {
        $pdo = $this->connection();
        // A frame cannot nest: the outer one owns the commit, so an inner call just runs the work
        // and leaves the rollback decision where it belongs.
        if ($pdo->inTransaction()) {
            return $work($this);
        }

        $pdo->beginTransaction();
        try {
            $result = $work($this);
            $pdo->commit();

            return $result;
        } catch (Throwable $error) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }

            throw $error;
        }
    }

    public function queryCount(): int
    {
        return $this->queryCount;
    }

    /** True when a PDOException is a PostgreSQL unique/foreign-key violation. */
    public static function isUniqueViolation(?\PDOException $error): bool
    {
        if ($error === null) {
            return false;
        }
        $sqlstate = (string) ($error->errorInfo[0] ?? $error->getCode());

        return $sqlstate === '23505' || str_contains($error->getMessage(), 'SQLSTATE[23505]');
    }
}
