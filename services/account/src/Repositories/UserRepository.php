<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use AccoFinder\Models\User;
use PDOException;

/**
 * SQL-only access to account.users. No business rules here (CONVENTIONS.md layering).
 */
final class UserRepository
{
    private const COLUMNS = 'id, email, phone, password_hash, full_name, role, is_verified, is_suspended, avatar_seed, created_at, last_login_at';

    /** search() projection: everything a back-office read needs, credential column left out. */
    private const STAFF_COLUMNS = 'id, email, phone, full_name, role, is_verified, is_suspended, avatar_seed, created_at, last_login_at';

    public function __construct(private readonly Database $db)
    {
    }

    public function findByEmail(string $email): ?User
    {
        $row = $this->db->fetchOne(
            'SELECT ' . self::COLUMNS . ' FROM account.users WHERE lower(email) = lower(:email) LIMIT 1',
            ['email' => $email],
        );

        return $row === null ? null : User::fromRow($row);
    }

    public function findById(int $id): ?User
    {
        $row = $this->db->fetchOne(
            'SELECT ' . self::COLUMNS . ' FROM account.users WHERE id = :id',
            ['id' => $id],
        );

        return $row === null ? null : User::fromRow($row);
    }

    public function findByPhone(string $phone): ?User
    {
        // Compared on the digits, the way findByEmail compares on lower(email): a number a member
        // typed as "+27 82 100 2003" before AuthService::register() started normalizing is the same
        // number as "+27821002003" to whoever is registering now, and account.users.phone is only
        // UNIQUE over the bytes. The scan is over a table of accounts, not of listings.
        $row = $this->db->fetchOne(
            "SELECT " . self::COLUMNS . " FROM account.users
              WHERE translate(btrim(phone), ' ()-.', '') = translate(btrim(:phone), ' ()-.', '')
                AND btrim(coalesce(phone, '')) <> ''
              LIMIT 1",
            ['phone' => $phone],
        );

        return $row === null ? null : User::fromRow($row);
    }

    /**
     * @param array{email: string, phone: ?string, password_hash: string, full_name: string, role: string, is_verified: bool} $data
     * @throws DuplicateUserException when the email or phone is already registered
     */
    public function create(array $data): User
    {
        try {
            $row = $this->db->fetchOne(
                'INSERT INTO account.users (email, phone, password_hash, full_name, role, is_verified)
                 VALUES (:email, :phone, :password_hash, :full_name, :role, :is_verified)
                 RETURNING ' . self::COLUMNS,
                [
                    'email' => $data['email'],
                    'phone' => $data['phone'],
                    'password_hash' => $data['password_hash'],
                    'full_name' => $data['full_name'],
                    'role' => $data['role'],
                    'is_verified' => $data['is_verified'],
                ],
            );
        } catch (PDOException $error) {
            if (Database::isUniqueViolation($error)) {
                throw new DuplicateUserException(
                    str_contains(strtolower($error->getMessage()), 'phone') ? 'phone' : 'email',
                    previous: $error,
                );
            }

            throw $error;
        }

        // row cannot be null (RETURNING always yields the inserted row) but keep static analysis honest
        return User::fromRow($row ?? []);
    }

    public function setVerified(int $id, bool $verified = true): void
    {
        $this->db->execute('UPDATE account.users SET is_verified = :v WHERE id = :id', ['v' => $verified, 'id' => $id]);
    }

    /**
     * The one write that may claim a mailbox is owned: it sets the flag and the
     * timestamp in the same statement, so email_verified_at can never say a date for
     * an account whose email nobody proved.
     */
    public function setEmailVerified(int $id): void
    {
        $this->db->execute(
            'UPDATE account.users SET is_verified = true, email_verified_at = now() WHERE id = :id',
            ['id' => $id],
        );
    }

    public function setSuspended(int $id, bool $suspended): void
    {
        $this->db->execute('UPDATE account.users SET is_suspended = :s WHERE id = :id', ['s' => $suspended, 'id' => $id]);
    }

    public function setRole(int $id, string $role): void
    {
        $this->db->execute('UPDATE account.users SET role = :r WHERE id = :id', ['r' => $role, 'id' => $id]);
    }

    public function setPhone(int $id, string $phone): void
    {
        $this->db->execute('UPDATE account.users SET phone = :phone WHERE id = :id', ['phone' => $phone, 'id' => $id]);
    }

    public function setFullName(int $id, string $fullName): void
    {
        $this->db->execute('UPDATE account.users SET full_name = :name WHERE id = :id', ['name' => $fullName, 'id' => $id]);
    }

    public function touchLastLogin(int $id): void
    {
        $this->db->execute('UPDATE account.users SET last_login_at = now() WHERE id = :id', ['id' => $id]);
    }

