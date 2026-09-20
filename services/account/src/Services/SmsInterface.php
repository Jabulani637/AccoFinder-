<?php

declare(strict_types=1);

namespace AccoFinder\Services;

/**
 * Outbound SMS port (phone verification stub). CONTRACTS.md §6 — nothing is
 * really sent; ConsoleSms prints the code so the flow can be exercised.
 */
interface SmsInterface
{
    /** @param array<string, mixed> $context */
    public function send(string $to, string $body, array $context = []): bool;
}
