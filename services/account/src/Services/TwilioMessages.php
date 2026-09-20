<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;
use Throwable;

/**
 * Twilio Messages API client (https://api.twilio.com/2010-04-01/.../Messages.json).
 *
 * stdlib only — curl/stream context, HTTP Basic on the account SID + auth token.
 * SMS and email share this endpoint: the difference is the address prefix on
 * From/To ("+27…" vs "mailto:…"). A failed send is logged and reported as false
 * to the caller; verification flows must never 500 because a provider is down.
 */
final class TwilioMessages
{
    private const ENDPOINT = 'https://api.twilio.com/2010-04-01/Accounts/';

    public function __construct(
        private readonly string $accountSid,
        private readonly string $authToken,
        private readonly Logger $logger,
    ) {
    }

    public function send(string $from, string $to, string $body, string $channel): bool
    {
        $url = self::ENDPOINT . rawurlencode($this->accountSid) . '/Messages.json';
        $fields = ['From' => $from, 'To' => $to, 'Body' => $body];

        $context = stream_context_create([
            'http' => [
                'method' => 'POST',
                'header' => "Authorization: Basic " . base64_encode($this->accountSid . ':' . $this->authToken)
                    . "\r\nContent-Type: application/x-www-form-urlencoded\r\n",
                'content' => http_build_query($fields),
                'timeout' => 10,
                'ignore_errors' => true,
            ],
        ]);

        try {
            $response = @file_get_contents($url, false, $context);
        } catch (Throwable $error) {
            $this->logger->error('twilio send failed channel=' . $channel . ' error=' . $error->getMessage());

            return false;
        }

        $status = 0;
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m) === 1) {
                $status = (int) $m[1];
                break;
            }
        }

        if ($status < 200 || $status >= 300) {
            $this->logger->error('twilio rejected ' . $channel . ' send http=' . $status
                . ' body=' . substr((string) $response, 0, 300));

            return false;
        }

        $this->logger->info('twilio ' . $channel . ' sent to=' . $to);

        return true;
    }
}
