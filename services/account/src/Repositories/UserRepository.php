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
    /** The desks last_desk may name — kept in step with the CHECK constraint on the column. */
    public const DESKS = ['web', 'portal', 'provider', 'ops', 'staff'];

    /**
     * can_host / can_provider / last_desk are named here because every read that builds a session has to
     * see them: User::capabilities() derives the desk list from the two flags, and a projection that left a
     * column out would silently mint a session with no host portal for somebody who has one.
     */
    private const COLUMNS = 'id, email, phone, password_hash, full_name, role, is_verified, is_suspended, '
        . 'can_host, can_provider, last_desk, avatar_seed, created_at, last_login_at';

    /** search() projection: everything a back-office read needs, credential column left out. */
    private const STAFF_COLUMNS = 'id, email, phone, full_name, role, is_verified, is_suspended, '
        . 'can_host, can_provider, last_desk, avatar_seed, created_at, last_login_at';

    /**
     * How many ids an `ids` filter honours. It matches the §4 directory's own `per_page` ceiling on purpose:
     * a batch larger than one page would answer with a subset of what it was asked for, and a caller that
     * reads "granted" out of a list it believes is complete would then hide somebody over a paging detail.
     */
    public const SEARCH_BATCH = 100;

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

    /**
     * The grant write. `role` is not touched here: the service that calls this decides whether the legacy
     * mirror moves with it, because the mirror is a compatibility rule about eight columns in nine other
     * services and not a fact about this row (brief §3). A grant is only ever added or removed by an
     * approval decision — no role write anywhere can widen or narrow what this sets.
     *
     * @param array{host?: bool, provider?: bool} $grants
     */
    public function setCapabilities(int $id, array $grants): void
    {
        $sets = [];
        $params = ['id' => $id];
        foreach (['host' => 'can_host', 'provider' => 'can_provider'] as $key => $column) {
            if (!array_key_exists($key, $grants)) {
                continue;
            }
            $sets[] = $column . ' = :' . $key;
            $params[$key] = (bool) $grants[$key];
        }
        if ($sets === []) {
            return;
        }

        $this->db->execute('UPDATE account.users SET ' . implode(', ', $sets) . ' WHERE id = :id', $params);
    }

    /**
     * Remembering which desk a member was last working in, so a person who hosts in the morning and
     * rents in the evening does not land somewhere they did not ask for. Guarded by the column's own
     * CHECK, so a typo in a caller is a 500 rather than a silently unwritten preference.
     */
    public function setLastDesk(int $id, string $desk): void
    {
        if (!in_array($desk, self::DESKS, true)) {
            return;
        }

        $this->db->execute('UPDATE account.users SET last_desk = :d WHERE id = :id', ['d' => $desk, 'id' => $id]);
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
     * @param array{q?: string, role?: string, capability?: string, verified?: ?bool, suspended?: ?bool, ids?: list<int>|string} $filters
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

    /** @param array{q?: string, role?: string, capability?: string, verified?: ?bool, suspended?: ?bool, ids?: list<int>|string} $filters */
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

        /* #59, and the reason the back office lists people by desk rather than by label: "who may host" is a
           question the grants answer now. A directory filtered on `role = 'landlord'` returns a member whose host
           desk a reviewer has withdrawn, and leaves out the person approved after sign-up whose row still reads
           `seeker` — so staff's pick-list and ops's support picker each got a list that disagreed with the door
           those same accounts open.

           Unlike User::hosts(), the SQL consults the column and nothing else, and that is not an oversight of the
           mirror arm: `can_host` is `BOOLEAN NOT NULL DEFAULT false` (db/schema.sql:42) and 2026-12-15-role-grants.sql
           §5 backfills every existing landlord, so a *row* always carries a definite answer. The model's `??` exists
           for the other case — an actor array assembled by a caller that never read the column — and a directory
           read always reads it (STAFF_COLUMNS). Asking the word here would also be the exact leak brief §3 names:
           role='landlord' with can_host=false is a revocation waiting to be re-granted, not a host. staff/admin/ops
           have no column, so those three arms must compare roles: there the word *is* the grant.

           The five tokens below are the whole list capabilities() publishes, so a filter cannot ask for a desk the
           payload does not carry. An unrecognised value is ignored the way an unrecognised `role` is: it is a
           caller's typo on a back-office read, not a request for a different population. */
        $capability = strtolower(trim((string) ($filters['capability'] ?? '')));
        if ($capability === 'host') {
            $clauses[] = 'can_host = true';
        } elseif ($capability === 'provider') {
            $clauses[] = 'can_provider = true';
        } elseif ($capability === 'staff') {
            $clauses[] = "role IN ('staff', 'admin')";
        } elseif ($capability === 'admin') {
            $clauses[] = "role = 'admin'";
        } elseif ($capability === 'ops') {
            $clauses[] = "role IN ('manager', 'housekeeper', 'agency')";
        }

        foreach (['verified' => 'is_verified', 'suspended' => 'is_suspended'] as $key => $column) {
            $value = $filters[$key] ?? null;
            if ($value === null) {
                continue;
            }
            $clauses[] = $column . ' = :' . $key;
            $params[$key] = $value;
        }

        // A batch read by id: "of these people on my page, who holds what". A desk that has already selected a
        // page of rows needs their grants to list them honestly — provider's host-facing picker (roles brief §6)
        // has sixty user ids and no way to know which of them a reviewer has since revoked. Without this the
        // only shape available is one call per row, on the busiest read that desk has.
        $ids = $filters['ids'] ?? [];
        if (is_string($ids)) {
            $ids = preg_split('/[\s,]+/', trim($ids), -1, PREG_SPLIT_NO_EMPTY) ?: [];
        }
        $wanted = [];
        foreach ((array) $ids as $raw) {
            $id = (int) $raw;
            if ($id <= 0 || in_array($id, $wanted, true)) {
                continue;
            }
            if (count($wanted) >= self::SEARCH_BATCH) {
                break;
            }
            $wanted[] = $id;
        }
        if ($wanted !== []) {
            // One placeholder per id. Database.php sets ATTR_EMULATE_PREPARES => false, so PDO sends the parameter
            // to Postgres as a scalar and an array bound to a single placeholder fails outright rather than
            // expanding — the indexed names are what the driver needs, not a style choice.
            $placeholders = [];
            foreach ($wanted as $index => $id) {
                $key = 'batch_' . $index;
                $placeholders[] = ':' . $key;
                $params[$key] = $id;
            }
            $clauses[] = 'id IN (' . implode(', ', $placeholders) . ')';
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
