<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;

/**
 * MailerInterface over Twilio's email channel (the same Messages endpoint,
 * addresses written as "mailto:…"). The Messages API has no Subject field, so
 * the subject travels as the first line of the body — good enough for codes and
 * reset links, and a template-based sender can replace this later without
 * touching AuthService.
 */
final class TwilioMailer implements MailerInterface
{
    public function __construct(
        private readonly TwilioMessages $client,
        private readonly string $from,
        private readonly Logger $logger,
    ) {
    }

    public function send(string $to, string $subject, string $body, array $context = []): bool
    {
        if (filter_var($to, FILTER_VALIDATE_EMAIL) === false) {
            $this->logger->warn('twilio mail skipped: invalid recipient address');

            return false;
        }

        $sender = str_starts_with($this->from, 'mailto:') || str_starts_with($this->from, '@')
            ? $this->from
            : 'mailto:' . $this->from;

        return $this->client->send($sender, 'mailto:' . $to, $subject . "\n\n" . $body, 'email');
    }
}