    /**
     * The only door that rewrites a password, and it stamps the change on the same row:
     * password_changed_at is what a session check will one day compare a cookie's age
     * against, so a hash that moved without the timestamp would be a half-written change.
     */
    public function updatePasswordHash(int $id, string $passwordHash): void
    {
        $this->db->execute(
            'UPDATE account.users SET password_hash = :hash, password_changed_at = now() WHERE id = :id',
            ['hash' => $passwordHash, 'id' => $id],
        );
    }

    /**
     * The other write to password_hash, for the transparent case: the member proved the
     * password and the digest is being rewritten under a stronger scheme, so nothing about
     * the account changed. It must not stamp password_changed_at — that column is the record
     * of someone changing their password, and a rehash nobody asked for would forge one.
     */
    public function rehashPassword(int $id, string $passwordHash): void
    {
        $this->db->execute(
            'UPDATE account.users SET password_hash = :hash WHERE id = :id',
            ['hash' => $passwordHash, 'id' => $id],
        );
    }

    /** @return list<User> */
    public function recent(int $limit = 50, int $offset = 0): array
    {
        $rows = $this->db->fetchAll(
            'SELECT ' . self::COLUMNS . ' FROM account.users ORDER BY id DESC LIMIT :limit OFFSET :offset',
            ['limit' => $limit, 'offset' => $offset],
        );

        return array_map(static fn (array $row): User => User::fromRow($row), $rows);
    }

    /**
     * Staff directory read (CONTRACTS §4 management). The filter is built once and
     * shared with countSearch() so the page and its total always agree; the hash
     * column is not even named here.
     *
     * @param array{q?: string, role?: string, verified?: ?bool, suspended?: ?bool} $filters
     * @return list<User>
     */
    public function search(array $filters = [], int $limit = 25, int $offset = 0): array
    {
        [$where, $params] = $this->searchWhere($filters);
        $rows = $this->db->fetchAll(
            'SELECT ' . self::STAFF_COLUMNS . ' FROM account.users' . $where .
            ' ORDER BY id DESC LIMIT :limit OFFSET :offset',
            array_merge($params, ['limit' => $limit, 'offset' => $offset]),
        );

        return array_map(static fn (array $row): User => User::fromRow($row), $rows);
    }

    /** @param array{q?: string, role?: string, verified?: ?bool, suspended?: ?bool} $filters */
    public function countSearch(array $filters = []): int
    {
        [$where, $params] = $this->searchWhere($filters);
        $row = $this->db->fetchOne('SELECT count(*) AS total FROM account.users' . $where, $params);

        return (int) ($row['total'] ?? 0);
    }

    /** @param array<string, mixed> $filters @return array{0: string, 1: array<string, mixed>} */
    private function searchWhere(array $filters): array
    {
        $clauses = [];
        $params = [];

        $q = trim((string) ($filters['q'] ?? ''));
        if ($q !== '') {
            $clauses[] = '(lower(email) LIKE :q OR lower(full_name) LIKE :q OR phone LIKE :q)';
            $params['q'] = '%' . strtolower($q) . '%';
        }

        $role = strtolower(trim((string) ($filters['role'] ?? '')));
        if ($role !== '' && in_array($role, User::ROLES, true)) {
            $clauses[] = 'role = :role';
            $params['role'] = $role;
        }

        foreach (['verified' => 'is_verified', 'suspended' => 'is_suspended'] as $key => $column) {
            $value = $filters[$key] ?? null;
            if ($value === null) {
                continue;
            }
            $clauses[] = $column . ' = :' . $key;
            $params[$key] = $value;
        }

        return [$clauses === [] ? '' : ' WHERE ' . implode(' AND ', $clauses), $params];
    }

    /** Idempotent upsert used by src/Console.php seeding. @param array<string, mixed> $data */
    public function upsertByEmail(array $data): User
    {
        $existing = $this->findByEmail((string) $data['email']);
        if ($existing !== null) {
            return $existing;
        }

        try {
            /** @var array{email: string, phone: ?string, password_hash: string, full_name: string, role: string, is_verified: bool} $typed */
            $typed = [
                'email' => (string) $data['email'],
                'phone' => isset($data['phone']) ? (string) $data['phone'] : null,
                'password_hash' => (string) $data['password_hash'],
                'full_name' => (string) $data['full_name'],
                'role' => (string) $data['role'],
                'is_verified' => (bool) ($data['is_verified'] ?? true),
            ];

            return $this->create($typed);
        } catch (DuplicateUserException) {
            // lost a race against a parallel seeder — the row exists, that is all we wanted
            return $this->findByEmail((string) $data['email']) ?? throw new DuplicateUserException('email');
        }
    }
}
