<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * The keyed representation of a verification code (a 6-digit OTP).
 *
 * The database column holds hex(hmac_sha256(key, user_id | purpose | digits)) and
 * nothing else: the digits themselves are never stored, so a read of
 * account.otp_codes — a backup, a replica, an attacker with SELECT — gives a
 * value that cannot be replayed without also holding CF_CODE_SECRET, which lives
 * outside the database in services/account/.env / the app settings.
 *
 * Two properties the sha256-of-a-6-digit-code alternative would not have:
 *   · the input space is 10^6, so an unkeyed digest is exhaustible offline. A key
 *     turns a stolen table into nothing usable.
 *   · the user id and purpose are inside the message, so one member's row cannot
 *     verify against another member's, and a verify_email code cannot be offered
 *     to the login_2fa door.
 *
 * Generation: `openssl rand -hex 32` (any other 32+ character secret works).
 */
final class CodeHash
{
    public const DIGITS = 6;
    public const MIN_SECRET_BYTES = 32;

    private function __construct(private readonly ?string $key)
    {
    }

    public static function fromConfig(Config $config): self
    {
        $secret = $config->string('CF_CODE_SECRET', '');
        $key = self::normalize($secret);

        return new self($key);
    }

    /**
     * Hex of the right length is decoded, so the env value reads like the other
     * keys; anything else is used as its bytes provided it is long enough to be a
     * key rather than a typo.
     */
    private static function normalize(string $secret): ?string
    {
        $secret = trim($secret);
        if ($secret === '') {
            return null;
        }

        if (strlen($secret) === 64 && ctype_xdigit($secret)) {
            $decoded = hex2bin($secret);

            return $decoded === false ? null : $decoded;
        }

        return strlen($secret) >= self::MIN_SECRET_BYTES ? $secret : null;
    }

    public function configured(): bool
    {
        return $this->key !== null;
    }

    /** @return string the value to store in account.otp_codes.code_hash */
    public function hash(int $userId, string $purpose, string $code): string
    {
        if ($this->key === null) {
            throw new HttpException(500, 'code_secret_not_configured',
                'CF_CODE_SECRET is missing from services/account/.env (generate it with "openssl rand -hex 32"), '
                . 'so verification codes cannot be stored or checked.');
        }

        return hash_hmac('sha256', self::message($userId, $purpose, $code), $this->key);
    }

    /** Constant-time compare of a submitted code against the stored digest. */
    public function matches(string $storedHash, int $userId, string $purpose, string $code): bool
    {
        if ($this->key === null || $storedHash === '') {
            return false;
        }

        return hash_equals($storedHash, $this->hash($userId, $purpose, $code));
    }

    /** A user-entered code is six digits, nothing else. */
    public static function isWellFormed(?string $code): bool
    {
        return is_string($code) && preg_match('/^\d{' . self::DIGITS . '}$/', $code) === 1;
    }

    private static function message(int $userId, string $purpose, string $code): string
    {
        return $userId . '|' . $purpose . '|' . $code;
    }
}
