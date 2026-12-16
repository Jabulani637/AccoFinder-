<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Where the other AccoFinder desks live, derived from this deployment's configuration.
 *
 * The account service used to keep this as a private method on PageController, which was fine while only
 * HTML pages needed it. It no longer is: a sign-in has to answer with the desk the member should land on
 * (§4 of docs/roles-applications-contracts-brief.md), and that answer is produced by the JSON API, not by a
 * template. So the map is a thing in itself, built once at bootstrap, and both the pages and the API read
 * the same one.
 *
 * Derivation rule, unchanged from where it came from: the sibling host is a prefix on the *registered
 * domain* of CF_PLATFORM_URL, never a prefix on the front door itself, because on Azure the front door is
 * `www.accofinder.com` and prefixing it would invent `portal.www.accofinder.com` — a host no DNS record
 * answers, yet one NextUrl would happily accept.
 *
 * An explicit CF_PORTAL & friends always wins, because that prefix trick needs a domain: on a plain
 * address like http://192.168.0.18:3021 it would invent http://portal.192.168.0.18, which no phone can
 * resolve. The web desk separates its services by port instead, and the other desks read these keys too.
 */
final class ServiceUrls
{
    /** @var array<string, string> desk key => absolute origin, no trailing slash */
    private readonly array $urls;

    public function __construct(private readonly Config $config)
    {
        $this->urls = $this->derive($config);
    }

    /**
     * @return array<string, string> web/www/portal/staff/provider/ops/chat/account
     */
    public function all(): array
    {
        return $this->urls;
    }

    public function url(string $desk): string
    {
        return $this->urls[$desk] ?? $this->urls['web'];
    }

    /**
     * The desk a host lives at, given the URL a member is about to be sent to.
     *
     * `last_desk` records which portal a member was last working in, and the only moment the account
     * service genuinely knows that is when it is doing the sending. Matching the target against this map is
     * how a redirect becomes a remembered preference without asking nine services to report one.
     */
    public function deskForUrl(string $url): ?string
    {
        $host = strtolower((string) (parse_url($url, PHP_URL_HOST) ?: ''));
        if ($host === '') {
            return null;
        }
        $port = parse_url($url, PHP_URL_PORT);
        $port = is_numeric($port) ? (int) $port : null;

        foreach ($this->urls as $desk => $candidate) {
            if (strtolower((string) (parse_url($candidate, PHP_URL_HOST) ?: '')) !== $host) {
                continue;
            }
            $candidatePort = parse_url($candidate, PHP_URL_PORT);
            if ($port !== null && is_numeric($candidatePort) && (int) $candidatePort !== $port) {
                continue;
            }

            return $desk;
        }

        return null;
    }

    /** @return array<string, string> */
    private static function derive(Config $config): array
    {
        $platform = $config->string('CF_PLATFORM_URL', 'http://accofinder.test');
        $parts = parse_url($platform) ?: [];
        $scheme = (string) ($parts['scheme'] ?? 'http');
        $apex = (string) ($parts['host'] ?? 'accofinder.test');
        $host = preg_replace('/^(?:www|account)\./', '', $apex, 1) ?: $apex;
        $port = isset($parts['port']) ? ':' . (int) $parts['port'] : '';
        $front = $scheme . '://' . $apex . $port;

        $sub = static function (string $prefix) use ($scheme, $host, $port): string {
            return $prefix === ''
                ? $scheme . '://' . $host . $port
                : $scheme . '://' . $prefix . '.' . $host . $port;
        };

        $override = static function (string $envKey, string $fallback) use ($config): string {
            $value = trim($config->string($envKey, ''));

            return $value === '' ? $fallback : rtrim($value, '/');
        };

        return [
            // The mart is the configured front door itself, not a sibling derived from its domain.
            'web' => $front,
            'www' => $override('CF_WWW', $sub('www')),
            'portal' => $override('CF_PORTAL', $sub('portal')),
            'staff' => $override('CF_STAFF', $sub('staff')),
            'provider' => $override('CF_PROVIDER', $sub('provider')),
            'ops' => $override('CF_OPS', $sub('ops')),
            'chat' => $override('CF_CHAT', $sub('chat')),
            'account' => $override('CF_ACCOUNT', $sub('account')),
        ];
    }
}
