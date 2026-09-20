<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * AES-256-GCM envelope for the one column that must never sit in the database as
 * text: a tenant's national ID number.
 *
 * Container: "v1:base64(iv):base64(tag):base64(ciphertext)". The additional
 * authenticated data carries the row owner's user id, so a ciphertext copied
 * onto another member's row fails its tag check instead of decrypting to
 * someone else's identity.
 *
 * The key is CF_IDENTITY_KEY in services/account/.env — 32 bytes of hex, the
 * same file Twilio's credentials live in, so it never leaves this service.
 */
final class Crypto
{
    private const VERSION = 'v1';
    private const CIPHER = 'aes-256-gcm';
    private const IV_BYTES = 12;
    private const TAG_BYTES = 16;

    private function __construct(private readonly ?string $key)
    {
    }

    public static function fromConfig(Config $config): self
    {
        $hex = strtolower(trim($config->string('CF_IDENTITY_KEY', '')));
        $key = (strlen($hex) === 64 && ctype_xdigit($hex)) ? hex2bin($hex) : null;

        return new self($key === false ? null : $key);
    }

    public function configured(): bool
    {
        return $this->key !== null;
    }

    /** @param string $context whose record this is — baked into the auth tag */
    public function encrypt(string $plaintext, string $context): string
    {
        $this->requireKey();

        $iv = random_bytes(self::IV_BYTES);
        $tag = '';
        $ciphertext = openssl_encrypt($plaintext, self::CIPHER, $this->key, OPENSSL_RAW_DATA, $iv, $tag, self::aad($context), self::TAG_BYTES);
        if ($ciphertext === false || strlen($tag) !== self::TAG_BYTES) {
            throw new HttpException(500, 'identity_crypto_failed', 'That detail could not be secured. Try again.');
        }

        return implode(':', [self::VERSION, base64_encode($iv), base64_encode($tag), base64_encode($ciphertext)]);
    }

    /** @return string|null null when the envelope is missing, foreign or corrupt */
    public function decrypt(string $envelope, string $context): ?string
    {
        if ($envelope === '' || $this->key === null) {
            return null;
        }

        $parts = explode(':', $envelope);
        if (count($parts) !== 4 || $parts[0] !== self::VERSION) {
            return null;
        }

        [$iv, $tag, $ciphertext] = [base64_decode($parts[1], true), base64_decode($parts[2], true), base64_decode($parts[3], true)];
        if ($iv === false || $tag === false || $ciphertext === false || strlen($iv) !== self::IV_BYTES || strlen($tag) !== self::TAG_BYTES) {
            return null;
        }

        $plaintext = openssl_decrypt($ciphertext, self::CIPHER, $this->key, OPENSSL_RAW_DATA, $iv, $tag, self::aad($context));

        return $plaintext === false ? null : $plaintext;
    }

    private static function aad(string $context): string
    {
        return 'accofinder.tenant_id_number:' . $context;
    }

    private function requireKey(): void
    {
        if ($this->key === null) {
            throw new HttpException(500, 'identity_crypto_not_configured',
                'CF_IDENTITY_KEY is missing from services/account/.env, so ID numbers cannot be stored.');
        }
    }
}
