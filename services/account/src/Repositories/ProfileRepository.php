<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;

/**
 * account.profiles — the 1:1 extension row created at registration. Other
 * services read it (read-only); only this service writes it.
 */
final class ProfileRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    public function ensure(int $userId, string $about = '', string $city = ''): void
    {
        $this->db->execute(
            'INSERT INTO account.profiles (user_id, about, city, preferences)
             VALUES (:user_id, :about, :city, \'{}\'::jsonb)
             ON CONFLICT (user_id) DO NOTHING',
            ['user_id' => $userId, 'about' => $about, 'city' => $city],
        );
    }

    /**
     * Owner edit of the two free-text columns. `preferences` is deliberately not
     * touched — it is written key by key by putPreference(), and a whole-row write
     * here would silently drop verification stamps.
     */
    public function save(int $userId, string $about, string $city): void
    {
        $this->db->execute(
            'INSERT INTO account.profiles (user_id, about, city, preferences, updated_at)
             VALUES (:user_id, :about, :city, \'{}\'::jsonb, now())
             ON CONFLICT (user_id)
             DO UPDATE SET about = EXCLUDED.about,
                           city = EXCLUDED.city,
                           updated_at = now()',
            ['user_id' => $userId, 'about' => $about, 'city' => $city],
        );
    }

    /**
     * The town shown on the public card. Kept separate from save() because the
     * tenant's identity address is the source of truth for it, and a whole-row
     * write from there would blank the about text.
     */
    public function setCity(int $userId, string $city): void
    {
        $this->db->execute(
            'UPDATE account.profiles SET city = :city, updated_at = now() WHERE user_id = :id',
            ['city' => $city, 'id' => $userId],
        );
    }

    /** @return array{user_id: int, about: string, city: string, preferences: array<string, mixed>, updated_at: ?string}|null */
    public function findByUser(int $userId): ?array
    {
        $row = $this->db->fetchOne(
            'SELECT user_id, about, city, preferences, updated_at FROM account.profiles WHERE user_id = :id',
            ['id' => $userId],
        );
        if ($row === null) {
            return null;
        }

        $preferences = $row['preferences'];
        if (is_string($preferences)) {
            $decoded = json_decode($preferences, true);
            $preferences = is_array($decoded) ? $decoded : [];
        }

        return [
            'user_id' => (int) $row['user_id'],
            'about' => (string) ($row['about'] ?? ''),
            'city' => (string) ($row['city'] ?? ''),
            'preferences' => is_array($preferences) ? $preferences : [],
            'updated_at' => $row['updated_at'] === null ? null : (string) $row['updated_at'],
        ];
    }

    /** Merge a single key into profiles.preferences (jsonb). */
    public function putPreference(int $userId, string $key, mixed $value): void
    {
        $this->db->execute(
            'INSERT INTO account.profiles (user_id, preferences, updated_at)
             VALUES (:user_id, jsonb_build_object(CAST(:key AS text), CAST(:value AS jsonb)), now())
             ON CONFLICT (user_id)
             DO UPDATE SET preferences = account.profiles.preferences
                                        || jsonb_build_object(CAST(:key2 AS text), CAST(:value2 AS jsonb)),
                           updated_at = now()',
            [
                'user_id' => $userId,
                'key' => $key,
                'value' => json_encode($value, JSON_UNESCAPED_SLASHES) ?: 'null',
                'key2' => $key,
                'value2' => json_encode($value, JSON_UNESCAPED_SLASHES) ?: 'null',
            ],
        );
    }
}
