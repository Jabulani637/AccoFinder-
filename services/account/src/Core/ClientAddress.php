<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Which network address a request should be charged to — for throttling and audit only,
 * never for authorisation.
 *
 * Why this class exists
 * ---------------------
 * `Request::clientIp()` used to answer with the *right-most* `X-Forwarded-For` entry, on the
 * reasoning that every hop to its left was written by a client and only the hop appended by the
 * proxy nearest to us can be believed. That reasoning is sound and the answer was still wrong: on
 * Azure App Service the nearest hop is not the caller, it is one of the platform's front-end
 * addresses, and it changes from request to request. Measured on production on 2026-12-19: twelve
 * wrong-password attempts made one second apart from one laptop created twelve separate
 * `login|address` buckets of exactly one attempt each, so the per-address limit never engaged. The
 * same class of failure would have made the sign-up-per-address limit decorative.
 *
 * The correct question is not "which entry is right-most" but "how many hops do I actually
 * believe". That is the standard trusted-proxy walk: start at the peer socket, and while the entry
 * you are holding names a proxy you trust, step one entry to the left. The first entry that is not
 * a trusted proxy is the caller — and a caller who prepends a forged address to the header is
 * ignored, because the walk never reaches it. It also degrades safely: if the trust list is empty
 * the answer is the peer address, which is the address we can actually verify.
 *
 * Strategies are selectable (`CF_IP_STRATEGY`) rather than assumed, for one reason: which hop the
 * platform appends is a property of the deployment, not of this code, and the estate runs behind a
 * gateway locally and behind App Service's front end in production. The default is `walk`. The
 * shape of a live request can be read back without guessing from
 * `InternalController::ipShape()` (`GET /api/internal/ip-shape`), and `AuthService::noteFailedLogin()`
 * writes one warning line per worker when the chosen address is not a public one — the signature of
 * counting the platform instead of the caller, which is how release-report finding F11 stayed hidden:
 * the protection was in place, running, and charging the wrong entity.
 */
final class ClientAddress
{
    /** Right-to-left walk over the trusted set. The default, and the correct answer on both grounds. */
    public const STRATEGY_WALK = 'walk';

    /** The shipped-2026-12-19 behaviour: the hop the nearest proxy appended. Kept for comparison. */
    public const STRATEGY_LAST = 'last';

    /** The naive reading, which any caller can rotate to buy fresh buckets. Only for the canary. */
    public const STRATEGY_FIRST = 'first';

    private const STRATEGIES = [self::STRATEGY_WALK, self::STRATEGY_LAST, self::STRATEGY_FIRST];

    /**
     * Deployment settings, set once by `App::bootstrap()` from `CF_IP_STRATEGY` and
     * `CF_TRUSTED_PROXIES`. Held here rather than read from `Config` inside `Request` because
     * `Request` is a value object built from superglobals and the test harness constructs a Config
     * without touching the singleton — an implicit `Config::load()` would make the answer depend on
     * which file happened to be on disk.
     *
     * @var array{strategy: string, trusted: string[]}
     */
    private static array $settings = ['strategy' => self::STRATEGY_WALK, 'trusted' => []];

    /** @param string[] $trusted */
    public static function configure(?string $strategy = null, ?array $trusted = null): void
    {
        if ($strategy !== null) {
            self::$settings['strategy'] = self::normaliseStrategy($strategy);
        }

        if ($trusted !== null) {
            self::$settings['trusted'] = array_values(array_filter(array_map('trim', $trusted), static fn (string $e): bool => $e !== ''));
        }
    }

    /** @return array{strategy: string, trusted: string[]} */
    public static function settings(): array
    {
        return self::$settings;
    }

    /**
     * The deployment answer for one request, with the configured strategy and trust list.
     *
     * @param string[]|null $trusted
     */
    public static function fromRequest(string $peer, string $forwarded, ?array $trusted = null, ?string $strategy = null): string
    {
        return self::resolve(
            $peer,
            $forwarded,
            $trusted ?? self::$settings['trusted'],
            $strategy ?? self::$settings['strategy'],
        );
    }

