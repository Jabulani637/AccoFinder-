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
     * The header names that a proxy in front of this service might use for the caller, across the
     * platforms this code has to run on (Azure's ARR writes `x-arr-clientaddr`, a CDN in front of a
     * load balancer writes two of these and they disagree). Only the ones present are reported.
     * Deliberately a fixed list rather than a pattern: a pattern over header names finds things like
     * `x-forwarded-host`, which is a hostname and not an address, and a diagnostic that conflates the
     * two is the kind of thing that produced F11.
     */
    private const ADDRESS_HEADERS = [
        'x-forwarded-for',
        'x-original-forwarded-for',
        'x-cluster-client-ip',
        'x-real-ip',
        'x-arr-clientaddr',
        'x-azure-clientip',
        'azure-clientip',
        'x-client-ip',
        'client-ip',
        'cf-connecting-ip',
        'true-client-ip',
        'fastly-client-ip',
        'x-nocd-remote-addr',
    ];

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

    /**
     * Uploaded files in PHP's own $_FILES shape, keyed by form field name.
     *
     * Read from the superglobal rather than carried as an eighth constructor argument for one reason:
     * parseBody() already has to know about $_POST, and a multipart body populates $_POST *and* $_FILES
     * while leaving `php://input` empty — so the two halves of one request are already split across a
     * parameter and a superglobal, and a caller that wanted them together would have to be constructed
     * twice. PHP fills $_FILES once per request, and this service handles exactly one request per
     * invocation (public/index.php), so the read cannot straddle two uploads.
     *
     * @return array<string, array<string, mixed>>
     */
    public function files(): array
    {
        return $_FILES ?? [];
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
     * Who asked for this, for throttling and audit only — never for authorisation.
     *
     * The rule lives in `ClientAddress`: a header is read only when the peer is a proxy we believe, and
     * then the chain is walked right-to-left, skipping entries that are themselves trusted proxies,
     * until an entry is reached that is not ours to believe. That is the caller. Candidate headers are
     * tried in `CF_IP_HEADERS` order and a header whose answer is not an address is rejected outright —
     * the walk does not continue leftwards past it, because that is where the caller's own writing lives.
     *
     * It used to stop at the right-most entry of `X-Forwarded-For`, on the reasoning that only the
     * nearest proxy's hop can be trusted. On Azure App Service that hop is a front-end address that
     * changes per request, so twelve failed sign-ins from one laptop made twelve separate throttle
     * buckets and the per-address limit never engaged (release report 2026-12-19, F11). Measured on
     * 2026-12-20 the same front end does not put the caller in that header at all: `X-Forwarded-For`
     * carries `20.87.80.x:<port>` and rotates, while `X-Client-IP` carries the steady public address. So
     * the walk alone was still counting a machine, and the header list became part of the fix.
     */
    public function clientIp(): string
    {
        return ClientAddress::select(
            trim((string) ($this->server['REMOTE_ADDR'] ?? '')),
            $this->addressHeaderValues(),
        );
    }

    /**
     * Every address-shaped header this request carries, name => raw value.
     *
     * @return array<string,string>
     */
    private function addressHeaderValues(): array
    {
        $present = [];
        foreach (self::ADDRESS_HEADERS as $name) {
            $value = (string) ($this->headers[$name] ?? '');
            if (trim($value) !== '') {
                $present[$name] = $value;
            }
        }

        return $present;
    }

    /**
     * What the reader actually saw, for `GET /api/internal/ip-shape` and for the warning that fires
     * when the estate is counting a platform address instead of a caller. Addresses are never
     * returned: an IP is a person's location on the network, so only its class and a fingerprint
     * leave this process.
     *
     * @return array<string, mixed>
     */
    public function clientIpShape(): array
    {
        $peer = trim((string) ($this->server['REMOTE_ADDR'] ?? ''));
        $values = $this->addressHeaderValues();
        $settings = ClientAddress::settings();
        $trace = ClientAddress::trace($peer, $values);
        $chosen = $trace['address'];
        $xff = ClientAddress::hops((string) ($values['x-forwarded-for'] ?? ''));

        return [
            'peer_class' => ClientAddress::classOf($peer),
            'peer_trusted' => ClientAddress::isProxyPeer($peer, $settings['trusted']),
            'hop_count' => count($xff),
            'hop_classes' => array_map([ClientAddress::class, 'classOf'], $xff),
            'hop_fingerprints' => array_map([ClientAddress::class, 'fingerprint'], $xff),
            'strategy' => $settings['strategy'],
            'trusted_entries' => count($settings['trusted']),
            'header_candidates' => $settings['headers'],
            // Which candidate won, or `peer` when none of them held an address. Without this the answer
            // to "is the caller being counted?" cannot be told apart from "was some header believed?".
            'chosen_from' => $trace['source'],
            'chosen_class' => ClientAddress::classOf($chosen),
            'chosen_fingerprint' => ClientAddress::fingerprint($chosen),
            'chosen_is_caller' => ClientAddress::classOf($chosen) === 'public',
        ];
    }

    /**
     * Every header this request carries that claims to name an address, as classes and digests.
     *
     * This exists because the question that produced finding F11 — which header does this platform
     * actually write, and does it hold the caller or the previous proxy — could not be settled from
     * the documentation, and guessing wrong about it is exactly what made twelve counters out of one
     * laptop. So the answer is measured instead: `tools/ip-chain-check.js` calls this a dozen times
     * from one machine and reports which header's digest holds steady (that one is the caller) and
     * which ones rotate (those are platform hops that must not be charged to).
     *
     * Names are safe to echo and addresses are not, so nothing here returns a value: each candidate
     * becomes the same two facts every diagnostic in this file uses. `entries` is how many addresses the
     * header carries, which is the difference between a front end that replaced the value and one that
     * appended to it — the single fact that decides whether a left-most reading is safe here. `hops` is
     * every entry in order, left first, because "the right-most one is the platform's and it does not
     * move" is the property the whole reading rests on, and one entry per header cannot demonstrate it.
     *
     * @return array<string, array{class: string, fingerprint: string, entries: int, hops: array<int, array{class: string, fingerprint: string}>}>
     */
    public function addressHeaders(): array
    {
        $seen = [];
        foreach (self::ADDRESS_HEADERS as $name) {
            $value = (string) ($this->headers[$name] ?? '');
            if (trim($value) === '') {
                continue;
            }

            $hops = ClientAddress::hops($value);
            $first = $hops[0] ?? '';
            $seen[$name] = [
                'class' => ClientAddress::classOf($first),
                'fingerprint' => ClientAddress::fingerprint($first),
                'entries' => count($hops),
                'hops' => array_map(static fn (string $hop): array => [
                    'class' => ClientAddress::classOf($hop),
                    'fingerprint' => ClientAddress::fingerprint($hop),
                ], $hops),
            ];
        }

        return $seen;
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
