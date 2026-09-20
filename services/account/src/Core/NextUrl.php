<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * ?next= whitelist. The account service is the login endpoint every other
 * subdomain points at, so a naive redirect would be an open redirect.
 *
 * Accepted: relative paths ("/listings/5") and absolute URLs whose host is
 * accofinder.localhost or a subdomain of it. Everything else -> fallback.
 */
final class NextUrl
{
    /** @param list<int> $allowedPorts ports accepted on whitelisted absolute URLs (default 80/443 only) */
    public function __construct(
        private readonly string $allowedHostSuffix,
        private readonly array $allowedPorts = [80, 443],
    ) {
    }

    public function sanitize(?string $next, string $fallback = '/'): string
    {
        $next = trim((string) $next);
        if ($next === '') {
            return $fallback;
        }

        // protocol-relative ("//evil.com") and backslash tricks are relative-looking but are not
        if (str_starts_with($next, '//') || str_starts_with($next, '\\') || str_contains($next, "\r") || str_contains($next, "\n")) {
            return $fallback;
        }

        if ($next[0] === '/') {
            return $this->guardSchemeLike($next) ? $fallback : $next;
        }

        $parts = parse_url($next);
        if (!is_array($parts) || empty($parts['host'])) {
            return $fallback;
        }
        $scheme = strtolower((string) ($parts['scheme'] ?? ''));
        if (!in_array($scheme, ['http', 'https'], true)) {
            return $fallback;
        }

        $host = strtolower((string) $parts['host']);
        $suffix = strtolower(ltrim($this->allowedHostSuffix, '.'));
        if ($suffix === '' || !($host === $suffix || str_ends_with($host, '.' . $suffix))) {
            return $fallback;
        }

        // a whitelisted host on a random port is still a redirect off-platform
        if (!empty($parts['port']) && !in_array((int) $parts['port'], $this->allowedPorts, true)) {
            return $fallback;
        }

        return $this->rebuild($parts);
    }

    /** rejects "javascript:alert(1)" style values sneaked in as a "path" */
    private function guardSchemeLike(string $value): bool
    {
        return (bool) preg_match('#^/+(?:[a-z][a-z0-9+.-]*:|\\\\)#i', $value);
    }

    /** @param array<string, mixed> $parts normalised absolute URL, query/fragment preserved */
    private function rebuild(array $parts): string
    {
        $url = strtolower((string) $parts['scheme']) . '://' . (string) $parts['host'];
        if (!empty($parts['port'])) {
            $url .= ':' . (int) $parts['port'];
        }
        $url .= (string) ($parts['path'] ?? '/');
        if (!empty($parts['query'])) {
            $url .= '?' . (string) $parts['query'];
        }
        if (!empty($parts['fragment'])) {
            $url .= '#' . (string) $parts['fragment'];
        }

        return $url;
    }

    /** Query string ("?next=…") preserved for links inside the pages. */
    public function asQueryParam(?string $next): string
    {
        return $next === null || $next === '' ? '' : '?next=' . rawurlencode($next);
    }
}
