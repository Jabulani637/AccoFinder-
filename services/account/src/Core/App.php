<?php

declare(strict_types=1);

namespace AccoFinder\Core;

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
use AccoFinder\Repositories\SessionRepository;
use AccoFinder\Repositories\SigninTicketRepository;
use AccoFinder\Repositories\TenantProfileRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;
use AccoFinder\Services\AuthService;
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
        $db = Database::connect($config);
        $view = new View(Config::serviceRoot() . '/templates');

        $transports = TransportFactory::create($config, $logger);

        $profiles = new ProfileRepository($db);

        $auth = new AuthService(
            $config,
            $db,
            new UserRepository($db),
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
        );

        $tenantProfiles = new TenantProfileService(
            new TenantProfileRepository($db),
            new UserRepository($db),
            $profiles,
            Crypto::fromConfig($config),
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
            )),
            $auth,
        );
        $app->registerRoutes($auth, $config, $tenantProfiles);
        $logger->info('account service ready (' . $config->string('CF_APP_ENV', 'dev') . ')'
            . ' db=' . $config->string('CF_DB_HOST') . ':' . $config->int('CF_DB_PORT') . '/' . $config->string('CF_DB_NAME')
            . ' as ' . $config->string('CF_DB_USER'));

        return $app;
    }

    private function registerRoutes(AuthService $auth, Config $config, TenantProfileService $tenantProfiles): void
    {
        $api = new AuthController($auth, $config);
        $users = new UserController($auth);
        $profile = new ProfileController($auth, $config);
        $tenantProfile = new TenantProfileController($auth, $tenantProfiles, $config);
        $internal = new InternalController($auth, $config);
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

        // service-to-service API (§1 + §4), authenticated by X-Internal-Token
        $this->router->get('/api/session/validate', [$internal, 'validateSession']);
        $this->router->post('/api/internal/session/exchange', [$internal, 'exchangeSession']);
        $this->router->get('/api/internal/users', [$internal, 'users']);
        $this->router->get('/api/internal/users/:user_id', [$internal, 'user']);
        $this->router->post('/api/internal/admin/:user_id', [$internal, 'admin']);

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
