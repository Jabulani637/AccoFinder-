<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Config;
use AccoFinder\Core\Logger;
use Throwable;

/**
 * The outbound-transport seam. ConsoleMailer/ConsoleSms stay the default, so a
 * checkout sends nothing anywhere; CF_MAIL_TRANSPORT and CF_SMS_TRANSPORT each
 * switch one channel to a real provider without touching AuthService, which only
 * ever sees MailerInterface / SmsInterface.
 *
 * Twilio's Messages API carries SMS and email through the same endpoint, which
 * is why one client class serves both adapters: the address is prefixed ("+" /
 * "mailto:"). Brevo is email only — asking it for SMS degrades to the console.
 */
final class TransportFactory
{
    public function __construct(
        public readonly MailerInterface $mailer,
        public readonly SmsInterface $sms,
    ) {
    }

    public static function create(Config $config, Logger $logger): self
    {
        $client = null;

        $mailer = self::build(
            $config->string('CF_MAIL_TRANSPORT', 'console'),
            'mail',
            'email',
            $config,
            $logger,
            $client,
        );
        $sms = self::build(
            $config->string('CF_SMS_TRANSPORT', 'console'),
            'sms',
            'sms',
            $config,
            $logger,
            $client,
        );

        return new self($mailer, $sms);
    }

    /**
     * @param string $channel which port is being built: mail | sms
     * @param string $fromKey suffix of the sender variable (CF_TWILIO_FROM_email / _sms)
     * @param TwilioMessages|null $client shared client, built on first use
     */
    private static function build(string $wanted, string $channel, string $fromKey, Config $config, Logger $logger, ?TwilioMessages &$client): MailerInterface|SmsInterface
    {
        if ($wanted === 'brevo') {
            if ($channel !== 'mail') {
                $logger->warn('brevo has no sms lane here — falling back to console');

                return new ConsoleSms($logger);
            }

            $key = $config->string('CF_BREVO_API_KEY', '');
            $from = $config->string('CF_BREVO_FROM_EMAIL', '');

            if ($key === '' || $from === '') {
                // Same rule as Twilio: an incomplete provider degrades to the console
                // rather than failing the request that only wanted a code.
                $logger->warn('brevo mail transport requested without CF_BREVO_API_KEY or CF_BREVO_FROM_EMAIL — falling back to console');

                return new ConsoleMailer($logger);
            }

            return new BrevoMailer($key, $from, $config->string('CF_BREVO_FROM_NAME', 'AccoFinder'), $logger);
        }

        if ($wanted !== 'twilio') {
            return $channel === 'mail' ? new ConsoleMailer($logger) : new ConsoleSms($logger);
        }

        $sid = $config->string('CF_TWILIO_ACCOUNT_SID', '');
        $token = $config->string('CF_TWILIO_AUTH_TOKEN', '');
        $from = $config->string('CF_TWILIO_FROM_' . $fromKey, '');

        if ($sid === '' || $token === '' || $from === '') {
            // A missing credential must degrade to the console transport, never
            // take registration or sign-in down with it.
            $logger->warn('twilio ' . $channel . ' transport requested without credentials — falling back to console');

            return $channel === 'mail' ? new ConsoleMailer($logger) : new ConsoleSms($logger);
        }

        $client ??= new TwilioMessages($sid, $token, $logger);

        return $channel === 'mail'
            ? new TwilioMailer($client, $from, $logger)
            : new TwilioSms($client, $from, $logger);
    }
}