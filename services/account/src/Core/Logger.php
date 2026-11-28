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
            fwrite($this->handle, $line . PHP_EOL);
            // Without this, a server whose stdout is redirected to a log file holds every
            // line in a block buffer until it exits, so the file looks empty while the
            // service is doing the thing you are trying to watch it do.
            fflush($this->handle);
        }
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
