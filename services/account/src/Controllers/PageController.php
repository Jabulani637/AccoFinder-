<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\NextUrl;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Core\View;
use AccoFinder\Services\AuthService;

/**
 * The Facebook-accounts-style HTML pages this service owns: /register, /login
 * and the "who am I" home page. They post to the same JSON API the browser
 * bundles use, so there is exactly one implementation of every rule.
 */
final class PageController
{
    public function __construct(
        private readonly View $view,
        private readonly AuthService $auth,
        private readonly Config $config,
        private readonly NextUrl $nextUrl,
    ) {
    }

    /** GET /login?next=… */
    public function loginForm(Request $request): Response
    {
        return $this->page('login', $request, 'Log in to AccoFinder');
    }

    /** GET /register?next=… */
    public function registerForm(Request $request): Response
    {
        return $this->page('register', $request, 'Create your AccoFinder account');
    }

    /** GET /verify?email=…&next=… — the code-entry step registration sends you to. */
    public function verifyForm(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $vars['title'] = 'Confirm your AccoFinder account';
        $vars['bare'] = true;
        $vars['prefillEmail'] = (string) $request->queryParam('email', '');

        return Response::html($this->view->render('verify', $vars));
    }

    /** GET /forgot-password */
    public function forgotPasswordForm(Request $request): Response
    {
        return $this->page('forgot', $request, 'Reset your AccoFinder password');
    }

    /**
     * GET /reset?token=… — target of the emailed link. The token is only ever
     * placed into the form by the template (escaped), never into a redirect.
     */
    public function resetForm(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $vars['title'] = 'Choose a new password';
        $vars['bare'] = true;
        $vars['resetToken'] = (string) $request->queryParam('token', '');

        return Response::html($this->view->render('reset', $vars));
    }

    /**
     * GET /session-check?next=… — the only door out of a successful sign-in.
     *
     * The pages used to jump straight from "the server said yes" to the role's portal, which made a
     * session the browser refused invisible: the next site had no cookie to send, bounced back to
     * /login, and the member read the loop as a wrong password. This route is on the host that minted
     * the cookie, so it is the one place that can tell the two answers apart — and it has to say so
     * out loud, because the failure is in the deployment rather than in anything the member typed.
     */
    public function sessionCheck(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $target = $vars['next'];

        // A ?next= that names this route would restart the check whose whole job is to end.
        if (strcasecmp((string) (parse_url($target, PHP_URL_PATH) ?: '/'), '/session-check') === 0) {
            $target = $vars['fallbackUrl'];
        }

        if (is_array($vars['user'])) {
            return Response::redirect($target);
        }

        $vars['title'] = 'Your browser did not keep the session';
        $vars['bare'] = true;
        $vars['target'] = $target;
        $vars['cookieDomain'] = $this->config->cookieDomain();
        $vars['thisHost'] = $request->host();
        $targetHost = strtolower((string) (parse_url($target, PHP_URL_HOST) ?: ''));
        $vars['targetLabel'] = $targetHost === '' ? 'AccoFinder' : $targetHost;
        // Measured rather than assumed: a cookie whose Domain= the address in the bar is not inside
        // of is one the browser must throw away, and that is a fact about this deployment, not about
        // the password. Saying "the session was refused" without naming which of the two did not
        // happen would leave the member checking something that was never wrong.
        $suffix = strtolower(ltrim($vars['cookieDomain'], '.'));
        $vars['domainMismatch'] = $suffix === '' || !($vars['thisHost'] === $suffix
            || str_ends_with($vars['thisHost'], '.' . $suffix));

        return Response::html($this->view->render('session-check', $vars));
    }

    /** GET / — who am I (or a login prompt when there is no session). */
    public function home(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $vars['title'] = $vars['user'] !== null ? 'Your AccoFinder account' : 'AccoFinder account';

        return Response::html($this->view->render('home', $vars));
    }

    /** HTML error page (used by App for 404/405/500 on browser routes). */
    public function errorPage(int $status, string $title, string $message): Response
    {
        $platform = $this->config->string('CF_PLATFORM_URL', 'http://accofinder.localhost');

        return Response::html($this->view->render('error', [
            'title' => $title,
            'status' => $status,
            'message' => $message,
            'user' => null,
            'platformUrl' => $platform,
            'accountUrl' => $this->config->string('CF_PUBLIC_URL', $platform),
            'urls' => $this->serviceUrls(),
            'next' => '',
            'nextParam' => '',
            'fallbackUrl' => $platform,
            'roles' => [],
        ]), $status);
    }

