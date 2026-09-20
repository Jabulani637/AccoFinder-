<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;

/**
 * Development mailer: prints the message to stdout instead of sending it
 * (CONTRACTS.md §6 — "do NOT send email/SMS yet"). Output lands in logs/account.log.
 */
final class ConsoleMailer implements MailerInterface
{
    public function __construct(private readonly Logger $logger)
    {
    }

    public function send(string $to, string $subject, string $body, array $context = []): bool
    {
        $this->logger->info('EMAIL (dev console transport) to=' . $to . ' subject="' . $subject . '" body=' . $body, $context);

        return true;
    }
}
