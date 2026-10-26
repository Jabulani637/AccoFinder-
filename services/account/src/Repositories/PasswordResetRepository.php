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
 *
 * A link is single-use and it is spent as part of a larger write: the new password
 * hash, the burned link and the revoked sessions go into the database together
 * (AuthService::resetPassword runs them inside Database::transaction()). Two things
 * make that frame safe against a second request racing through the same link:
 * `openForSpend` locks the row, and `cancelAllForUser` is the burn — an UPDATE that
 * takes every link of that user, including the one just spent, out of play.
 *
 * `attempts` counts submissions that were rejected *after* the link was recognised:
 * a right link with a wrong new password, tried five times, stops being a link.
 * Guessing a token is not what the counter guards (a 256-bit random token has no row
 * to charge), and an expired or already-used link is refused by the WHERE clause
 * without being counted.
 */
final class PasswordResetRepository
{
    public const DEFAULT_MAX_ATTEMPTS = 5;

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

    /**
     * The open row for this token hash, or null when the link is unknown, spent or
     * expired. `FOR UPDATE` holds the row until the surrounding transaction ends, so
     * two tabs on one link cannot both be honoured: the second waits here, then finds
     * the row already used and gets null.
     *
     * Outside a transaction it behaves as a plain read — locking needs an open frame.
     *
     * @return array{token_hash: string, user_id: string, attempts: int, expires_at: string}|null
     */
    public function openForSpend(string $tokenHash): ?array
    {
        return $this->db->fetchOne(
            'SELECT token_hash, user_id, attempts, expires_at
             FROM account.password_resets
             WHERE token_hash = :token_hash AND used_at IS NULL AND expires_at > now()
             FOR UPDATE',
            ['token_hash' => $tokenHash],
        );
    }

    /**
     * Charges one rejected submission to a link and returns the attempts now recorded
     * against it. 0 when the row is no longer open — somebody burned it while this
     * request was being typed.
     */
    public function chargeAttempt(string $tokenHash): int
    {
        $row = $this->db->fetchOne(
            'UPDATE account.password_resets SET attempts = attempts + 1
             WHERE token_hash = :token_hash AND used_at IS NULL
             RETURNING attempts',
            ['token_hash' => $tokenHash],
        );

        return (int) ($row['attempts'] ?? 0);
    }

    /**
     * Burn every open link of a user. Used twice over, for the same reason: issuing a
     * replacement link retires the one it replaces, and a completed reset leaves none
     * standing. Returns how many went out of play.
     */
    public function cancelAllForUser(int $userId): int
    {
        return $this->db->execute(
            'UPDATE account.password_resets SET used_at = now()
             WHERE user_id = :user_id AND used_at IS NULL',
            ['user_id' => $userId],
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

    private static function timestampAfter(int $seconds): string
    {
        $delta = new DateInterval('PT' . max(1, abs($seconds)) . 'S');
        $moment = $seconds >= 0
            ? (new DateTimeImmutable('now'))->add($delta)
            : (new DateTimeImmutable('now'))->sub($delta);

        return $moment->format('Y-m-d H:i:sP');
    }
}
