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

    /**
     * @param string|null $familyTokenHash the session a sign-in started with, when this row is a
     *                                     second one handed to another host by a sign-in ticket.
     *                                     Null means this row starts its own family.
     */
    public function create(
        string $tokenHash,
        int $userId,
        DateTimeImmutable $expiresAt,
        string $userAgent,
        ?string $familyTokenHash = null,
    ): void {
        $this->db->execute(
            'INSERT INTO account.sessions (token_hash, user_id, expires_at, last_seen_at, user_agent, family_token_hash)
             VALUES (:token_hash, :user_id, :expires_at, now(), :user_agent, :family)',
            [
                'token_hash' => $tokenHash,
                'user_id' => $userId,
                'expires_at' => $expiresAt->format('Y-m-d H:i:sP'),
                'user_agent' => $userAgent,
                'family' => $familyTokenHash ?? $tokenHash,
            ],
        );
    }

    /**
     * CONTRACTS.md §1 validation query (plus the sliding last_seen_at write).
     * §1 writes `encode(sha256($1::bytea),'hex')`, i.e. sha256 over the ASCII bytes
     * of the cookie value; convert_to(:token,'UTF8') is that same text->bytea cast
     * spelled explicitly, and matches SessionToken::hash() on the PHP side.
     *
     * @return array{user: User, token_hash: string, family_token_hash: string}|null
     */
    public function validate(?string $rawToken, bool $slide = true): ?array
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return null;
        }

        $row = $this->db->fetchOne(
            // The three grant columns are named because this is the projection every other desk reads:
            // /api/session/validate returns User::toSessionArray(), and a column left out of the SELECT would
            // come back as can_host=false for a landlord who has been approved — the desk would only open for
            // accounts whose legacy role mirror still said `landlord`, which is exactly the split a grant is
            // supposed to end.
            'SELECT u.id, u.email, u.full_name, u.role, u.is_verified, u.is_suspended,
                    u.can_host, u.can_provider, u.last_desk,
                    s.token_hash, COALESCE(s.family_token_hash, s.token_hash) AS family_token_hash,
                    s.expires_at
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

        return [
            'user' => User::fromRow($row),
            'token_hash' => (string) $row['token_hash'],
            'family_token_hash' => (string) $row['family_token_hash'],
        ];
    }

    /**
     * POST /api/logout. Deletes the whole family, not just the row the incoming cookie names:
     * a sign-in ticket hands a second host a second session row, and "logged out" has to mean
     * both of them are dead. Either member can start the teardown, so the head is resolved from
     * the row first and then matched against every row that belongs to it.
     */
    public function deleteByToken(?string $rawToken): bool
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return false;
        }

        return $this->db->execute(
            'DELETE FROM account.sessions
             WHERE token_hash = :hash
                OR COALESCE(family_token_hash, token_hash) IN (
                     SELECT COALESCE(family_token_hash, token_hash)
                     FROM account.sessions
                     WHERE token_hash = :hash
                   )',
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
