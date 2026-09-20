<?php

declare(strict_types=1);

namespace AccoFinder\Services;

/**
 * Outbound email port. CONTRACTS.md §6 forbids real email today, so the only
 * implementation in the repo is ConsoleMailer; swapping in an SMTP/SES mailer is
 * a one-class change in the composition root (public/index.php).
 */
interface MailerInterface
{
    /** @param array<string, mixed> $context extra data to log/send (code, next step url, …) */
    public function send(string $to, string $subject, string $body, array $context = []): bool;
}
