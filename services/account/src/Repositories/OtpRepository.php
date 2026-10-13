<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use DateInterval;
use DateTimeImmutable;

/**
 * account.otp_codes — verification codes (email + phone). Rows are single-use:
 * consuming sets consumed_at, it never deletes, so the audit trail survives.
 */
final class OtpRepository
{
    public const CHANNELS = ['email', 'sms'];
    public const PURPOSES = ['verify_phone', 'verify_email', 'login_2fa', 'reset_password'];

    public function __construct(private readonly Database $db)
    {
    }

    public function create(
        int $userId,
        string $channel,
        string $purpose,
        string $code,
        int $expiresInSeconds,
    ): int {
        $id = $this->db->fetchOne(
            'INSERT INTO account.otp_codes (user_id, channel, purpose, code, expires_at)
             VALUES (:user_id, :channel, :purpose, :code, :expires_at)
             RETURNING id',
            [
                'user_id' => $userId,
                'channel' => $channel,
                'purpose' => $purpose,
                'code' => $code,
                'expires_at' => self::timestampAfter($expiresInSeconds),
            ],
        );

        return (int) ($id['id'] ?? 0);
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

    /** Newest unconsumed, unexpired code for a user+purpose+code combination. */
    public function findActiveMatch(int $userId, string $purpose, string $code): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, user_id, channel, purpose, code, expires_at, created_at
             FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose AND code = :code
               AND consumed_at IS NULL AND expires_at > now()
             ORDER BY id DESC LIMIT 1',
            ['user_id' => $userId, 'purpose' => $purpose, 'code' => $code],
        );
    }

    /** Newest still-open code for a user+purpose, whatever its digits are. */
    public function findLatestActive(int $userId, string $purpose): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, user_id, channel, purpose, code, expires_at, created_at
             FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose
               AND consumed_at IS NULL AND expires_at > now()
             ORDER BY id DESC LIMIT 1',
            ['user_id' => $userId, 'purpose' => $purpose],
        );
    }

    public function consume(int $otpId): void
    {
        $this->db->execute(
            'UPDATE account.otp_codes SET consumed_at = now() WHERE id = :id AND consumed_at IS NULL',
            ['id' => $otpId],
        );
    }

    /** Invalidate outstanding codes of a purpose (e.g. after a successful verify). */
    public function cancelAll(int $userId, string $purpose): void
    {
        $this->db->execute(
            'UPDATE account.otp_codes SET consumed_at = now()
             WHERE user_id = :user_id AND purpose = :purpose AND consumed_at IS NULL',
            ['user_id' => $userId, 'purpose' => $purpose],
        );
    }

    /** Rough resend throttle: how many codes were issued for this purpose in the last minute. */
    public function countRecent(int $userId, string $purpose, int $withinSeconds = 60): int
    {
        $row = $this->db->fetchOne(
            'SELECT count(*) AS n FROM account.otp_codes
             WHERE user_id = :user_id AND purpose = :purpose AND created_at > :since',
            ['user_id' => $userId, 'purpose' => $purpose, 'since' => self::timestampAfter(-abs($withinSeconds))],
        );

        return (int) ($row['n'] ?? 0);
    }
}
