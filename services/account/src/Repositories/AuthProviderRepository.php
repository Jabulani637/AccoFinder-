<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;

/**
 * account.auth_providers — local-account-first social identity linking.
 * Provider rows are never a root identity; they always attach to an existing user.
 */
final class AuthProviderRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    /** @return list<array<string, mixed>> */
    public function listForUser(int $userId): array
    {
        return $this->db->fetchAll(
            'SELECT id, user_id, provider, provider_user_id, email, email_verified, access_token_enc, refresh_token_enc, created_at, last_used_at
             FROM account.auth_providers WHERE user_id = :user_id ORDER BY provider ASC',
            ['user_id' => $userId],
        );
    }

    public function findForUser(int $userId, string $provider): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, user_id, provider, provider_user_id, email, email_verified, access_token_enc, refresh_token_enc, created_at, last_used_at
             FROM account.auth_providers WHERE user_id = :user_id AND provider = :provider LIMIT 1',
            ['user_id' => $userId, 'provider' => $provider],
        );
    }

    public function findByProviderUserId(string $provider, string $providerUserId): ?array
    {
        return $this->db->fetchOne(
            'SELECT id, user_id, provider, provider_user_id, email, email_verified, access_token_enc, refresh_token_enc, created_at, last_used_at
             FROM account.auth_providers WHERE provider = :provider AND provider_user_id = :provider_user_id LIMIT 1',
            ['provider' => $provider, 'provider_user_id' => $providerUserId],
        );
    }

    /**
     * Upsert provider credentials tied to a local user.
     * @param array<string, mixed> $data
     */
    public function upsert(int $userId, array $data): array
    {
        $this->db->execute(
            'INSERT INTO account.auth_providers (user_id, provider, provider_user_id, email, email_verified, access_token_enc, refresh_token_enc, last_used_at)
             VALUES (:user_id, :provider, :provider_user_id, :email, :email_verified, :access_token_enc, :refresh_token_enc, now())
             ON CONFLICT (provider, provider_user_id)
             DO UPDATE SET user_id = EXCLUDED.user_id,
                           email = EXCLUDED.email,
                           email_verified = EXCLUDED.email_verified,
                           access_token_enc = EXCLUDED.access_token_enc,
                           refresh_token_enc = EXCLUDED.refresh_token_enc,
                           last_used_at = now()',
            [
                'user_id' => $userId,
                'provider' => (string) ($data['provider'] ?? ''),
                'provider_user_id' => (string) ($data['provider_user_id'] ?? ''),
                'email' => (string) ($data['email'] ?? ''),
                'email_verified' => (bool) ($data['email_verified'] ?? false),
                'access_token_enc' => (string) ($data['access_token_enc'] ?? ''),
                'refresh_token_enc' => (string) ($data['refresh_token_enc'] ?? ''),
            ],
        );

        return $this->findByProviderUserId((string) ($data['provider'] ?? ''), (string) ($data['provider_user_id'] ?? '')) ?? [];
    }

    public function deleteForUser(int $userId, string $provider): int
    {
        $result = $this->db->execute(
            'DELETE FROM account.auth_providers WHERE user_id = :user_id AND provider = :provider',
            ['user_id' => $userId, 'provider' => $provider],
        );

        return (int) $result;
    }
}
