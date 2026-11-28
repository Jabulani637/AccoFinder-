<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use DateInterval;
use DateTimeImmutable;

/**
 * account.signin_tickets — the one-time handoff that carries a sign-in from the
 * account host to another host's cookie jar.
 *
 * A member signs in at acco-account and is redirected to the platform. On Azure
 * those are two hosts under a public suffix, so no cookie can be shared between
 * them (RFC 6265 §5.2.3); the redirect instead carries a ticket, and the platform
 * service redeems it server-to-server for a session of its own.
 *
 * The ticket is stored as sha256(ticket) only, the same way sessions store the
 * cookie value, so the table holds nothing redeemable. Spend is atomic: the row is
 * marked consumed inside the same UPDATE that reads it, so a second request — a
 * double-click, a browser and its history, two tabs — matches zero rows and gets
 * nothing. `audience` is written into the row at issue time, so a ticket minted for
 * the platform cannot be redeemed by the portal.
 */
final class SigninTicketRepository
{
    public function __construct(private readonly Database $db)
    {
    }

    public function create(
        string $ticketHash,
        string $sessionTokenHash,
        string $familyTokenHash,
        int $userId,
        string $audience,
        int $expiresInSeconds,
    ): void {
        $this->db->execute(
            'INSERT INTO account.signin_tickets
                (ticket_hash, session_token_hash, family_token_hash, user_id, audience, expires_at)
             VALUES (:ticket_hash, :session_token_hash, :family_token_hash, :user_id, :audience, :expires_at)',
            [
                'ticket_hash' => $ticketHash,
                'session_token_hash' => $sessionTokenHash,
                'family_token_hash' => $familyTokenHash,
                'user_id' => $userId,
                'audience' => $audience,
                'expires_at' => self::timestampAfter($expiresInSeconds),
            ],
        );
    }

    /**
     * Spend the ticket. Returns its row when this call is the one that burned it, null when
     * it is unknown, already used, expired, or minted for a different host.
     *
     * @return array{session_token_hash: string, family_token_hash: string, user_id: string}|null
     */
    public function consume(string $ticketHash, string $audience): ?array
    {
        return $this->db->fetchOne(
            'UPDATE account.signin_tickets
                SET consumed_at = now()
              WHERE ticket_hash = :ticket_hash
                AND consumed_at IS NULL
                AND expires_at > now()
                AND audience = :audience
            RETURNING session_token_hash, family_token_hash, user_id',
            ['ticket_hash' => $ticketHash, 'audience' => $audience],
        );
    }

    private static function timestampAfter(int $seconds): string
    {
        $moment = (new DateTimeImmutable('now'))->add(new DateInterval('PT' . max(1, abs($seconds)) . 'S'));

        return $moment->format('Y-m-d H:i:sP');
    }
}