    /**
     * @param string[] $trusted extra CIDRs/IPs believed as proxies (CF_TRUSTED_PROXIES)
     */
    public static function resolve(
        string $peer,
        string $forwarded,
        array $trusted = [],
        string $strategy = self::STRATEGY_WALK,
    ): string {
        $peer = self::normalise($peer);
        $hops = self::hops($forwarded);

        if ($hops === []) {
            return $peer;
        }

        // An unverified peer may have written anything into the header, so the header is not read.
        if (!self::isProxyPeer($peer, $trusted)) {
            return $peer;
        }

        return match ($strategy) {
            self::STRATEGY_FIRST => self::normalise($hops[0]),
            self::STRATEGY_LAST => self::normalise($hops[count($hops) - 1]),
            default => self::walk($hops, $trusted, $peer),
        };
    }

    /**
     * Step left from the nearest hop while the entry in hand is a proxy we believe. The first entry
     * that is not ours to believe is the caller. If every entry is believed, the header describes a
     * chain of proxies and nothing else, so the left-most one is the furthest thing we have.
     */
    private static function walk(array $hops, array $trusted, string $fallback): string
    {
        for ($i = count($hops) - 1; $i >= 0; $i -= 1) {
            $candidate = self::normalise($hops[$i]);
            if ($candidate === '') {
                continue;
            }

            if (!self::isProxyPeer($candidate, $trusted)) {
                return $candidate;
            }
        }

        $leftmost = self::normalise($hops[0]);

        return $leftmost !== '' ? $leftmost : $fallback;
    }

    /** @return string[] left to right, trimmed, empty entries dropped */
    public static function hops(string $forwarded): array
    {
        $parts = array_map('trim', explode(',', $forwarded));
        $parts = array_values(array_filter($parts, static fn (string $hop): bool => $hop !== ''));

        return array_map([self::class, 'normalise'], $parts);
    }

    /** Strip a zone id and surrounding brackets, and cap the length: this value is stored. */
    public static function normalise(string $address): string
    {
        $address = trim($address);
        if ($address === '') {
            return '';
        }

        $address = trim($address, '[]');
        $zone = strpos($address, '%');
        if ($zone !== false) {
            $address = substr($address, 0, $zone);
        }

        return substr($address, 0, 64);
    }

    /**
     * Is this address one whose `X-Forwarded-For` we may read?
     *
     * Two ways to be believed: the address is not a routable one — loopback, private, link-local — in
     * which case it cannot have come from the internet and can only be a machine in front of us, which
     * is what makes the dev gateway and a campus network work with no configuration at all; or it is
     * listed in `CF_TRUSTED_PROXIES`. A public peer that nobody listed is refused, and the header it
     * sent is dropped on the floor: it is the one input here that a stranger controls.
     *
     * @param string[] $trusted
     */
    public static function isProxyPeer(string $address, array $trusted = []): bool
    {
        $address = self::normalise($address);
        if ($address === '' || filter_var($address, FILTER_VALIDATE_IP) === false) {
            return false;
        }

        $uninteresting = filter_var(
            $address,
            FILTER_VALIDATE_IP,
            FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE,
        ) !== false;
        if (!$uninteresting) {
            return true;
        }

        foreach ($trusted as $entry) {
            $entry = trim($entry);
            if ($entry === '' || $entry === '*') {
                continue;
            }

            if (str_contains($entry, '/')) {
                if (self::inCidr($address, $entry)) {
                    return true;
                }

                continue;
            }

            if (self::normalise($entry) === $address) {
                return true;
            }
        }

        return false;
    }

