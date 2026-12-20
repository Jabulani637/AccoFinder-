<?php

declare(strict_types=1);

namespace AccoFinder\Core;

use AccoFinder\Controllers\ApplicationController;
use AccoFinder\Controllers\AuthController;
use AccoFinder\Controllers\HealthController;
use AccoFinder\Controllers\InternalController;
use AccoFinder\Controllers\PageController;
use AccoFinder\Controllers\ProfileController;
use AccoFinder\Controllers\TenantProfileController;
use AccoFinder\Controllers\UserController;
use AccoFinder\Repositories\AuthProviderRepository;
use AccoFinder\Repositories\AuthThrottleRepository;
use AccoFinder\Repositories\OtpRepository;
use AccoFinder\Repositories\PasskeyRepository;
use AccoFinder\Repositories\PasswordResetRepository;
use AccoFinder\Repositories\ProfileRepository;
use AccoFinder\Repositories\RecoveryCodeRepository;
use AccoFinder\Repositories\RoleApplicationRepository;
use AccoFinder\Repositories\SessionRepository;
use AccoFinder\Repositories\SigninTicketRepository;
use AccoFinder\Repositories\TenantProfileRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;
use AccoFinder\Services\AuthService;
use AccoFinder\Services\DeskLanding;
use AccoFinder\Services\RoleApplicationService;
use AccoFinder\Services\TenantProfileService;
use AccoFinder\Services\TransportFactory;
use Throwable;

/**
 * Composition root + HTTP kernel of the account service.
 *
 * Wiring happens once (bootstrap); handle() applies the cross-cutting rules
 * (the X-Requested-With state-change guard and error rendering) and dispatches
 * through Router to a controller.
 */
final class App
{
    private function __construct(
        public readonly Config $config,
        public readonly Logger $logger,
        public readonly Database $db,
        public readonly Router $router,
        public readonly PageController $pages,
        public readonly AuthService $auth,
    ) {
    }

    public static function bootstrap(?Config $config = null): self
    {
        $config ??= Config::load();
        $logger = Logger::bootstrap($config);
        // Which hop counts as the caller has to be settled before any request is read, because the
        // throttle buckets depend on it. The default is the trusted-proxy walk believing only
        // loopback/private ranges; CF_TRUSTED_PROXIES adds the platform front-end ranges it must
        // believe, and CF_IP_STRATEGY exists so the production shape can be measured rather than
        // assumed (release report 2026-12-19, F11). CF_IP_HEADERS is the third lever and the one F11
        // actually needed: measured on production on 2026-12-20, this platform writes the caller into
        // X-Client-IP and writes only a rotating `address:port` into X-Forwarded-For, so no reading of
        // the second header — at any strategy — could have counted a caller.
        ClientAddress::configure(
            $config->string('CF_IP_STRATEGY', ClientAddress::STRATEGY_WALK),
            ClientAddress::parseTrustList($config->string('CF_TRUSTED_PROXIES', '')),
            ClientAddress::parseHeaderList($config->string('CF_IP_HEADERS', ClientAddress::DEFAULT_HEADERS)),
        );
        $db = Database::connect($config);
        $view = new View(Config::serviceRoot() . '/templates');

        $transports = TransportFactory::create($config, $logger);

        $profiles = new ProfileRepository($db);
        $users = new UserRepository($db);
        $urls = new ServiceUrls($config);

        $auth = new AuthService(
            $config,
            $db,
            $users,
            new SessionRepository($db),
            new SigninTicketRepository($db),
            new OtpRepository($db),
            CodeHash::fromConfig($config),
            new AuthThrottleRepository($db),
            new PasswordResetRepository($db),
            $profiles,
            new AuthProviderRepository($db),
            new UserMfaRepository($db),
            new PasskeyRepository($db),
            $transports->mailer,
            $transports->sms,
            $logger,
            new RecoveryCodeRepository($db),
        );

        // Which desk a member lands on is a decision, and it is made here rather than in a template so that
        // the same answer comes out of /session-check, /api/me and the application queue (brief §4).
        $desks = new DeskLanding($urls, $users);
        $crypto = Crypto::fromConfig($config);
        $roleApplications = new RoleApplicationService(
            $config,
            $db,
            new RoleApplicationRepository($db),
            $users,
            $crypto,
            new ApplicationStorage($config, $logger),
            $transports->mailer,
            $urls,
            $logger,
        );

        $tenantProfiles = new TenantProfileService(
            new TenantProfileRepository($db),
            new UserRepository($db),
            $profiles,
            $crypto,
            $logger,
        );

        $app = new self(
            $config,
            $logger,
            $db,
            new Router(),
            new PageController($view, $auth, $config, new NextUrl(
                $config->allowedHostSuffix(),
                self::allowedNextPorts($config),
            ), $urls, $desks),
            $auth,
        );
        $app->registerRoutes($auth, $config, $tenantProfiles, $roleApplications);
        $logger->info('account service ready (' . $config->string('CF_APP_ENV', 'dev') . ')'
            . ' db=' . $config->string('CF_DB_HOST') . ':' . $config->int('CF_DB_PORT') . '/' . $config->string('CF_DB_NAME')
            . ' as ' . $config->string('CF_DB_USER'));

        return $app;
    }

