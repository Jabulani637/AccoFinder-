<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;

/**
 * SmsInterface over the Twilio Messages API. CF_TWILIO_FROM_sms is the Twilio
 * (or WhatsApp) sender number; delivery failures return false so the caller can
 * offer the email channel instead of failing the sign-up.
 */
final class TwilioSms implements SmsInterface
{
    public function __construct(
        private readonly TwilioMessages $client,
        private readonly string $from,
        private readonly Logger $logger,
    ) {
    }

    public function send(string $to, string $body, array $context = []): bool
    {
        $number = preg_replace('/[^\d+]/', '', $to) ?? '';
        if ($number === '') {
            $this->logger->warn('twilio sms skipped: unparseable recipient');

            return false;
        }

        return $this->client->send($this->from, $number, $body, 'sms');
    }
}