    /**
     * Sibling services, derived from the platform URL so the dev box and a real
     * domain both work: http://accofinder.localhost -> http://portal.accofinder.localhost.
     *
     * A CF_PORTAL & friends override wins because that prefix trick needs a domain: on a
     * plain address like http://192.168.0.18:3021 it would invent http://portal.192.168.0.18,
     * which no DNS can answer. The phone preview separates its services by port instead,
     * and the web service already reads these same keys.
     *
     * @return array<string, string>
     */
    private function serviceUrls(): array
    {
        $platform = $this->config->string('CF_PLATFORM_URL', 'http://accofinder.localhost');
        $parts = parse_url($platform) ?: [];
        $scheme = (string) ($parts['scheme'] ?? 'http');
        $host = (string) ($parts['host'] ?? 'accofinder.localhost');
        $port = isset($parts['port']) ? ':' . (int) $parts['port'] : '';

        $sub = static function (string $prefix) use ($scheme, $host, $port): string {
            return $prefix === ''
                ? $scheme . '://' . $host . $port
                : $scheme . '://' . $prefix . '.' . $host . $port;
        };

        $override = function (string $envKey, string $fallback): string {
            $value = trim($this->config->string($envKey, ''));

            return $value === '' ? $fallback : rtrim($value, '/');
        };

        return [
            'web' => $sub(''),
            'www' => $override('CF_WWW', $sub('www')),
            'portal' => $override('CF_PORTAL', $sub('portal')),
            'staff' => $override('CF_STAFF', $sub('staff')),
            'provider' => $override('CF_PROVIDER', $sub('provider')),
            'chat' => $override('CF_CHAT', $sub('chat')),
            'account' => $override('CF_ACCOUNT', $sub('account')),
        ];
    }

    private function page(string $template, Request $request, string $title): Response
    {
        $vars = $this->baseVars($request);
        $vars['title'] = $title;
        $vars['bare'] = true;

        return Response::html($this->view->render($template, $vars));
    }

    /**
     * Vars every page needs. The post-success redirect is resolved here (never in
     * the browser), so nobody can widen the ?next= whitelist client-side.
     *
     * @return array<string, mixed>
     */
    private function baseVars(Request $request): array
    {
        $fallback = $this->config->string('CF_PLATFORM_URL', 'http://accofinder.localhost');
        $nextRaw = $request->queryParam('next');
        $next = $this->nextUrl->sanitize($nextRaw, $fallback);
        $user = $this->auth->authenticate($request->cookie($this->config->sessionCookieName()));
        $urls = $this->serviceUrls();

        return [
            'user' => $user?->toSessionArray(),
            'next' => $next,
            'nextExplicit' => $nextRaw !== null && $nextRaw !== '' && $next !== $fallback,
            'nextParam' => ($nextRaw !== null && $nextRaw !== '' && $next !== $fallback)
                ? '?next=' . rawurlencode($next)
                : '',
            'fallbackUrl' => $fallback,
            'accountUrl' => $this->config->string('CF_PUBLIC_URL', $request->origin()),
            'platformUrl' => $fallback,
            'urls' => $urls,
            // CONTRACTS §2: every role lands on its OWN portal when nothing asked otherwise
            'roleLanding' => [
                'seeker' => $urls['web'],
                'landlord' => $urls['portal'],
                'provider' => $urls['provider'],
                'staff' => $urls['staff'],
                'admin' => $urls['staff'],
            ],
            'selfPath' => $request->path,
            'cookieName' => $this->config->sessionCookieName(),
            'isDev' => $this->config->string('CF_APP_ENV', 'production') !== 'production',
            // Drawn from the settings the server actually enforces: a screen that promised
            // "an hour" while CF_RESET_TTL_MINUTES said 20 would be a lie its own author
            // changed the number to tell.
            'codeTtlMinutes' => max(1, $this->config->int('CF_OTP_TTL_MINUTES', 10)),
            'resendSeconds' => max(1, $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60)),
            'resetTtlMinutes' => max(1, $this->config->int('CF_RESET_TTL_MINUTES', 20)),
            'roles' => [
                // hi-fi 02 "I am a": the card names what the member is and says what they
                // came to do. The value stays the internal slug every role gate checks.
                ['value' => 'seeker', 'label' => 'Seeker', 'hint' => 'Looking to rent', 'icon' => 'i-search'],
                ['value' => 'landlord', 'label' => 'Landlord', 'hint' => 'Listing a place', 'icon' => 'i-home'],
                ['value' => 'provider', 'label' => 'Provider', 'hint' => 'Maintenance services', 'icon' => 'i-wrench'],
            ],
        ];
    }
}
