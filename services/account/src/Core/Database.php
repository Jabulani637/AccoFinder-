<?php

declare(strict_types=1);

namespace AccoFinder\Core;

use PDO;
use PDOStatement;
use RuntimeException;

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

    private PDO $pdo;

    private int $queryCount = 0;

    private function __construct(string $dsn, string $user, string $password)
    {
        $this->pdo = new PDO($dsn, $user, $password, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::ATTR_STRINGIFY_FETCHES => false,
        ]);
        $this->pdo->exec("SET TIME ZONE 'UTC'");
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

        return self::$instance ??= new self(
            $dsn,
            $config->string('CF_DB_USER', 'acco_owner'),
            $config->string('CF_DB_PASS', 'acco_owner_dev'),
        );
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
        $statement = $this->pdo->prepare($sql);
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

    public function pdo(): PDO
    {
        return $this->pdo;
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