    /** One octet of an address, one bit at a time. Handles v4 and v6 without an extension. */
    public static function inCidr(string $address, string $cidr): bool
    {
        [$network, $bits] = array_pad(explode('/', trim($cidr), 2), 2, '');
        $address = self::normalise($address);
        $network = self::normalise($network);
        $bits = (int) $bits;

        $packedAddress = @inet_pton($address);
        $packedNetwork = @inet_pton($network);
        if ($packedAddress === false || $packedNetwork === false) {
            return false;
        }

        if (strlen($packedAddress) !== strlen($packedNetwork)) {
            return false;
        }

        $width = strlen($packedAddress) * 8;
        if ($bits < 0 || $bits > $width) {
            return false;
        }

        $whole = intdiv($bits, 8);
        if ($whole > 0 && substr($packedAddress, 0, $whole) !== substr($packedNetwork, 0, $whole)) {
            return false;
        }

        $remainder = $bits % 8;
        if ($remainder === 0) {
            return true;
        }

        $mask = 0xff << (8 - $remainder) & 0xff;

        return (ord($packedAddress[$whole]) & $mask) === (ord($packedNetwork[$whole]) & $mask);
    }

    /**
     * What kind of address is this, for the diagnostic and the warning. A chosen address that is not
     * `public` means the counter is tracking a machine on a network rather than a caller.
     *
     * The classes are named rather than lumped because the warning has to be readable: "charging a
     * loopback address" is a container that lost its route, "charging a link-local one" is a service
     * mesh, and "charging a private one" is a NAT or an unlisted load balancer — three different
     * fixes. PHP's own filters cannot tell them apart, and they do not know that 169.254.0.0/16 is
     * link-local rather than loopback, which is why this reads the bytes.
     *
     * Note what is deliberately absent: 100.64.0.0/10, the carrier-grade NAT range, answers `public`
     * here because PHP says so. That is the honest reading for this platform's throttle — a household
     * behind a Telkom or Rain NAT address is charged as one caller, which is what the per-address
     * limit is for — and `isProxyPeer()` will believe it if an operator lists it.
     */
    public static function classOf(string $address): string
    {
        $address = self::normalise($address);
        if ($address === '' || filter_var($address, FILTER_VALIDATE_IP) === false) {
            return 'invalid';
        }

        if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false) {
            return 'public';
        }

        $packed = @inet_pton($address);
        if ($packed === false) {
            return 'invalid';
        }

        $width = strlen($packed);
        if ($width === 4) {
            $first = ord($packed[0]);
            $second = ord($packed[1]);

            return match (true) {
                $first === 127 => 'loopback',
                $first === 10 => 'private',
                $first === 192 && $second === 168 => 'private',
                $first === 172 && $second >= 16 && $second <= 31 => 'private',
                $first === 169 && $second === 254 => 'link-local',
                default => 'reserved',
            };
        }

        if ($width !== 16) {
            return 'invalid';
        }

        // ::ffff:a.b.c.d — how a v4 peer arrives through a dual-stack socket, and the answer must be
        // the v4 one rather than "somebody's odd v6 address".
        if (substr($packed, 0, 10) === str_repeat("\x00", 10) && substr($packed, 10, 2) === "\xff\xff") {
            $mapped = @inet_ntop(substr($packed, 12));

            return is_string($mapped) ? self::classOf($mapped) : 'invalid';
        }

        return match (true) {
            $packed === str_repeat("\x00", 15) . "\x01" => 'loopback',
            (ord($packed[0]) & 0xfe) === 0xfc => 'private',           // fc00::/7
            ord($packed[0]) === 0xfe && (ord($packed[1]) & 0xc0) === 0x80 => 'link-local', // fe80::/10
            default => 'reserved',
        };
    }

    /** Address kept out of logs and payloads: this is a person's location on the network. */
    public static function fingerprint(string $address): string
    {
        $address = self::normalise($address);

        return $address === '' ? '' : substr(hash('sha256', strtolower($address)), 0, 12);
    }

    public static function normaliseStrategy(?string $strategy): string
    {
        $strategy = strtolower(trim((string) $strategy));

        return in_array($strategy, self::STRATEGIES, true) ? $strategy : self::STRATEGY_WALK;
    }

    /** @return string[] */
    public static function parseTrustList(string $raw): array
    {
        $entries = array_map('trim', preg_split('/[,\s]+/', $raw) ?: []);

        return array_values(array_filter($entries, static fn (string $e): bool => $e !== ''));
    }
}
