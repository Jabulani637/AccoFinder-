<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use DateInterval;
use DateTimeImmutable;

/**
 * account.auth_throttle — the counters behind "is this caller blocked?".
 *
 * A bucket is one thing a guesser can keep hitting: the address of an account
 * ('login|account|<email>') or the caller itself ('login|address|<sha256 of ip>').
 * Keeping them as two rows is what makes both answers true at once: a shared
 * carrier-grade NAT address cannot lock a neighbourhood out of somebody's account,
 * and one laptop cannot cycle through a thousand addresses for free.
 *
 * The address goes in hashed because support staff read this table; the account
 * bucket stays readable on purpose, because "who is being attacked" is the first
 * question they have to answer.
 *
 * Rows are deleted rather than aged: a successful sign-in clears the record, so the
 * table only ever holds people who are currently failing.
 */
final class AuthThrottleRepository
{
    public const ACCOUNT_KIND = 'login|account';
    public const ADDRESS_KIND = 'login|address';

    public function __construct(private readonly Database $db)
    {
    }

    public function accountBucket(string $email): string
    {
        return self::ACCOUNT_KIND . '|' . strtolower(trim($email));
    }

    public function addressBucket(string $ip): string
    {
        $ip = trim($ip);
        if ($ip === '') {
            return '';
        }

        return self::ADDRESS_KIND . '|' . substr(hash('sha256', strtolower($ip)), 0, 32);
    }

    /** Seconds this bucket still has to wait; 0 when it is open. */
    public function retryAfter(string $bucket): int
    {
        if ($bucket === '') {
            return 0;
        }

        $row = $this->db->fetchOne(
            'SELECT CEIL(EXTRACT(EPOCH FROM (blocked_until - now())))::int AS wait_seconds
             FROM account.auth_throttle
             WHERE bucket = :bucket AND blocked_until > now()',
            ['bucket' => $bucket],
        );

        return max(0, (int) ($row['wait_seconds'] ?? 0));
    }

    /**
     * Charges one failed try and returns the count now recorded plus, when that count
     * crossed the cap, the seconds left before the bucket opens again.
     *
     * An expired window restarts the count rather than adding to it: three typos this
     * week and one today must not be remembered as four. A bucket that is already
     * blocked keeps its original deadline, so hammering a locked account cannot push
     * the lockout further out.
     *
     * @return array{attempts: int, retry_after: int}
     */
    public function registerFailure(string $bucket, int $windowSeconds, int $maxAttempts, int $blockSeconds): array
    {
        if ($bucket === '') {
            return ['attempts' => 0, 'retry_after' => 0];
        }

        $this->db->execute(
            'DELETE FROM account.auth_throttle
             WHERE bucket = :bucket AND blocked_until IS NULL AND first_attempt_at < :window_start',
            ['bucket' => $bucket, 'window_start' => self::timestampAfter(-abs($windowSeconds))],
        );

        $row = $this->db->fetchOne(
            'INSERT INTO account.auth_throttle (bucket, attempts, first_attempt_at, last_attempt_at, blocked_until)
             VALUES (:bucket, 1, now(), now(), NULL)
             ON CONFLICT (bucket) DO UPDATE
               SET attempts = account.auth_throttle.attempts + 1,
                   last_attempt_at = now(),
                   blocked_until = CASE
                     WHEN account.auth_throttle.blocked_until > now() THEN account.auth_throttle.blocked_until
                     WHEN account.auth_throttle.attempts + 1 >= :max_attempts THEN :block_until
                     ELSE NULL
                   END
             RETURNING attempts,
                       CEIL(EXTRACT(EPOCH FROM (blocked_until - now())))::int AS retry_after',
            [
                'bucket' => $bucket,
                'max_attempts' => max(1, $maxAttempts),
                'block_until' => self::timestampAfter($blockSeconds),
            ],
        );

        return [
            'attempts' => (int) ($row['attempts'] ?? 1),
            'retry_after' => max(0, (int) ($row['retry_after'] ?? 0)),
        ];
    }

    /** A proven caller has nothing left to answer for. */
    public function clear(string $bucket): void
    {
        if ($bucket === '') {
            return;
        }

        $this->db->execute('DELETE FROM account.auth_throttle WHERE bucket = :bucket', ['bucket' => $bucket]);
    }

    /** Absolute timestamptz string |$seconds| from now (past when negative). */
    private static function timestampAfter(int $seconds): string
    {
        $delta = new DateInterval('PT' . max(1, abs($seconds)) . 'S');
        $moment = $seconds >= 0
            ? (new DateTimeImmutable('now'))->add($delta)
            : (new DateTimeImmutable('now'))->sub($delta);

        return $moment->format('Y-m-d H:i:sP');
    }
}
