<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Logger;
use Throwable;

/**
 * Brevo transactional email (POST https://api.brevo.com/v3/smtp/email).
 *
 * stdlib only, like TwilioMessages: a stream context, the key in the `api-key`
 * header, JSON out. A failed send is logged and reported as false — a provider
 * being down must never take sign-up or sign-in down with it. The key is never
 * written to a log line, including on rejection.
 */
final class BrevoMailer implements MailerInterface
{
    private const ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

    public function __construct(
        private readonly string $apiKey,
        private readonly string $fromEmail,
        private readonly string $fromName,
        private readonly Logger $logger,
    ) {
    }

    public function send(string $to, string $subject, string $body, array $context = []): bool
    {
        if (filter_var($to, FILTER_VALIDATE_EMAIL) === false) {
            $this->logger->warn('brevo mail skipped: invalid recipient address');

            return false;
        }

        if (!in_array('https', stream_get_wrappers(), true)) {
            // Without the openssl extension PHP has no https wrapper, and what it then
            // reports is "No such file or directory" — a sentence about the filesystem,
            // pointing nowhere near the launch flag that is actually missing.
            $this->logger->error('brevo send never reached the API: this php has no https wrapper, so openssl is not loaded (start with -d extension=openssl)');

            return false;
        }

        $payload = json_encode([
            'sender' => ['name' => $this->fromName, 'email' => $this->fromEmail],
            'to' => [['email' => $to]],
            'subject' => $subject,
            'textContent' => $body,
        ], JSON_UNESCAPED_SLASHES);

        $stream = stream_context_create([
            'http' => [
                'method' => 'POST',
                'header' => "api-key: {$this->apiKey}\r\nAccept: application/json\r\nContent-Type: application/json\r\n",
                'content' => $payload,
                'timeout' => 10,
                'ignore_errors' => true,
            ],
        ]);

        try {
            $response = @file_get_contents(self::ENDPOINT, false, $stream);
        } catch (Throwable $error) {
            $this->logger->error('brevo send failed error=' . $error->getMessage());

            return false;
        }

        if ($response === false) {
            // The wrapper warning is the only thing that says why nothing arrived —
            // a dead TLS layer, a refused connection, an unreachable host.
            $reason = error_get_last()['message'] ?? 'no reason reported';

            $this->logger->error('brevo send never reached the API: ' . $reason);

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
            $this->logger->error('brevo rejected send http=' . $status . ' body=' . substr((string) $response, 0, 300));

            return false;
        }

        $this->logger->info('brevo mail sent to=' . $to, $context);

        return true;
    }
}
