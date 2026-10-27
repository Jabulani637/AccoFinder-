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
    // Inside the signature so a challenge handle can never be read as any other
    // keyed value this class produces.
    private const CHALLENGE_PREFIX = '2fa-challenge|';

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

    /**
     * A signed handle for a 2FA challenge the member earned with the right password
     * and has not yet answered.
     *
     * The challenge is minted before any session exists, so POST /api/mfa/verify has
     * nothing to look the account up from. Naming the account id in the body instead
     * would put six digits behind a door anybody can knock on, so the id travels
     * inside a value only this server can sign, with its own expiry covered by the
     * signature. With no CF_CODE_SECRET there is no handle, and the challenge stays
     * where it was: unfinishable rather than guessable.
     */
    public function challengeToken(int $userId, int $expiresAt): string
    {
        if ($this->key === null || $userId < 1 || $expiresAt <= time()) {
            return '';
        }

        $message = $userId . '|' . $expiresAt;

        return rtrim(strtr(base64_encode($message), '+/', '-_'), '=') . '.'
            . substr(hash_hmac('sha256', self::CHALLENGE_PREFIX . $message, $this->key), 0, 32);
    }

    /** The account a handle points at; null when it is forged, stale or malformed. */
    public function challengeUser(?string $token): ?int
    {
        if ($this->key === null || !is_string($token) || $token === '') {
            return null;
        }

        [$body, $signature] = array_pad(explode('.', $token, 2), 2, '');
        $message = base64_decode(strtr($body, '-_', '+/'), true);
        if ($message === false || $signature === '') {
            return null;
        }

        $expected = substr(hash_hmac('sha256', self::CHALLENGE_PREFIX . $message, $this->key), 0, 32);
        if (!hash_equals($expected, $signature)) {
            return null;
        }

        [$userId, $expiresAt] = array_pad(explode('|', $message), 2, '');
        if (!ctype_digit($userId) || !ctype_digit($expiresAt) || (int) $expiresAt <= time()) {
            return null;
        }

        return (int) $userId;
    }

    private static function message(int $userId, string $purpose, string $code): string
    {
        return $userId . '|' . $purpose . '|' . $code;
    }
}
