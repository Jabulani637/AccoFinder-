<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;

/**
 * Development SMS gateway: stdout only. Replace by registering a real provider
 * in public/index.php — AuthService depends on the interface, never on this class.
 */
final class ConsoleSms implements SmsInterface
{
    public function __construct(private readonly Logger $logger)
    {
    }

    public function send(string $to, string $body, array $context = []): bool
    {
        $this->logger->info('SMS (dev console transport) to=' . $to . ' body=' . $body, $context);

        return true;
    }
}
