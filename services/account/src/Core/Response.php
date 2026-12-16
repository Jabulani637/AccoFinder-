<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * HTTP response value object with json/html/redirect helpers and an explicit
 * cookie builder (we hand-assemble Set-Cookie so the attributes match
 * CONTRACTS.md §1 exactly and are visible in tests).
 */
final class Response
{
    /** @param array<string, list<string>> $headers */
    private function __construct(
        public readonly int $status,
        private array $headers = [],
        private readonly string $body = '',
        /** @var list<array<string, scalar|null>> */
        private array $cookies = [],
    ) {
    }

    /** @param array<string, mixed> $data */
    public static function json(array $data, int $status = 200): self
    {
        $body = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT) ?: '{}';

        return new self($status, ['content-type' => ['application/json; charset=utf-8']], $body);
    }

    /** @param array<string, mixed> $extra merged into the "error" object */
    public static function error(string $code, string $message, int $status, array $extra = []): self
    {
        return self::json(['error' => ['code' => $code, 'message' => $message] + $extra], $status);
    }

    public static function html(string $html, int $status = 200): self
    {
        return new self($status, ['content-type' => ['text/html; charset=utf-8']], $html);
    }

    public static function text(string $text, int $status = 200): self
    {
        return new self($status, ['content-type' => ['text/plain; charset=utf-8']], $text);
    }

    public static function redirect(string $url, int $status = 302): self
    {
        return new self($status, ['location' => [$url]]);
    }

    public static function notFoundPage(string $body = 'Not found'): self
    {
        return self::html($body, 404);
    }

    /**
     * A file off disk, with its own content type.
     *
     * Its reason for existing is the applicant's proof document: `text()` would declare it plain and a PDF
     * would download as a page of garbage, while `withHeader('Content-Type', …)` would append a second header
     * to the one the factory already set. The body is read whole because the ceiling on these uploads is
     * 10 MB and a streamed read would need a kernel-level flush this hand-rolled Response does not have.
     */
    public static function file(string $path, string $mime, string $filename = '', bool $inline = true): self
    {
        $body = is_readable($path) ? (string) file_get_contents($path) : '';
        $safe = preg_replace('/[^A-Za-z0-9 ._-]/', '', $filename) ?? '';
        $headers = [
            'content-type' => [$mime === '' ? 'application/octet-stream' : $mime],
            'content-length' => [(string) strlen($body)],
        ];
        if ($safe !== '') {
            $headers['content-disposition'] = [($inline ? 'inline' : 'attachment') . '; filename="' . $safe . '"'];
        }

        return new self(200, $headers, $body);
    }

    /**
     * @param string $name    cookie name
     * @param string $value   raw value ('' + maxAge 0 expires it)
     * @param int    $maxAge  seconds; 0 with a blank value expires the cookie
     * @param bool   $httpOnly
     * @param string $sameSite Lax|Strict|None
     * @param string $domain   leading-dot shared domain, '' for host-only
     */
    public static function cookieSpec(
        string $name,
        string $value,
        int $maxAge,
        bool $httpOnly = true,
        string $sameSite = 'Lax',
        string $path = '/',
        string $domain = '',
        bool $secure = false,
    ): array {
        return [
            'name' => $name,
            'value' => $value,
            'maxAge' => $maxAge,
            'httpOnly' => $httpOnly,
            'sameSite' => $sameSite,
            'path' => $path,
            'domain' => $domain,
            'secure' => $secure,
        ];
    }

    public function withCookie(array $spec): self
    {
        $clone = clone $this;
        $clone->cookies[] = $spec;

        return $clone;
    }

    public function withHeader(string $name, string $value): self
    {
        $clone = clone $this;
        $clone->headers[strtolower($name)][] = $value;

        return $clone;
    }

    public function status(): int
    {
        return $this->status;
    }

    public function body(): string
    {
        return $this->body;
    }

    /** @return array<string, list<string>> */
    public function headers(): array
    {
        return $this->headers;
    }

    /** @return list<string> Set-Cookie header values (mostly for tests/Console) */
    public function cookieHeaders(): array
    {
        return array_map([$this, 'renderCookie'], $this->cookies);
    }

    /** @param array<string, scalar|null> $spec */
    private function renderCookie(array $spec): string
    {
        $name = (string) ($spec['name'] ?? 'cf_session');
        $value = (string) ($spec['value'] ?? '');
        $maxAge = (int) ($spec['maxAge'] ?? 0);
        $parts = [$name . '=' . rawurlencode($value)];

        if ($maxAge > 0) {
            $parts[] = 'Max-Age=' . $maxAge;
            $parts[] = 'Expires=' . gmdate('D, d M Y H:i:s', time() + $maxAge) . ' GMT';
        } else {
            $parts[] = 'Max-Age=0';
            $parts[] = 'Expires=Thu, 01 Jan 1970 00:00:00 GMT';
        }

        $parts[] = 'Path=' . ((string) ($spec['path'] ?? '/'));
        $domain = (string) ($spec['domain'] ?? '');
        if ($domain !== '') {
            $parts[] = 'Domain=' . $domain;
        }
        if (($spec['httpOnly'] ?? true) !== false) {
            $parts[] = 'HttpOnly';
        }
        $sameSite = (string) ($spec['sameSite'] ?? 'Lax');
        if ($sameSite !== '') {
            $parts[] = 'SameSite=' . $sameSite;
        }
        if (($spec['secure'] ?? false) !== false) {
            $parts[] = 'Secure';
        }

        return implode('; ', $parts);
    }

    /** Writes the response out; called only from public/index.php. */
    public function send(): void
    {
        if (!headers_sent()) {
            http_response_code($this->status);
            foreach ($this->headers as $name => $values) {
                $replace = true;
                foreach ($values as $value) {
                    header($name . ': ' . $value, $replace);
                    $replace = false;
                }
            }
            foreach ($this->cookies as $spec) {
                header('Set-Cookie: ' . $this->renderCookie($spec), false);
            }
        }
        if ($this->body !== '') {
            echo $this->body;
        }
    }
}
