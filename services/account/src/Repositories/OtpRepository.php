<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use DateInterval;
use DateTimeImmutable;

/**
 * account.otp_codes — verification codes (email + phone). Rows are single-use:
 * consuming sets consumed_at, it never deletes, so the audit trail survives.
 *
 * What the database holds about a code is its keyed digest (Core/CodeHash) and its
 * attempt counters, never the digits. The matching therefore happens by name: the
 * caller asks for the newest open code of a user+purpose, and this class answers
 * whether a consumption may happen at all. Both of those writes are single
 * statements with the eligibility rules in their WHERE clause, so two requests
 * racing on the same code cannot both be honoured.
 */
final class OtpRepository
{
    public const CHANNELS = ['email', 'sms'];
    public const PURPOSES = ['verify_phone', 'verify_email', 'login_2fa', 'reset_password'];
    public const DEFAULT_MAX_ATTEMPTS = 5;

    private const COLUMNS = 'id, user_id, channel, purpose, code_hash, attempts, max_attempts, expires_at, created_at';

    public function __construct(private readonly Database $db)
    {
    }

    /** |$codeHash| is Core/CodeHash::hash() of the digits, never the digits themselves. */
    public function create(
        int $userId,
        string $channel,
        string $purpose,
        string $codeHash,
        int $expiresInSeconds,
        int $maxAttempts = self::DEFAULT_MAX_ATTEMPTS,
    ): int {
        $row = $this->db->fetchOne(
            'INSERT INTO account.otp_codes (user_id, channel, purpose, code_hash, expires_at, max_attempts)
             VALUES (:user_id, :channel, :purpose, :code_hash, :expires_at, :max_attempts)
             RETURNING id',
            [
                'user_id' => $userId,
                'channel' => $channel,
                'purpose' => $purpose,
                'code_hash' => $codeHash,
                'expires_at' => self::timestampAfter($expiresInSeconds),
                'max_attempts' => max(1, $maxAttempts),
            ],
        );

        return (int) ($row['id'] ?? 0);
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

    /** Newest still-open code for a user+purpose, whatever its digits are. */
    public function findLatestActive(int $userId, string $purpose): ?array
    {
        return $this->db->fetchOne(
            'SELECT ' . self::COLUMNS . '
             FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose
               AND consumed_at IS NULL AND expires_at > now()
             ORDER BY id DESC LIMIT 1',
            ['user_id' => $userId, 'purpose' => $purpose],
        );
    }

    /**
     * Marks one code used. False means somebody else got there first, or the row
     * expired or ran out of attempts while this request was in flight — in every
     * case the code is not spendable and the caller must not sign anyone in.
     */
    public function consume(int $otpId): bool
    {
        return $this->db->execute(
            'UPDATE account.otp_codes SET consumed_at = now()
             WHERE id = :id AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts',
            ['id' => $otpId],
        ) === 1;
    }

    /**
     * Charges one wrong try to a code and returns the attempts now recorded against
     * it. 0 when the row is no longer open (consumed, expired or already locked).
     */
    public function registerFailedAttempt(int $otpId): int
    {
        $row = $this->db->fetchOne(
            'UPDATE account.otp_codes SET attempts = attempts + 1
             WHERE id = :id AND consumed_at IS NULL AND expires_at > now()
             RETURNING attempts',
            ['id' => $otpId],
        );

        return (int) ($row['attempts'] ?? 0);
    }

    /**
     * Invalidate outstanding codes of a purpose — after a successful verify, and on
     * the fifth wrong try, when a code must stop being guessable at all. Returns the
     * number of codes taken out of play.
     */
    public function cancelAll(int $userId, string $purpose): int
    {
        return $this->db->execute(
            'UPDATE account.otp_codes SET consumed_at = now()
             WHERE user_id = :user_id AND purpose = :purpose AND consumed_at IS NULL',
            ['user_id' => $userId, 'purpose' => $purpose],
        );
    }

    /** Rough resend throttle: how many codes were issued for this purpose in the last window. */
    public function countRecent(int $userId, string $purpose, int $withinSeconds = 60): int
    {
        $row = $this->db->fetchOne(
            'SELECT count(*) AS n FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose AND created_at > :since',
            ['user_id' => $userId, 'purpose' => $purpose, 'since' => self::timestampAfter(-abs($withinSeconds))],
        );

        return (int) ($row['n'] ?? 0);
    }

    /**
     * Seconds until this user+purpose has a free place in the resend window, which is
     * when the oldest code still counted inside it ages out. The screen's countdown
     * reads this rather than being handed the window length: a member who came back
     * halfway through has a shorter wait than one who has not asked yet.
     */
    public function waitUntilSlot(int $userId, string $purpose, int $windowSeconds): int
    {
        $row = $this->db->fetchOne(
            "SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM (
                        min(created_at) + (CAST(:window AS int) * interval '1 second')) - now())))::int AS wait
             FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose AND created_at > :since",
            [
                'window' => abs($windowSeconds),
                'user_id' => $userId,
                'purpose' => $purpose,
                'since' => self::timestampAfter(-abs($windowSeconds)),
            ],
        );

        return max(0, (int) ($row['wait'] ?? 0));
    }
}
