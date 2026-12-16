<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;

/**
 * account.user_mfa — enabled/required state for per-user MFA.
 */
final class UserMfaRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    public function get(int $userId): ?array
    {
        $row = $this->db->fetchOne(
            'SELECT user_id, is_enabled, required_for_roles, default_channel, backup_sms_enabled, last_verified_at, created_at, updated_at
             FROM account.user_mfa WHERE user_id = :user_id LIMIT 1',
            ['user_id' => $userId],
        );
        if ($row === null) {
            return null;
        }

        $row['required_for_roles'] = $this->parsePgTextArray((string) ($row['required_for_roles'] ?? ''));

        return $row;
    }

    public function upsert(int $userId, array $data): array
    {
        $roles = $this->roleArray($data['required_for_roles'] ?? []);
        $this->db->execute(
            'INSERT INTO account.user_mfa (user_id, is_enabled, required_for_roles, default_channel, backup_sms_enabled, last_verified_at, updated_at)
             VALUES (:user_id, :is_enabled, :required_for_roles::text[], :default_channel, :backup_sms_enabled, :last_verified_at, now())
             ON CONFLICT (user_id)
             DO UPDATE SET is_enabled = EXCLUDED.is_enabled,
                           required_for_roles = EXCLUDED.required_for_roles,
                           default_channel = EXCLUDED.default_channel,
                           backup_sms_enabled = EXCLUDED.backup_sms_enabled,
                           last_verified_at = EXCLUDED.last_verified_at,
                           updated_at = now()',
            [
                'user_id' => $userId,
                'is_enabled' => (bool) ($data['is_enabled'] ?? false),
                'required_for_roles' => $this->pgTextArray($roles),
                'default_channel' => in_array((string) ($data['default_channel'] ?? 'email'), ['email', 'sms'], true)
                    ? (string) ($data['default_channel'] ?? 'email')
                    : 'email',
                'backup_sms_enabled' => (bool) ($data['backup_sms_enabled'] ?? false),
                'last_verified_at' => $data['last_verified_at'] ?? null,
            ],
        );

        return $this->get($userId) ?? [];
    }

    public function markVerified(int $userId, string $channel): void
    {
        $this->db->execute(
            'INSERT INTO account.user_mfa (user_id, is_enabled, required_for_roles, default_channel, backup_sms_enabled, last_verified_at, updated_at)
             VALUES (:user_id, true, ARRAY[]::text[], :default_channel, false, now(), now())
             ON CONFLICT (user_id)
             DO UPDATE SET is_enabled = true,
                           default_channel = COALESCE(account.user_mfa.default_channel, :default_channel),
                           last_verified_at = now(),
                           updated_at = now()',
            ['user_id' => $userId, 'default_channel' => $channel],
        );
    }

    /**
     * Records that this member answered a code the platform asked for, without deciding they want one at every
     * sign-in.
     *
     * markVerified() belongs to the member's own login factor: answering it proves the factor works, so leaving
     * is_enabled true is right. A host step-up is a different question — nobody chose it, the desk asked it at
     * its door — and routing that through markVerified() set is_enabled true as a side effect, which made every
     * later ordinary sign-in demand a code. Brief §4 forbids exactly that ("ordinary login must remain allowed"),
     * and it was the live walk, not the suite, that caught it: no case there signed in twice.
     *
     * So this writes the evidence and nothing else — the channel the member actually used, and when. is_enabled is
     * false on a first row and absent from the UPDATE list on an existing one, which means a member who turned
     * their own factor on keeps it, and one who never did is never enrolled by a step-up.
     */
    public function markStepUpVerified(int $userId, string $channel): void
    {
        $this->db->execute(
            'INSERT INTO account.user_mfa (user_id, is_enabled, required_for_roles, default_channel, backup_sms_enabled, last_verified_at, updated_at)
             VALUES (:user_id, false, ARRAY[]::text[], :default_channel, false, now(), now())
             ON CONFLICT (user_id)
             DO UPDATE SET default_channel = COALESCE(account.user_mfa.default_channel, :default_channel),
                           last_verified_at = now(),
                           updated_at = now()',
            ['user_id' => $userId, 'default_channel' => $channel],
        );
    }

    /** @param list<string>|string $roles */
    private function roleArray(array|string $roles): array
    {
        if (is_string($roles)) {
            $roles = $roles === '' ? [] : array_values(array_filter(array_map('trim', explode(',', $roles))));
        }

        return array_values(array_filter(array_map(static fn ($value) => is_string($value) ? trim($value) : '', $roles), static fn (string $value) => $value !== ''));
    }

    /** @param list<string> $roles */
    private function pgTextArray(array $roles): string
    {
        if ($roles === []) {
            return '{}';
        }

        $quoted = array_map(function (string $role): string {
            $role = str_replace('"', '""', $role);

            return '"' . $role . '"';
        }, $roles);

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

        $parts = str_getcsv($inner, ',', '"');

        return array_values(array_filter(array_map('trim', $parts), static fn (string $part): bool => $part !== ''));
    }
}
