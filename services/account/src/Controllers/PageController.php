<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\NextUrl;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Core\ServiceUrls;
use AccoFinder\Core\View;
use AccoFinder\Models\User;
use AccoFinder\Services\AuthService;
use AccoFinder\Services\DeskLanding;

/**
 * The Facebook-accounts-style HTML pages this service owns: /register, /login
 * and the "who am I" home page. They post to the same JSON API the browser
 * bundles use, so there is exactly one implementation of every rule.
 */
final class PageController
{
    /**
     * The signed-in account, read at most once per request.
     *
     * /session-check needs the record itself rather than the array the templates get: it asks DeskLanding
     * for a destination from it, and writes `last_desk` back through it. Resolving the user twice on a page
     * that runs once per sign-in would be two identity reads for one answer, and PHP gives this object a
     * single request per process, so the memo cannot go stale the way a long-lived one would.
     */
    private ?User $memoUser = null;
    private bool $memoRead = false;

    public function __construct(
        private readonly View $view,
        private readonly AuthService $auth,
        private readonly Config $config,
        private readonly NextUrl $nextUrl,
        private readonly ServiceUrls $urls,
        private readonly DeskLanding $desks,
    ) {
    }

    private function pageUser(Request $request): ?User
    {
        if (!$this->memoRead) {
            $this->memoUser = $this->auth->authenticateForPage($request->cookie($this->config->sessionCookieName()));
            $this->memoRead = true;
        }

        return $this->memoUser;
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
        $user = $this->pageUser($request);
        $vars = $this->baseVars($request);
        // Nothing asked for a destination, so the account decides its own: the desk the grants allow,
        // which for a member with none is the mart. A ?next= still outranks this — a desk that refused an
        // unqualified visitor sends them back here with the address they actually wanted.
        $target = $vars['nextExplicit'] ? $vars['next'] : ($user !== null ? $vars['landing'] : $vars['next']);

        // A ?next= that names this route would restart the check whose whole job is to end.
        if (strcasecmp((string) (parse_url($target, PHP_URL_PATH) ?: '/'), '/session-check') === 0) {
            $target = $vars['fallbackUrl'];
        }

        if ($user !== null) {
            // Sent to a desk this account holds? Remember it, so the next sign-in opens there rather than
            // at the front door. A ?next= to a desk they cannot open is deliberately not recorded —
            // DeskLanding::remember() checks that, because one visit through a handoff is not a habit.
            $this->desks->remember($user, $target);

            return Response::redirect($this->withHandoff($target, $request));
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
        // `*.localhost` is special-cased by browsers: even a host inside it does not receive the
        // cookie, so the screen must name the deployment instead of the password.
        $suffix = strtolower(ltrim($vars['cookieDomain'], '.'));
        $dot = strrpos($suffix, '.');
        $tld = $dot === false ? $suffix : substr($suffix, $dot + 1);
        $vars['domainMismatch'] = $suffix === '' || $tld === 'localhost'
            || !($vars['thisHost'] === $suffix || str_ends_with($vars['thisHost'], '.' . $suffix));

        return Response::html($this->view->render('session-check', $vars));
    }

    /**
     * GET /mfa/step-up?next=…&again=1 — the second factor that opens the Host Portal's protected pages.
     *
     * Why the page is here rather than inside the portal: the factor belongs to the identity service, along with
     * the channels it can be sent on, the attempt limits, and the session row the answer is written to. A desk
     * that ran its own code-entry form would need its own copy of all four and a credential to trust afterwards —
     * which is precisely the arrangement /session-check exists to untangle. The portal asks
     * GET /api/internal/session/step-up, and when the answer is no it sends the browser here with the address it
     * wanted; this page sends the code, stamps the sign-in's family, and hands the member on.
     *
     * `?again=1` is the portal's way of asking for a *fresh* verification (CF_STEP_UP_FRESH_MINUTES) for a
     * sensitive action. Without it a remembered verification passes straight through, because asking a member to
     * type a code they have already typed this session is not protection, it is friction — and with it there is
     * no loop to build: the page never answers "verified" to a request that said otherwise.
     */
    public function stepUpForm(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $user = $this->pageUser($request);
        $target = $vars['nextExplicit'] ? $vars['next'] : $vars['fallbackUrl'];

        // A ?next= naming this page would restart the step whose job is to end.
        if (strcasecmp((string) (parse_url($target, PHP_URL_PATH) ?: '/'), '/mfa/step-up') === 0) {
            $target = $vars['fallbackUrl'];
        }

        if ($user === null) {
            // Nothing to stamp a verification onto. Sign in first, then come back for the step.
            return Response::redirect(
                rtrim($vars['accountUrl'], '/') . '/login?next=' . rawurlencode($this->stepUpAddress($target, $request)),
            );
        }

        $state = $this->auth->stepUpState($request->cookie($this->config->sessionCookieName()));
        if (!$state['required']) {
            // The account holds no host desk, so there is nothing this factor could unlock. The portal still
            // refuses the page on its own grant check; sending the member to a code form here would blame them
            // for a desk they were never given.
            return Response::redirect($this->withHandoff($target, $request));
        }
        if ($state['verified_at'] !== null && $request->queryParam('again') !== '1') {
            return Response::redirect($this->withHandoff($target, $request));
        }

        $vars['title'] = 'Confirm it is really you';
        $vars['bare'] = true;
        $vars['stepUp'] = $state;
        $vars['target'] = $target;
        $vars['again'] = $request->queryParam('again') === '1';
        $targetHost = strtolower((string) (parse_url($target, PHP_URL_HOST) ?: ''));
        $vars['targetLabel'] = $targetHost === '' ? 'AccoFinder' : $targetHost;
        // Where the code goes, printed masked: the member needs to know which mailbox to open, and a screen
        // reached by a redirect needs to say it without becoming a way to read other people's addresses.
        $vars['sentTo'] = $this->maskAddress((string) $user->email);
        /* Read off the record, not $vars['user']: toSessionArray() publishes the identity a desk needs
           (id, name, email, grants) and deliberately not the contact fields, so a phone that exists would
           look absent here and the page would hide a channel the member actually has. And the channel is
           asked of the service, not of the column: with the text switch off, `$user->phone` is a number
           nothing will dial, and the button would promise a code the mailbox then receives instead. */
        $vars['phoneSet'] = $this->auth->smsChannelOpen($user);

        return Response::html($this->view->render('mfa-step-up', $vars));
    }

    /**
     * This page, addressed at the destination it was asked for — the value a ?next= chain carries so a sign-in
     * started from a protected host page still ends there rather than at the platform home.
     */
    private function stepUpAddress(string $target, Request $request): string
    {
        $base = rtrim($this->config->string('CF_PUBLIC_URL', $request->origin()), '/') . '/mfa/step-up';

        return $base . '?next=' . rawurlencode($target);
    }

    /** cl…@accofinder.test — enough to name a mailbox, not enough to harvest one. */
    private function maskAddress(string $address): string
    {
        $at = strpos($address, '@');
        if ($at === false) {
            return $address === '' ? 'your mailbox' : substr($address, 0, 2) . '…';
        }
        $local = substr($address, 0, $at);
        $domain = substr($address, $at + 1);

        return (strlen($local) <= 2 ? substr($local, 0, 1) : substr($local, 0, 2)) . '…@' . $domain;
    }

    /**
     * A target host that cannot receive the session cookie travels with a one-time handoff.
     *
     * The cookie the browser was just given is visible to `$target` only when it is this host, or
     * when the cookie carries a shared Domain= that `$target` sits inside of. Two apps on separate
     * public suffixes (acco-account and acco-web on .azurewebsites.net) fail both tests, and every
     * redirect between them would land as a signed-out visitor — the dead end this route used to
     * report. So instead of reporting it, the redirect carries a ticket the target redeems for a
     * session of its own, and the member arrives signed in.
     */
    private function withHandoff(string $target, Request $request): string
    {
        $targetHost = strtolower((string) (parse_url($target, PHP_URL_HOST) ?: ''));
        if ($targetHost === '') {
            return $target;
        }

        $domain = $this->auth->cookieDomainFor($request->host());
        $visible = $targetHost === $request->host()
            || ($domain !== '' && $this->auth->cookieDomainFor($targetHost) === $domain);
        if ($visible) {
            return $target;
        }

        $ticket = $this->auth->issueHandoffTicket(
            $request->cookie($this->config->sessionCookieName()),
            $targetHost,
        );
        if ($ticket === null) {
            return $target;
        }

        return $target . (str_contains($target, '?') ? '&' : '?') . 'signin=' . rawurlencode($ticket);
    }

    /** GET / — who am I (or a login prompt when there is no session). */
    public function home(Request $request): Response
    {
        $vars = $this->baseVars($request);
        $vars['title'] = $vars['user'] !== null ? 'Your AccoFinder account' : 'AccoFinder account';

        return Response::html($this->view->render('home', $vars));
    }

    /**
     * POST|GET /logout — the sign-out for browsers without script, and for any control that posts a
     * form instead of calling /api/logout.
     *
     * It answers with a redirect to the sign-in page rather than a body. Before this route existed a
     * "Log out" link aimed at the account host landed on the 404 error screen, and a sign-out that ends
     * on an error page leaves the member staring at a dead end with the login form — which is the page
     * they asked for — still one click away.
     *
     * GET is accepted because this only ever revokes the caller's own session: there is no state a
     * cross-site request could change on somebody else's behalf here, and a link-shaped sign-out must not
     * be a 404.
     */
    public function logout(Request $request): Response
    {
        $result = $this->auth->logout(
            $request->cookie($this->config->sessionCookieName()),
            $request->host(),
        );

        return Response::redirect('/login')->withCookie($result['cookie']);
    }

    /** HTML error page (used by App for 404/405/500 on browser routes). */
    public function errorPage(int $status, string $title, string $message): Response
    {
        $platform = $this->config->string('CF_PLATFORM_URL', 'http://accofinder.test');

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
            'landing' => $platform,
            'desks' => [],
        ]), $status);
    }

    /**
     * Sibling services, derived from the platform URL so the dev box and a real domain both work.
     *
     * The derivation moved to Core\ServiceUrls, because a sign-in has to answer with a landing desk through
     * the JSON API as well as through these pages, and two copies of "where the portal lives" is how one of
     * them ends up wrong.
     *
     * @return array<string, string>
     */
    private function serviceUrls(): array
    {
        return $this->urls->all();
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
        $fallback = $this->config->string('CF_PLATFORM_URL', 'http://accofinder.test');
        $nextRaw = $request->queryParam('next');
        $next = $this->nextUrl->sanitize($nextRaw, $fallback);
        $user = $this->pageUser($request);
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
            // Where a sign-in ends when nothing asked for a destination. It used to be a table keyed on
            // `role`, which quietly assumed one account is one thing; the answer is now derived from the
            // grants the account holds, so a member who hosts a flat and fixes boilers lands where they were
            // last working (brief §4). The browser no longer decides it, and cannot widen it.
            'landing' => $user !== null ? $this->desks->urlFor($user) : $urls['web'],
            'desks' => $user !== null ? $this->desks->desksFor($user) : [],
            'selfPath' => $request->path,
            'cookieName' => $this->config->sessionCookieName(),
            'isDev' => $this->config->string('CF_APP_ENV', 'production') !== 'production',
            // Drawn from the settings the server actually enforces: a screen that promised
            // "an hour" while CF_RESET_TTL_MINUTES said 20 would be a lie its own author
            // changed the number to tell.
            'codeTtlMinutes' => max(1, $this->config->int('CF_OTP_TTL_MINUTES', 10)),
            'resendSeconds' => max(1, $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60)),
            'resetTtlMinutes' => max(1, $this->config->int('CF_RESET_TTL_MINUTES', 20)),
        ];
    }
}