    private function registerRoutes(
        AuthService $auth,
        Config $config,
        TenantProfileService $tenantProfiles,
        RoleApplicationService $roleApplications,
    ): void {
        $api = new AuthController($auth, $config);
        $users = new UserController($auth);
        $profile = new ProfileController($auth, $config);
        $tenantProfile = new TenantProfileController($auth, $tenantProfiles, $config);
        $applications = new ApplicationController($auth, $roleApplications, $config);
        $internal = new InternalController($auth, $config, $roleApplications);
        $health = new HealthController($config, $this->db, $this->logger);

        // JSON API (CONTRACTS.md §4)
        $this->router->post('/api/register', [$api, 'register']);
        $this->router->post('/api/login', [$api, 'login']);
        $this->router->post('/api/logout', [$api, 'logout']);
        $this->router->get('/api/me', [$api, 'me']);
        $this->router->post('/api/auth/provider/login', [$api, 'providerLogin']);
        $this->router->post('/api/auth/provider/link', [$api, 'linkProvider']);
        $this->router->get('/api/auth/providers', [$api, 'providers']);
        $this->router->post('/api/mfa/request', [$api, 'mfaRequest']);
        $this->router->post('/api/mfa/verify', [$api, 'mfaVerify']);
        // Brief §4: the second factor that opens the Host Portal's protected pages, asked of a session that is
        // already signed in. The matching read for another desk is GET /api/internal/session/step-up below.
        $this->router->post('/api/mfa/step-up/request', [$api, 'stepUpRequest']);
        $this->router->post('/api/mfa/step-up', [$api, 'stepUpConfirm']);
        $this->router->post('/api/passkeys/register', [$api, 'passkeyRegister']);
        $this->router->post('/api/passkeys/verify', [$api, 'passkeyVerify']);
        $this->router->get('/api/passkeys', [$api, 'passkeys']);
        // a member's own record, cookie-authenticated like /api/me
        $this->router->get('/api/profile', [$profile, 'show']);
        $this->router->post('/api/profile', [$profile, 'update']);
        // the rental application details a tenant fills in, and the one-landlord grant
        // the tenant creates by applying (CONTRACTS §4)
        $this->router->get('/api/tenant-profile', [$tenantProfile, 'show']);
        $this->router->post('/api/tenant-profile', [$tenantProfile, 'update']);
        $this->router->post('/api/tenant-profile/share', [$tenantProfile, 'share']);
        $this->router->get('/api/tenant-profile/shared/:token', [$tenantProfile, 'consumed']);
        $this->router->post('/api/phone/otp-request', [$api, 'otpRequest']);
        $this->router->post('/api/phone/otp-verify', [$api, 'otpVerify']);
        // §2 registration verification: a code is entered before any session exists
        $this->router->post('/api/verify', [$api, 'verifyConfirm']);
        $this->router->post('/api/verify/resend', [$api, 'verifyRequest']);
        // §2 §5 password reset: neutral answer, single-use hashed link, all sessions killed
        $this->router->post('/api/password/forgot', [$api, 'passwordForgot']);
        $this->router->post('/api/password/reset', [$api, 'passwordReset']);
        $this->router->get('/api/users/:id', [$users, 'show']);

        // Brief §5/§6: a member applies for the host and provider capacities from their own account.
        // There is no user_id in any of these paths — an application is filed about the caller.
        $this->router->get('/api/applications', [$applications, 'mine']);
        $this->router->get('/api/applications/:kind', [$applications, 'show']);
        $this->router->post('/api/applications/:kind', [$applications, 'submit']);
        $this->router->post('/api/applications/:kind/withdraw', [$applications, 'withdraw']);
        $this->router->get('/api/applications/:kind/document', [$applications, 'document']);

        // service-to-service API (§1 + §4), authenticated by X-Internal-Token
        $this->router->get('/api/session/validate', [$internal, 'validateSession']);
        $this->router->get('/api/internal/session/step-up', [$internal, 'stepUpState']);
        $this->router->post('/api/internal/session/exchange', [$internal, 'exchangeSession']);
        $this->router->get('/api/internal/users', [$internal, 'users']);
        $this->router->post('/api/internal/users', [$internal, 'createUser']);
        $this->router->get('/api/internal/users/:user_id', [$internal, 'user']);
        $this->router->post('/api/internal/admin/:user_id', [$internal, 'admin']);
        // Stage 1 of the ops console (docs/ops-stage-1-base-account.md): the platform account — the one row the
        // database refuses to delete, suspend, demote or un-flag. Minting it and re-printing its kit need a
        // second secret on top of X-Internal-Token (AuthService::guardBootstrapToken); the read below does not,
        // so the console can still report "no platform account yet" after the setup key has left the host.
        $this->router->post('/api/internal/system-account', [$internal, 'bootstrapSystemAccount']);
        $this->router->get('/api/internal/system-account', [$internal, 'systemAccountState']);
        $this->router->post('/api/internal/system-account/recovery-kit', [$internal, 'rotateRecoveryKit']);
        // which hop the address reader believed, for the F11 re-test; classes and fingerprints only
        $this->router->get('/api/internal/ip-shape', [$internal, 'ipShape']);
        // the reviewers' side of brief §5/§6: ops reads the queue and decides it, and the applicant is named
        // by the application id rather than by whoever is asking.
        $this->router->get('/api/internal/applications', [$internal, 'applications']);
        $this->router->get('/api/internal/applications/:id', [$internal, 'application']);
        $this->router->get('/api/internal/applications/:id/document', [$internal, 'applicationDocument']);
        $this->router->post('/api/internal/applications/:id/decide', [$internal, 'decideApplication']);
        $this->router->get('/api/internal/users/:user_id/applications', [$internal, 'userApplications']);

        // probes (§9 resilience) — never behind a token, never carrying secrets
        $this->router->get('/healthz', [$health, 'health']);
        $this->router->get('/api/health', [$health, 'health']);
        $this->router->get('/api/ready', [$health, 'ready']);

        // HTML pages
        $this->router->get('/', [$this->pages, 'home']);
        $this->router->get('/login', [$this->pages, 'loginForm']);
        $this->router->get('/register', [$this->pages, 'registerForm']);
        $this->router->get('/verify', [$this->pages, 'verifyForm']);
        $this->router->get('/forgot-password', [$this->pages, 'forgotPasswordForm']);
        $this->router->get('/reset', [$this->pages, 'resetForm']);
        // the post-sign-in door: off this host only once the cookie is proven to be there
        $this->router->get('/session-check', [$this->pages, 'sessionCheck']);
        // the second factor that opens the Host Portal's protected pages. A desk cannot run this form itself:
        // the channels, the attempt limits and the session row the answer is written to all live here
        // (docs/roles-applications-contracts-brief.md §4).
        $this->router->get('/mfa/step-up', [$this->pages, 'stepUpForm']);
        // the no-JS sign-out, and the answer for a "Log out" link aimed at this host: a redirect to the
        // sign-in page, never a 404 error screen. The guard above only covers /api/*, which is why a
        // form post with no X-Requested-With header reaches it.
        $this->router->post('/logout', [$this->pages, 'logout']);
        $this->router->get('/logout', [$this->pages, 'logout']);
    }

