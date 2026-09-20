<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use AccoFinder\Core\SessionToken;
use AccoFinder\Models\User;
use DateInterval;
use DateTimeImmutable;

/**
 * account.sessions — server-side sessions only, no JWT (ARCHITECTURE §2).
 * token_hash holds sha256(cookie value); the raw token is never stored.
 */
final class SessionRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    public function create(string $tokenHash, int $userId, DateTimeImmutable $expiresAt, string $userAgent): void
    {
        $this->db->execute(
            'INSERT INTO account.sessions (token_hash, user_id, expires_at, last_seen_at, user_agent)
             VALUES (:token_hash, :user_id, :expires_at, now(), :user_agent)',
            [
                'token_hash' => $tokenHash,
                'user_id' => $userId,
                'expires_at' => $expiresAt->format('Y-m-d H:i:sP'),
                'user_agent' => $userAgent,
            ],
        );
    }

    /**
     * CONTRACTS.md §1 validation query (plus the sliding last_seen_at write).
     * §1 writes `encode(sha256($1::bytea),'hex')`, i.e. sha256 over the ASCII bytes
     * of the cookie value; convert_to(:token,'UTF8') is that same text->bytea cast
     * spelled explicitly, and matches SessionToken::hash() on the PHP side.
     *
     * @return array{user: User, token_hash: string}|null
     */
    public function validate(?string $rawToken, bool $slide = true): ?array
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return null;
        }

        $row = $this->db->fetchOne(
            'SELECT u.id, u.email, u.full_name, u.role, u.is_verified, u.is_suspended, s.token_hash, s.expires_at
             FROM account.sessions s
             JOIN account.users u ON u.id = s.user_id
             WHERE s.token_hash = encode(sha256(convert_to(:token, \'UTF8\')), \'hex\')
               AND s.expires_at > now()',
            ['token' => strtolower($rawToken)],
        );

        if ($row === null) {
            return null;
        }

        if ($slide) {
            // sliding liveness: only write when the previous touch is >30 s old
            $this->db->execute(
                'UPDATE account.sessions SET last_seen_at = now()
                 WHERE token_hash = :hash AND last_seen_at < now() - interval \'30 seconds\'',
                ['hash' => $row['token_hash']],
            );
        }

        return ['user' => User::fromRow($row), 'token_hash' => (string) $row['token_hash']];
    }

    public function deleteByToken(?string $rawToken): bool
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return false;
        }

        return $this->db->execute(
            'DELETE FROM account.sessions WHERE token_hash = :hash',
            ['hash' => SessionToken::hash($rawToken)],
        ) > 0;
    }

    /** Hard invalidation of every device for a user (used by Console / future password change). */
    public function deleteAllForUser(int $userId): int
    {
        return $this->db->execute('DELETE FROM account.sessions WHERE user_id = :id', ['id' => $userId]);
    }

    public function deleteExpired(): int
    {
        return $this->db->execute('DELETE FROM account.sessions WHERE expires_at <= now()');
    }

    public function newExpiry(int $days): DateTimeImmutable
    {
        return (new DateTimeImmutable('now'))->add(new DateInterval('P' . max(1, $days) . 'D'));
    }

    /** @return list<array<string, mixed>> */
    public function activeForUser(int $userId): array
    {
        return $this->db->fetchAll(
            'SELECT token_hash, created_at, expires_at, last_seen_at, user_agent
             FROM account.sessions WHERE user_id = :id AND expires_at > now() ORDER BY created_at DESC',
            ['id' => $userId],
        );
    }
}
