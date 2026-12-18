<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Configuration: reads services/account/.env (CONVENTIONS.md "Configuration").
 * Real environment variables always win over the file, so whatever starts the
 * service / the gateway can override anything without editing .env.
 */
final class Config
{
    private static ?Config $instance = null;

    /** @var array<string, string> */
    private array $values;

    private string $envFile = '';

    /** @param array<string, string> $values */
    public function __construct(array $values = [])
    {
        $this->values = $values;
    }

    /** Absolute path of the service root (…/services/account). */
    public static function serviceRoot(): string
    {
        return dirname(__DIR__, 2);
    }

    /** Loads services/account/.env once and returns the singleton config. */
    public static function load(?string $envFile = null): Config
    {
        if ($envFile !== null) {
            return self::fromFile($envFile);
        }

        return self::$instance ??= self::fromFile(self::serviceRoot() . '/.env');
    }

    private static function fromFile(string $path): Config
    {
        $config = new self(self::parseFile($path));
        $config->envFile = $path;

        return $config;
    }

    public static function instance(): Config
    {
        return self::$instance ??= self::load();
    }

    public function envFile(): string
    {
        return $this->envFile;
    }

    /** @return array<string, string> */
    private static function parseFile(string $path): array
    {
        if (!is_file($path)) {
            return [];
        }

        $out = [];
        foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
            $line = trim($line);
            if ($line === '' || str_starts_with($line, '#') || !str_contains($line, '=')) {
                continue;
            }
            [$key, $value] = explode('=', $line, 2);
            $key = trim($key);
            $value = trim($value);
            if (strlen($value) > 1 && ($value[0] === '"' || $value[0] === "'") && str_ends_with($value, $value[0])) {
                $value = substr($value, 1, -1);
            }
            $out[$key] = $value;
        }

        return $out;
    }

    public function get(string $key, ?string $default = null): ?string
    {
        $fromEnv = getenv($key);
        if (is_string($fromEnv) && $fromEnv !== '') {
            return $fromEnv;
        }

        return $this->values[$key] ?? $default;
    }

    public function string(string $key, string $default = ''): string
    {
        return $this->get($key, $default) ?? $default;
    }

    public function int(string $key, int $default = 0): int
    {
        $value = $this->get($key);

        return ($value === null || $value === '') ? $default : (int) $value;
    }

    public function bool(string $key, bool $default = false): bool
    {
        $value = $this->get($key);
        if ($value === null || $value === '') {
            return $default;
        }

        return in_array(strtolower($value), ['1', 'true', 'yes', 'on'], true);
    }

    /** ".accofinder.test" — cookie domain shared by every service. */
    public function cookieDomain(): string
    {
        return $this->string('CF_COOKIE_DOMAIN', '.accofinder.test');
    }

    /**
     * `Secure` on the session cookie. Dev runs over plain http on .test, so it
     * is implied by the environment rather than set per deployment;
     * CF_COOKIE_SECURE=true/false overrides either way.
     */
    public function cookieSecure(): bool
    {
        $explicit = $this->get('CF_COOKIE_SECURE');

        return $explicit === null || $explicit === '' ? !$this->isDev() : $this->bool('CF_COOKIE_SECURE');
    }

    /** "accofinder.test" — host suffix used for ?next= whitelisting. */
    public function allowedHostSuffix(): string
    {
        return ltrim($this->cookieDomain(), '.');
    }

    public function sessionCookieName(): string
    {
        return $this->string('CF_SESSION_COOKIE', 'cf_session');
    }

    /**
     * A development-shaped environment, read from an allow-list rather than "anything
     * but prod". `production`, `prod-1`, `staging` and a typo all used to count as dev,
     * which silently kept Secure off the session cookie and let the repository's
     * published internal token stand in for a real secret. The allow-list makes an
     * unrecognised name the safe answer.
     *
     * So does no name at all. The default used to be `dev`, which left the most likely
     * mistake — an App Setting that never got created — on the unsafe side of that
     * allow-list, while every real dev box and this service's own test harness declare
     * the key. Unset now means production semantics: Secure cookies, and no reuse of
     * the published token.
     */
    public function isDev(): bool
    {
        $env = strtolower(trim($this->string('CF_APP_ENV', '')));

        return in_array($env, ['dev', 'local', 'test'], true);
    }

    /** Never log secrets: this strips the DB password. @return array<string,string> */
    public function redacted(): array
    {
        $copy = $this->values;
        foreach ($copy as $key => $value) {
            if (str_contains($key, 'PASS') || str_contains($key, 'SECRET')) {
                $copy[$key] = $value === '' ? '' : '***';
            }
        }

        return $copy;
    }
}
