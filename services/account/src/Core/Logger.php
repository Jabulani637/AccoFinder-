<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * stdout logger, format mandated by CONVENTIONS.md: "[service] LEVEL msg".
 * Whatever starts the built-in PHP server may redirect stdout to logs/account.log.
 */
final class Logger
{
    private const LEVELS = ['DEBUG' => 1, 'INFO' => 2, 'WARN' => 3, 'ERROR' => 4];

    private static ?Logger $instance = null;

    /** @param resource|null $handle */
    private function __construct(
        private readonly string $service,
        private readonly int $minLevel,
        private $handle = null,
    ) {
    }

    public static function bootstrap(Config $config): Logger
    {
        $handle = fopen('php://stdout', 'wb') ?: null;

        return self::$instance = new self(
            $config->string('CF_SERVICE_NAME', 'account'),
            self::LEVELS[strtoupper($config->string('CF_LOG_LEVEL', 'info'))] ?? 2,
            $handle,
        );
    }

    public static function instance(): Logger
    {
        return self::$instance ??= new self('account', 2, fopen('php://stdout', 'wb') ?: null);
    }

    /** @param array<string, mixed> $context */
    public function log(string $level, string $message, array $context = []): void
    {
        $level = strtoupper($level);
        if ((self::LEVELS[$level] ?? 2) < $this->minLevel) {
            return;
        }
        $line = sprintf('[%s] %s %s', $this->service, $level, $message);
        if ($context !== []) {
            $line .= ' ' . json_encode($context, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
        if ($this->handle !== null) {
            fwrite($this->handle, self::redact($line) . PHP_EOL);
            // Without this, a server whose stdout is redirected to a log file holds every
            // line in a block buffer until it exits, so the file looks empty while the
            // service is doing the thing you are trying to watch it do.
            fflush($this->handle);
        }
    }

    /**
     * The line, with personal information masked on its way out of the process.
     *
     * Why this lives here rather than at each call site: this service writes an email address into a
     * log line from a dozen places (`failed login for …`, `registered user … email=…`, `brevo mail
     * sent to=…`), and every one of those lines lands in a file the platform keeps after the request
     * is long gone — readable by whoever holds the deployment slot, and often shipped somewhere else
     * besides. An address, a phone number and a live reset link are all personal information, and
     * "the developer remembered to mask it" is not a control. Masking at the single choke point makes
     * the safe behaviour the default and the leak the exception that has to be argued for.
     *
     * Three shapes are masked, and each keeps enough to do the job the line exists for:
     *
     * * an email address becomes `j******@domain`, the same shape `services/notify` already writes,
     *   so the estate reads alike. The domain survives because "did the send go to the right tenant"
     *   is the question a log answers; the mailbox is not needed to answer it.
     * * a phone number, when the line names the field (`to=`, `phone=`, `msisdn=`, `mobile=`), keeps
     *   its last four digits. A bare digit run is deliberately left alone: this same file writes
     *   dates, durations and row counts, and a rule that mangles those is a rule someone switches off.
     * * a 40-or-longer hex run is a token (the reset and session tokens are 48 hex) and keeps six
     *   characters, which is enough to tie two lines together and not enough to replay either.
     *   Thirty-two-hex values are *not* touched, because that is the shape of the throttle bucket
     *   keys, which are already one-way digests and are the only way to follow a blocked address.
     *
     * @internal Public so the test harness can state the rule; not a route, view or API surface.
     */
    public static function redact(string $line): string
    {
        $masked = preg_replace_callback(
            '/[A-Za-z0-9._%+\-]{2,}@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/',
            static function (array $match): string {
                $at = strpos($match[0], '@');
                $local = substr($match[0], 0, (int) $at);
                $head = strlen($local) > 1 ? $local[0] . str_repeat('*', min(6, strlen($local) - 1)) : '***';

                return $head . substr($match[0], (int) $at);
            },
            $line
        );

        $masked = preg_replace_callback(
            '/\b(to|phone|msisdn|mobile)=(\+?\d[\d\s\-().]{6,}\d)/i',
            static function (array $match): string {
                $digits = preg_replace('/\D/', '', $match[2]) ?? '';

                return $match[1] . '=...' . substr((string) $digits, -4);
            },
            (string) $masked
        );

        return preg_replace_callback('/\b[A-Fa-f0-9]{40,}\b/',
            static fn (array $match): string => substr($match[0], 0, 6) . '...', (string) $masked) ?? $masked;
    }

    /** @param array<string, mixed> $context */
    public function debug(string $message, array $context = []): void
    {
        $this->log('debug', $message, $context);
    }

    /** @param array<string, mixed> $context */
    public function info(string $message, array $context = []): void
    {
        $this->log('info', $message, $context);
    }

    /** @param array<string, mixed> $context */
    public function warn(string $message, array $context = []): void
    {
        $this->log('warn', $message, $context);
    }

    /** @param array<string, mixed> $context */
    public function error(string $message, array $context = []): void
    {
        $this->log('error', $message, $context);
    }
}
