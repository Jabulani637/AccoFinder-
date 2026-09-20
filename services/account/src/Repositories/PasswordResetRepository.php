<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use DateInterval;
use DateTimeImmutable;

/**
 * account.password_resets — one row per reset link. The raw token only ever
 * exists inside the emailed URL; here it lives as its sha256 hash, the same way
 * sessions store their cookie value, so a leaked table cannot reset anything.
 */
final class PasswordResetRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    public function create(string $tokenHash, int $userId, int $expiresInSeconds, string $createdIp): void
    {
        $this->db->execute(
            'INSERT INTO account.password_resets (token_hash, user_id, expires_at, created_ip)
             VALUES (:token_hash, :user_id, :expires_at, :created_ip)',
            [
                'token_hash' => $tokenHash,
                'user_id' => $userId,
                'expires_at' => self::timestampAfter($expiresInSeconds),
                'created_ip' => $createdIp,
            ],
        );
    }

    /** The row for a hash that has neither been used nor expired, or null. */
    public function findValid(string $tokenHash): ?array
    {
        return $this->db->fetchOne(
            'SELECT token_hash, user_id, expires_at, used_at, created_at
             FROM account.password_resets
             WHERE token_hash = :token_hash AND used_at IS NULL AND expires_at > now()',
            ['token_hash' => $tokenHash],
        );
    }

    public function markUsed(string $tokenHash): void
    {
        $this->db->execute(
            'UPDATE account.password_resets SET used_at = now() WHERE token_hash = :token_hash AND used_at IS NULL',
            ['token_hash' => $tokenHash],
        );
    }

    /** Resend throttle: links issued for this user inside the window. */
    public function countRecent(int $userId, int $withinSeconds): int
    {
        $row = $this->db->fetchOne(
            'SELECT count(*) AS n FROM account.password_resets
             WHERE user_id = :user_id AND created_at > :since',
            ['user_id' => $userId, 'since' => self::timestampAfter(-abs($withinSeconds))],
        );

        return (int) ($row['n'] ?? 0);
    }

    /** Used by reset: a new password invalidates every outstanding link. */
    public function cancelAllForUser(int $userId): void
    {
        $this->db->execute(
            'UPDATE account.password_resets SET used_at = now()
             WHERE user_id = :user_id AND used_at IS NULL',
            ['user_id' => $userId],
        );
    }

    private static function timestampAfter(int $seconds): string
    {
        $delta = new DateInterval('PT' . max(1, abs($seconds)) . 'S');
        $moment = $seconds >= 0
            ? (new DateTimeImmutable('now'))->add($delta)
            : (new DateTimeImmutable('now'))->sub($delta);

        return $moment->format('Y-m-d H:i:sP');
    }
}
