<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Immutable HTTP request value object built from PHP superglobals.
 * JSON bodies and form bodies land in the same $body bag so controllers do not
 * care which one the browser used.
 */
final class Request
{
    /**
     * @param array<string, mixed>  $query
     * @param array<string, mixed>  $body
     * @param array<string, string> $headers lower-cased header name => value
     * @param array<string, string> $cookies
     * @param array<string, mixed>  $server
     * @param array<string, string> $params route params filled in by App
     */
    private function __construct(
        public readonly string $method,
        public readonly string $path,
        public readonly array $query,
        public readonly array $body,
        public readonly array $headers,
        public readonly array $cookies,
        public readonly array $server,
        private readonly array $params = [],
    ) {
    }

    public static function fromGlobals(): self
    {
        $server = $_SERVER;
        $method = strtoupper((string) ($server['REQUEST_METHOD'] ?? 'GET'));
        $uri = (string) ($server['REQUEST_URI'] ?? '/');
        $path = parse_url($uri, PHP_URL_PATH);
        $path = is_string($path) && $path !== '' ? $path : '/';
        $path = self::normalizePath($path);

        $headers = [];
        foreach ($server as $key => $value) {
            if (str_starts_with($key, 'HTTP_')) {
                $headers[strtolower(str_replace('_', '-', substr($key, 5)))] = (string) $value;
            }
        }
        foreach (['CONTENT_TYPE' => 'content-type', 'CONTENT_LENGTH' => 'content-length'] as $key => $name) {
            if (isset($server[$key])) {
                $headers[$name] = (string) $server[$key];
            }
        }

        return new self(
            $method,
            $path,
            $_GET ?? [],
            self::parseBody($server, $headers),
            $headers,
            array_map(static fn ($v) => (string) $v, ($_COOKIE ?? [])),
            $server,
        );
    }

    /** @param array<string, mixed> $server @param array<string, string> $headers @return array<string, mixed> */
    private static function parseBody(array $server, array $headers): array
    {
        $contentType = strtolower($headers['content-type'] ?? '');
        $raw = file_get_contents('php://input') ?: '';

        if (str_contains($contentType, 'application/json') || str_starts_with(trim($raw), '{') || str_starts_with(trim($raw), '[')) {
            if (trim($raw) === '') {
                return [];
            }
            $decoded = json_decode($raw, true);

            return is_array($decoded) ? $decoded : [];
        }

        if (strtoupper((string) ($server['REQUEST_METHOD'] ?? 'GET')) === 'GET') {
            return $_GET ?? [];
        }

        return $_POST ?? [];
    }

    private static function normalizePath(string $path): string
    {
        $path = '/' . trim(rawurldecode($path), '/');

        return $path === '/' ? '/' : rtrim($path, '/');
    }

    /** @param array<string, string> $params */
    public function withParams(array $params): self
    {
        return new self($this->method, $this->path, $this->query, $this->body, $this->headers, $this->cookies, $this->server, $params);
    }

    public function param(string $name, ?string $default = null): ?string
    {
        return $this->params[$name] ?? $default;
    }

    /** @return array<string, string> */
    public function params(): array
    {
        return $this->params;
    }

    public function header(string $name, ?string $default = null): ?string
    {
        return $this->headers[strtolower($name)] ?? $default;
    }

    /** @return array<string, string> */
    public function headers(): array
    {
        return $this->headers;
    }

    public function cookie(string $name, ?string $default = null): ?string
    {
        return $this->cookies[$name] ?? $default;
    }

    public function queryParam(string $name, ?string $default = null): ?string
    {
        $value = $this->query[$name] ?? $default;

        return is_scalar($value) ? (string) $value : $default;
    }

    public function input(string $key, mixed $default = null): mixed
    {
        return $this->body[$key] ?? $default;
    }

    public function stringInput(string $key, string $default = ''): string
    {
        $value = $this->body[$key] ?? null;
        if (is_string($value)) {
            return trim($value);
        }
        if (is_int($value)) {
            return (string) $value;
        }

        return $default;
    }

    /** @return array<string, mixed> */
    public function inputArray(string $key): array
    {
        $value = $this->body[$key] ?? null;

        return is_array($value) ? $value : [];
    }

    /** @return array<string, mixed> */
    public function all(): array
    {
        return $this->body + $this->query;
    }

    public function userAgent(): string
    {
        return substr((string) ($this->header('user-agent') ?? ''), 0, 400);
    }

    /**
     * Who asked for this. The gateway on :80 is our only peer in dev, so the
     * left-most X-Forwarded-For entry is the client; REMOTE_ADDR covers a direct
     * php -S request. Recorded on reset links, never trusted for authorisation.
     */
    public function clientIp(): string
    {
        $forwarded = (string) ($this->header('x-forwarded-for') ?? '');
        if ($forwarded !== '') {
            $first = trim(explode(',', $forwarded)[0]);
            if ($first !== '') {
                return substr($first, 0, 64);
            }
        }

        return substr((string) ($this->server['REMOTE_ADDR'] ?? ''), 0, 64);
    }

    public function host(): string
    {
        $host = (string) ($this->header('host') ?? ($this->server['SERVER_NAME'] ?? ''));

        return strtolower(preg_replace('#:\d+$#', '', $host) ?? $host) ?: '';
    }

    public function origin(): string
    {
        $scheme = (string) ($this->server['HTTPS'] ?? '') === 'on' ? 'https' : 'http';

        return $scheme . '://' . $this->host();
    }

    /** JSON API surface — decides whether errors are rendered as JSON or HTML. */
    public function wantsJson(): bool
    {
        if (str_starts_with($this->path, '/api/')) {
            return true;
        }
        $accept = strtolower((string) ($this->header('accept') ?? ''));

        return str_contains($accept, 'application/json') && !str_contains($accept, 'text/html');
    }

    public function isXmlHttpRequest(): bool
    {
        return strtolower((string) ($this->header('x-requested-with') ?? '')) === 'fetch';
    }
}