    /**
     * Ports a ?next= may carry: the standard ones plus whatever this deployment
     * actually listens on (the gateway port inside CF_PLATFORM_URL, and our own
     * php -S port, so hitting the service directly still round-trips correctly).
     *
     * @return list<int>
     */
    private static function allowedNextPorts(Config $config): array
    {
        $ports = [80, 443, $config->int('CF_PORT', 8000)];
        $platformPort = parse_url($config->string('CF_PLATFORM_URL', ''), PHP_URL_PORT);
        if (is_numeric($platformPort)) {
            $ports[] = (int) $platformPort;
        }

        return array_values(array_unique(array_filter($ports)));
    }

    public function handle(Request $request): Response
    {
        $started = microtime(true);

        try {
            $this->stateChangeGuard($request);

            $match = $this->router->match($request->method, $request->path);
            if ($match === null) {
                throw $this->router->pathExists($request->path)
                    ? HttpException::methodNotAllowed($request->method . ' is not allowed on ' . $request->path)
                    : HttpException::notFound('Nothing lives at ' . $request->path);
            }

            $handler = $match['handler'];
            /** @var Response $response */
            $response = $handler($request->withParams($match['params']));

            $this->logger->info(
                $request->method . ' ' . $request->path . ' -> ' . $response->status()
                . ' (' . number_format((microtime(true) - $started) * 1000, 1) . ' ms)'
            );

            return $response;
        } catch (Throwable $error) {
            return $this->renderThrowable($error, $request);
        }
    }

