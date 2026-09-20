<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;

/**
 * account.tenant_profiles + account.profile_shares. Only services/account holds
 * SQL for these two tables — every other service goes through the HTTP API, and
 * the database roles back that up (acco_service has no grant on either).
 *
 * Column names never come from user input: each statement is built from
 * self::COLUMNS, so the dynamic SQL cannot be steered.
 */
final class TenantProfileRepository
{
    /** @var list<string> */
    public const COLUMNS = [
        'first_name', 'last_name', 'id_type', 'id_number_enc', 'id_number_tail', 'nationality',
        'date_of_birth', 'gender',
        'country', 'province', 'city', 'suburb', 'street', 'postal_code',
        'employment_status', 'occupation', 'employer_name', 'employer_phone', 'monthly_income',
        'bank_name', 'bank_account_enc', 'bank_account_tail', 'bank_branch_code',
        'occupants', 'has_vehicle', 'vehicle_desc', 'has_pets', 'pet_desc', 'smokes', 'likes',
        'kin_name', 'kin_relation', 'kin_phone', 'kin_email', 'kin_address',
        'referees', 'share_consent_at',
    ];

    /** @var list<string> bound as text and cast by PostgreSQL */
    private const JSON_COLUMNS = ['referees'];

    public function __construct(private readonly Database $db)
    {
    }

    /** @return array<string, mixed>|null */
    public function findByUser(int $userId): ?array
    {
        $row = $this->db->fetchOne(
            'SELECT user_id, ' . implode(', ', self::COLUMNS) . ', updated_at
             FROM account.tenant_profiles WHERE user_id = :id',
            ['id' => $userId],
        );

        return $row === null ? null : $this->decode($row);
    }

    /**
     * Insert or update, touching only the columns the caller supplied — which is
     * how a form that leaves the ID number blank keeps the number already stored.
     *
     * @param array<string, mixed> $columns whitelist keys only; anything else is dropped
     */
    public function save(int $userId, array $columns): void
    {
        $data = array_intersect_key($columns, array_flip(self::COLUMNS));

        $names = array_keys($data);
        $all = array_merge(['user_id'], $names);
        $placeholders = $this->placeholders($all);

        $sql = 'INSERT INTO account.tenant_profiles (' . implode(', ', $all) . ', updated_at) VALUES ('
            . implode(', ', $placeholders) . ', now()) ON CONFLICT (user_id) DO UPDATE SET '
            . implode(', ', array_map(static fn (string $c): string => $c . ' = EXCLUDED.' . $c, $names))
            . ', updated_at = now()';

        $this->db->execute($sql, ['user_id' => $userId] + $data);
    }

    /** @return array<string, mixed>|null */
    public function findShare(string $token): ?array
    {
        $row = $this->db->fetchOne(
            'SELECT token, user_id, listing_id, landlord_user_id, snapshot, id_number_enc, bank_account_enc, created_at
             FROM account.profile_shares WHERE token = :token',
            ['token' => $token],
        );
        if ($row === null) {
            return null;
        }

        $snapshot = $row['snapshot'];
        if (is_string($snapshot)) {
            $snapshot = json_decode($snapshot, true);
        }

        return [
            'token' => (string) $row['token'],
            'user_id' => (int) $row['user_id'],
            'listing_id' => (int) $row['listing_id'],
            'landlord_user_id' => (int) $row['landlord_user_id'],
            'snapshot' => is_array($snapshot) ? $snapshot : [],
            'id_number_enc' => (string) $row['id_number_enc'],
            'bank_account_enc' => (string) ($row['bank_account_enc'] ?? ''),
            'created_at' => (string) $row['created_at'],
        ];
    }

    /**
     * One share per (tenant, listing): re-applying refreshes the copy a landlord
     * holds rather than piling up rows. Returns the token, new or reused.
     *
     * @param array<string, mixed> $snapshot
     */
    public function saveShare(int $userId, int $listingId, int $landlordUserId, array $snapshot, string $idNumberEnc, string $bankAccountEnc = ''): string
    {
        $row = $this->db->fetchOne(
            'INSERT INTO account.profile_shares (token, user_id, listing_id, landlord_user_id, snapshot, id_number_enc, bank_account_enc)
             VALUES (:token, :user_id, :listing_id, :landlord_user_id, CAST(:snapshot AS jsonb), :id_number_enc, :bank_account_enc)
             ON CONFLICT (user_id, listing_id) DO UPDATE SET
                 landlord_user_id = EXCLUDED.landlord_user_id,
                 snapshot = EXCLUDED.snapshot,
                 id_number_enc = EXCLUDED.id_number_enc,
                 bank_account_enc = EXCLUDED.bank_account_enc
             RETURNING token',
            [
                'token' => bin2hex(random_bytes(16)),
                'user_id' => $userId,
                'listing_id' => $listingId,
                'landlord_user_id' => $landlordUserId,
                'snapshot' => json_encode($snapshot, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) ?: '{}',
                'id_number_enc' => $idNumberEnc,
                'bank_account_enc' => $bankAccountEnc,
            ],
        );

        return (string) ($row['token'] ?? '');
    }

    /** @return array<string, mixed> */
    private function decode(array $row): array
    {
        foreach (self::JSON_COLUMNS as $column) {
            if (isset($row[$column]) && is_string($row[$column])) {
                $decoded = json_decode($row[$column], true);
                $row[$column] = is_array($decoded) ? $decoded : [];
            }
        }

        $row['user_id'] = (int) $row['user_id'];
        $row['occupants'] = (int) $row['occupants'];
        foreach (['has_vehicle', 'has_pets', 'smokes'] as $column) {
            $row[$column] = filter_var($row[$column], FILTER_VALIDATE_BOOLEAN);
        }

        return $row;
    }

    /**
     * @param list<string> $names
     * @return list<string>
     */
    private function placeholders(array $names): array
    {
        return array_map(
            static fn (string $name): string => in_array($name, self::JSON_COLUMNS, true)
                ? 'CAST(:' . $name . ' AS jsonb)'
                : ':' . $name,
            $names,
        );
    }
}
