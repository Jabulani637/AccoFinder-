<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;

/**
 * account.passkeys — WebAuthn / passkey credentials tied to a local user.
 */
final class PasskeyRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    /** @return list<array<string, mixed>> */
    public function listForUser(int $userId): array
    {
        $rows = $this->db->fetchAll(
            'SELECT id, user_id, credential_id, public_key, rp_id, counter, transports, created_at, last_used_at
             FROM account.passkeys WHERE user_id = :user_id ORDER BY created_at DESC',
            ['user_id' => $userId],
        );

        return array_map(function (array $row): array {
            $row['transports'] = $this->parsePgTextArray((string) ($row['transports'] ?? ''));

            return $row;
        }, $rows);
    }

    public function findByCredentialId(string $credentialId): ?array
    {
        $row = $this->db->fetchOne(
            'SELECT id, user_id, credential_id, public_key, rp_id, counter, transports, created_at, last_used_at
             FROM account.passkeys WHERE credential_id = :credential_id LIMIT 1',
            ['credential_id' => $credentialId],
        );
        if ($row === null) {
            return null;
        }

        $row['transports'] = $this->parsePgTextArray((string) ($row['transports'] ?? ''));

        return $row;
    }

    /** @param list<string> $transports */
    public function add(int $userId, string $credentialId, string $publicKey, string $rpId, array $transports = []): array
    {
        $this->db->execute(
            'INSERT INTO account.passkeys (user_id, credential_id, public_key, rp_id, transports, counter)
             VALUES (:user_id, :credential_id, :public_key, :rp_id, :transports::text[], 0)
             ON CONFLICT (user_id, credential_id)
             DO UPDATE SET public_key = EXCLUDED.public_key,
                           rp_id = EXCLUDED.rp_id,
                           transports = EXCLUDED.transports,
                           last_used_at = now()',
            [
                'user_id' => $userId,
                'credential_id' => $credentialId,
                'public_key' => $publicKey,
                'rp_id' => $rpId,
                'transports' => $this->pgTextArray($transports),
            ],
        );

        return $this->findByCredentialId($credentialId) ?? [];
    }

    public function remove(int $userId, string $credentialId): int
    {
        $result = $this->db->execute(
            'DELETE FROM account.passkeys WHERE user_id = :user_id AND credential_id = :credential_id',
            ['user_id' => $userId, 'credential_id' => $credentialId],
        );

        return (int) $result;
    }

    /** @param list<string> $transports */
    private function pgTextArray(array $transports): string
    {
        if ($transports === []) {
            return '{}';
        }

        $quoted = array_map(function (string $transport): string {
            $transport = str_replace('"', '""', $transport);

            return '"' . $transport . '"';
        }, $transports);

        return '{' . implode(',', $quoted) . '}';
    }

    /** @return list<string> */
    private function parsePgTextArray(string $value): array
    {
        $value = trim($value);
        if ($value === '' || $value === '{}') {
            return [];
        }

        $inner = trim(substr($value, 1, -1));
        if ($inner === '') {
            return [];
        }

        // The fourth argument is the escape character, and it is spelled out because PHP 8.4 deprecates relying
        // on its default: `str_getcsv(): the $escape parameter must be provided as its default value will change`.
        // '\\' is today's default, so this is a silence, not a behaviour change — and a Postgres text array does
        // use backslash escapes, which is why the empty string would have been the wrong value to pass.
        $parts = str_getcsv($inner, ',', '"', '\\');

        return array_values(array_filter(array_map('trim', $parts), static fn (string $part): bool => $part !== ''));
    }
}
