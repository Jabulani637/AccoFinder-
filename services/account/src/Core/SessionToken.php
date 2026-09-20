<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Session token minting (CONTRACTS.md §1): the cookie carries 64 hex chars
 * (256 bits of entropy) and the database stores only sha256(cookie) — a stolen
 * sessions row can therefore never be replayed as a cookie.
 */
final class SessionToken
{
    public const LENGTH = 64;

    private function __construct()
    {
    }

    /** 32 random bytes rendered as 64 lowercase hex characters. */
    public static function generate(): string
    {
        return bin2hex(random_bytes(32));
    }

    public static function hash(string $rawToken): string
    {
        return hash('sha256', $rawToken);
    }

    public static function isWellFormed(?string $rawToken): bool
    {
        return is_string($rawToken)
            && strlen($rawToken) === self::LENGTH
            && ctype_xdigit($rawToken);
    }

    public static function matches(string $rawToken, string $storedHash): bool
    {
        return hash_equals($storedHash, self::hash($rawToken));
    }

    /** 6-digit numeric OTP (used by the phone/email verification stubs). */
    public static function numericCode(int $digits = 6): string
    {
        $max = (10 ** $digits) - 1;

        return str_pad((string) random_int(0, $max), $digits, '0', STR_PAD_LEFT);
    }
}
