<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use AccoFinder\Core\SessionToken;
use AccoFinder\Models\User;
use DateInterval;
use DateTimeImmutable;

/**
 * account.sessions — server-side sessions only, no JWT (ARCHITECTURE §2).
 * token_hash holds sha256(cookie value); the raw token is never stored.
 */
final class SessionRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    /**
     * @param string|null $familyTokenHash the session a sign-in started with, when this row is a
     *                                     second one handed to another host by a sign-in ticket.
     *                                     Null means this row starts its own family.
     */
    public function create(
        string $tokenHash,
        int $userId,
        DateTimeImmutable $expiresAt,
        string $userAgent,
        ?string $familyTokenHash = null,
    ): void {
        // mfa_verified_at is copied from the family head rather than left NULL, and the order is the reason.
        // A member answers the host step-up at the account host and is handed on to a desk afterwards, so an
        // insert that started empty would give the new row — the one the desk reads on its next request — no
        // factor, and the portal would send them back to a code screen they had just left. Reading the head
        // inside the INSERT means a row born after the stamp inherits it and a row born before it is already
        // covered by markStepUp(), so one sign-in holds one answer whichever order the two happened in. A
        // family head with no row (a plain sign-in, whose :family is its own hash and which is being written
        // now) yields no rows and therefore NULL, which is the same answer as an unstarted factor.
        $this->db->execute(
            'INSERT INTO account.sessions (token_hash, user_id, expires_at, last_seen_at, user_agent, family_token_hash, mfa_verified_at)
             VALUES (:token_hash, :user_id, :expires_at, now(), :user_agent, :family,
                     (SELECT head.mfa_verified_at FROM account.sessions head WHERE head.token_hash = :family))',
            [
                'token_hash' => $tokenHash,
                'user_id' => $userId,
                'expires_at' => $expiresAt->format('Y-m-d H:i:sP'),
                'user_agent' => $userAgent,
                'family' => $familyTokenHash ?? $tokenHash,
            ],
        );
    }

    /**
     * CONTRACTS.md §1 validation query (plus the sliding last_seen_at write).
     * §1 writes `encode(sha256($1::bytea),'hex')`, i.e. sha256 over the ASCII bytes
     * of the cookie value; convert_to(:token,'UTF8') is that same text->bytea cast
     * spelled explicitly, and matches SessionToken::hash() on the PHP side.
     *
     * `mfa_verified_at` rides along because this is the one read that already has the row: a desk asking
     * "has this session answered the second factor" would otherwise need a second query on every protected
     * host page, and the answer is a fact about the session rather than about the member (brief §4).
     *
     * @return array{user: User, token_hash: string, family_token_hash: string, mfa_verified_at: ?string}|null
     */
    public function validate(?string $rawToken, bool $slide = true): ?array
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return null;
        }

        $row = $this->db->fetchOne(
            // The three grant columns are named because this is the projection every other desk reads:
            // /api/session/validate returns User::toSessionArray(), and a column left out of the SELECT would
            // come back as can_host=false for a landlord who has been approved — the desk would only open for
            // accounts whose legacy role mirror still said `landlord`, which is exactly the split a grant is
            // supposed to end.
            //
            // `phone` is here for a different reason, and it is not published to any desk: a second factor is
            // *sent* somewhere, and AuthService::issueCode() reads $user->phone to decide whether 'sms' is a
            // channel this member has. Left out, every step-up asked of a signed-in session fell back to the
            // mailbox and said it had chosen email — a silent downgrade of a channel the account does have, and
            // a screen that hid an option the member could use. `toSessionArray()` still omits it, so the number
            // stops in this process and never reaches a desk.
            // `is_system` joins the grant columns for the reason the comment above gives for `phone`, and not the
            // one it gives for the grants: this is the projection every desk's signed-in actor comes from
            // (ops/core/SessionAuth.js reads the same payload), so a base account left out of the SELECT would
            // reach the console as an ordinary admin and be offered its own demote button. It cannot do damage —
            // the users trigger refuses the write — but "the console asked and the database said no" is the
            // failure mode docs/ops-stage-1-base-account.md §5 exists to avoid.
            'SELECT u.id, u.email, u.phone, u.full_name, u.role, u.is_verified, u.is_suspended,
                    u.can_host, u.can_provider, u.last_desk, u.is_system,
                    s.token_hash, COALESCE(s.family_token_hash, s.token_hash) AS family_token_hash,
                    s.expires_at, s.mfa_verified_at
             FROM account.sessions s
             JOIN account.users u ON u.id = s.user_id
             WHERE s.token_hash = encode(sha256(convert_to(:token, \'UTF8\')), \'hex\')
               AND s.expires_at > now()',
            ['token' => strtolower($rawToken)],
        );

        if ($row === null) {
            return null;
        }

        if ($slide) {
            // sliding liveness: only write when the previous touch is >30 s old
            $this->db->execute(
                'UPDATE account.sessions SET last_seen_at = now()
                 WHERE token_hash = :hash AND last_seen_at < now() - interval \'30 seconds\'',
                ['hash' => $row['token_hash']],
            );
        }

        return [
            'user' => User::fromRow($row),
            'token_hash' => (string) $row['token_hash'],
            'family_token_hash' => (string) $row['family_token_hash'],
            'mfa_verified_at' => $row['mfa_verified_at'] === null ? null : (string) $row['mfa_verified_at'],
        ];
    }

    /**
     * Records that a second factor was answered for this sign-in, and when.
     *
     * Keyed by the family rather than the one row the request presented, because that is the unit a sign-in
     * actually occupies: a member whose portal and account hosts each hold their own session row (they must — two
     * apps on separate hosts cannot share a cookie, which is why the family column exists) would otherwise answer
     * the challenge on the host that shows the page and stay unverified on the host that guards the work. The
     * family is one sign-in, so one factor covers it, and `deleteByToken()` already treats it as one unit when the
     * member signs out.
     *
     * Returns the number of rows stamped, and false when the family has nothing live at all — signed out or reset
     * from elsewhere between the code and this call, which the service turns into "sign in again" rather than a
     * verification nobody holds.
     */
    public function markStepUp(string $familyTokenHash): bool
    {
        return $this->db->execute(
            'UPDATE account.sessions
                SET mfa_verified_at = now(), last_seen_at = now()
              WHERE token_hash = :family
                 OR COALESCE(family_token_hash, token_hash) = :family',
            ['family' => $familyTokenHash],
        ) > 0;
    }

    /**
     * POST /api/logout. Deletes the whole family, not just the row the incoming cookie names:
     * a sign-in ticket hands a second host a second session row, and "logged out" has to mean
     * both of them are dead. Either member can start the teardown, so the head is resolved from
     * the row first and then matched against every row that belongs to it.
     */
    public function deleteByToken(?string $rawToken): bool
    {
        if (!SessionToken::isWellFormed($rawToken)) {
            return false;
        }

        return $this->db->execute(
            'DELETE FROM account.sessions
             WHERE token_hash = :hash
                OR COALESCE(family_token_hash, token_hash) IN (
                     SELECT COALESCE(family_token_hash, token_hash)
                     FROM account.sessions
                     WHERE token_hash = :hash
                   )',
            ['hash' => SessionToken::hash($rawToken)],
        ) > 0;
    }

    /** Hard invalidation of every device for a user (used by Console / future password change). */
    public function deleteAllForUser(int $userId): int
    {
        return $this->db->execute('DELETE FROM account.sessions WHERE user_id = :id', ['id' => $userId]);
    }

    public function deleteExpired(): int
    {
        return $this->db->execute('DELETE FROM account.sessions WHERE expires_at <= now()');
    }

    public function newExpiry(int $days): DateTimeImmutable
    {
        return (new DateTimeImmutable('now'))->add(new DateInterval('P' . max(1, $days) . 'D'));
    }

    /** @return list<array<string, mixed>> */
    public function activeForUser(int $userId): array
    {
        return $this->db->fetchAll(
            'SELECT token_hash, created_at, expires_at, last_seen_at, user_agent
             FROM account.sessions WHERE user_id = :id AND expires_at > now() ORDER BY created_at DESC',
            ['id' => $userId],
        );
    }
}