    /** Runs the pipeline and writes the response out (called by public/index.php). */
    public function run(Request $request): void
    {
        $this->handle($request)->send();
    }

    /**
     * CONVENTIONS.md: "CSRF: SameSite=Lax cookie + X-Requested-With: fetch
     * required on all state-changing JSON APIs".
     */
    private function stateChangeGuard(Request $request): void
    {
        if ($request->method !== 'POST' || !str_starts_with($request->path, '/api/')) {
            return;
        }
        // machine-to-machine routes carry X-Internal-Token instead (InternalController)
        if (str_starts_with($request->path, '/api/internal/')) {
            return;
        }
        if (!$request->isXmlHttpRequest()) {
            throw new HttpException(
                403,
                'csrf_check_failed',
                'State-changing API calls must send the header "X-Requested-With: fetch".',
            );
        }
    }

    private function renderThrowable(Throwable $error, Request $request): Response
    {
        if ($error instanceof HttpException) {
            $details = $error->details();
            if ($request->wantsJson()) {
                $response = Response::error($error->errorCode(), $error->getMessage(), $error->status(), $details);
                // A throttle answer carries its own clock: a client or proxy should read
                // Retry-After rather than parse the body to learn how long to wait.
                if (isset($details['retry_after'])) {
                    return $response->withHeader('Retry-After', (string) max(1, (int) $details['retry_after']));
                }

                return $response;
            }

            return $this->pages->errorPage($error->status(), $error->errorCode(), $error->getMessage());
        }

        $this->logger->error('unhandled ' . $error::class . ': ' . $error->getMessage(), [
            'path' => $request->path,
            'file' => $error->getFile() . ':' . $error->getLine(),
        ]);

        if ($request->wantsJson()) {
            $body = ['code' => 'internal_error', 'message' => 'The account service hit an unexpected error.'];
            if ($this->config->bool('CF_DEBUG', false)) {
                $body['debug'] = $error->getMessage() . ' @ ' . $error->getFile() . ':' . $error->getLine();
            }

            return Response::json(['error' => $body], 500);
        }

        return $this->pages->errorPage(500, 'server_error', 'The account service hit an unexpected error.');
    }
}
