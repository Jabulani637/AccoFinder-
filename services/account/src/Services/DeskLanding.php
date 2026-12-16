<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\ServiceUrls;
use AccoFinder\Models\User;
use AccoFinder\Repositories\UserRepository;

/**
 * Which desk an account opens, now that one account can be three things.
 *
 * The rule this replaces was a lookup table keyed on `role` — one key, one destination — and it stopped
 * being expressible the moment a grant could stack. So the answer is derived from the capability list the
 * account service already publishes (brief §4):
 *
 *   no grant            → the mart. Everybody has an account; not everybody has a portal yet.
 *   exactly one grant   → that desk, as it always was for a landlord or a provider.
 *   more than one       → the desk they were last working in, when they have been working in one.
 *
 * `last_desk` defaults to `web` precisely because "nothing yet" must not be confused with "portal" — an
 * account that hosts and provides and has never signed in from either still has to be sent somewhere, and
 * guessing the member's own priority order for them is how a host ends up in a maintenance queue.
 */
final class DeskLanding
{
    /**
     * The order a tie is broken in when a member holds several desks and has used none of them yet.
     * Staff first because an administrator who cannot find their desk is blocked from everyone else's work;
     * the host desk before the provider one because hosting is the side that pays for the job.
     */
    private const PRIORITY = ['staff', 'ops', 'portal', 'provider'];

    public function __construct(
        private readonly ServiceUrls $urls,
        private readonly UserRepository $users,
    ) {
    }

    /**
     * The desks this account may open, most senior first. `web` is where everyone is allowed and therefore
     * never a grant — it is the fallback, not a capability.
     *
     * @return list<string>
     */
    public function desksFor(User $user): array
    {
        $capabilities = $user->capabilities();
        $map = ['host' => 'portal', 'provider' => 'provider', 'staff' => 'staff', 'ops' => 'ops'];

        $desks = [];
        foreach ($capabilities as $capability) {
            $desk = $map[$capability] ?? null;
            if ($desk !== null && !in_array($desk, $desks, true)) {
                $desks[] = $desk;
            }
        }

        usort($desks, static function (string $a, string $b): int {
            return array_search($a, self::PRIORITY, true) <=> array_search($b, self::PRIORITY, true);
        });

        return $desks;
    }

    public function deskFor(User $user): string
    {
        $desks = $this->desksFor($user);
        if ($desks === []) {
            return 'web';
        }
        if (count($desks) === 1) {
            return $desks[0];
        }
        // An account may have lost a desk since it last used one — a revoked grant must not keep
        // redirecting an administrator to the desk that used to be theirs.
        if (in_array($user->lastDesk, $desks, true)) {
            return $user->lastDesk;
        }

        return $desks[0];
    }

    public function urlFor(User $user): string
    {
        return $this->urls->url($this->deskFor($user));
    }

    /**
     * Remembers the desk a member was just sent to, so the next sign-in opens where they left off.
     *
     * Called by the door every successful sign-in already passes through (/session-check), because that is
     * the one place this service holds both the session and the destination. Writing it here rather than
     * asking each desk to report usage keeps nine services out of it; the cost is that a member who types
     * portal.accofinder.com directly is not counted, which the next sign-in corrects.
     */
    public function remember(User $user, string $targetUrl): void
    {
        $desk = $this->urls->deskForUrl($targetUrl);
        if ($desk === null || $desk === 'web' || $desk === 'www' || $desk === $user->lastDesk) {
            return;
        }
        if (!in_array($desk, $this->desksFor($user), true)) {
            // A ?next= to a desk the account cannot open is a one-off visit, not a preference.
            return;
        }

        $this->users->setLastDesk($user->id, $desk);
    }
}
