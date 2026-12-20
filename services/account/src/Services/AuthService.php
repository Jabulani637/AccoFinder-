<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\CodeHash;
use AccoFinder\Core\ClientAddress;
use AccoFinder\Core\Config;
use AccoFinder\Core\Database;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Logger;
use AccoFinder\Core\Response;
use AccoFinder\Core\SessionToken;
use AccoFinder\Core\Text;
use AccoFinder\Core\ValidationException;
use AccoFinder\Models\User;
use AccoFinder\Repositories\AuthProviderRepository;
use AccoFinder\Repositories\AuthThrottleRepository;
use AccoFinder\Repositories\DuplicateUserException;
use AccoFinder\Repositories\OtpRepository;
use AccoFinder\Repositories\PasskeyRepository;
use AccoFinder\Repositories\PasswordResetRepository;
use AccoFinder\Repositories\PlatformAccountExistsException;
use AccoFinder\Repositories\ProfileRepository;
use AccoFinder\Repositories\RecoveryCodeRepository;
use AccoFinder\Repositories\SessionRepository;
use AccoFinder\Repositories\SigninTicketRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;
use Throwable;

/**
 * Business rules of the identity layer: registration, login, logout, session
 * validation and the (stubbed) verification flows. Controllers talk to this
 * class only; it talks to repositories only.
 */
final class AuthService
{
    /**
     * Real cost-10 bcrypt digest of a throwaway string, used to burn the same
     * CPU time when the submitted email does not exist (no user enumeration by
     * response timing). It is not a credential of any kind.
     */
    private const TIMING_SAFE_DUMMY_HASH = '$2y$10$KNL.F8wihrgLCYpLsDP16uOpVWQF3jg9fpthID4cu.HNhB/ptOMhe';

    /**
     * The same padding for an Argon2id deployment, measured on this codebase's PHP 8.4 at
     * m=19456,t=2,p=1: 50 ms to verify, against 67 ms for the bcrypt digest above. Kept as a
     * pair because verifying a missing account with the cheaper of the two would be a timing
     * tell for "this email is not registered", which is the thing the dummy exists to hide.
     */
    private const TIMING_SAFE_DUMMY_HASH_ARGON2ID = '$argon2id$v=19$m=19456,t=2,p=1$ZWcvSGN0VWhWQ1AyRHVvYQ$2tkpxgmyEifR3tmdG1MMp/WhXfl5BvKnPKPelfe7aLY';

    /** One wording for a wrong code and for no code at all: the answers stay indistinguishable. */
    private const CODE_WRONG_MESSAGE = 'That code is wrong or has expired.';
    private const CODE_LOCKED_MESSAGE = 'Too many wrong tries with that code. Request a new one and try again.';

    /**
     * Whether this worker process has already complained about the address it charges counters
     * to. The answer is a property of the deployment, not of the request, so saying it once per
     * process is enough — and saying it per request would bury the real warnings beside it.
     * A restart clears it, which is the point: changing CF_TRUSTED_PROXIES needs a restart anyway.
     */
    private static bool $addressShapeWarned = false;

    /**
     * `$db` is here for one reason: a transition that writes through two repositories at
     * once needs a frame around it, and the frame belongs to whoever coordinates the
     * repositories. Today that is a completed password reset (see resetPassword); the
     * one-row spends elsewhere already carry their eligibility in their WHERE clause.
     */
    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly UserRepository $users,
        private readonly SessionRepository $sessions,
        private readonly SigninTicketRepository $tickets,
        private readonly OtpRepository $otps,
        private readonly CodeHash $codes,
        private readonly AuthThrottleRepository $throttle,
        private readonly PasswordResetRepository $resets,
        private readonly ProfileRepository $profiles,
        private readonly AuthProviderRepository $providers,
        private readonly UserMfaRepository $mfa,
        private readonly PasskeyRepository $passkeys,
        private readonly MailerInterface $mailer,
        private readonly SmsInterface $sms,
        private readonly Logger $logger,
        /**
         * The printed kit for the platform account. Appended after $logger because every construction site passes
         * the list positionally (src/Core/App.php, tests/harness.php) and a required parameter inserted in the
         * middle is a fatal error at boot rather than a compile-time one in a codebase with no build step.
         */
        private readonly RecoveryCodeRepository $recovery,
    ) {
    }

    // ---------------------------------------------------------------- register

    /**
     * POST /api/register. Creates the account, then hands a code to every channel
     * the user gave us. A new row is born unverified — CF_AUTO_VERIFY_ON_REGISTER=true is
     * the way round, an escape hatch for a development database that has nobody's inbox
     * attached, and unset the code does not take it. Until POST /api/verify succeeds the
     * account cannot sign in and the response says so (verification.required).
     *
     * @param array<string, mixed> $input
     * @param string $clientIp the address the sign-up arrived from, for the anonymous-abuse bucket
     * @return array<string, mixed> user_id, user, and when unverified: verification{required, channels, sent_to, dev_codes}
     */
    public function register(array $input, string $clientIp = ''): array
    {
        $this->guardSignupThrottle($clientIp);

        $errors = User::validateRegistration($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $email = strtolower(User::inputString($input, 'email'));
        $phone = User::normalizePhone(User::inputString($input, 'phone'));
        $phone = $phone === '' ? null : $phone;

        if ($this->users->findByEmail($email) !== null) {
            throw new DuplicateUserException('email');
        }
        if ($phone !== null && $this->users->findByPhone($phone) !== null) {
            throw new DuplicateUserException('phone');
        }

        $autoVerified = $this->config->bool('CF_AUTO_VERIFY_ON_REGISTER', false);
        $user = $this->users->create([
            'email' => $email,
            'phone' => $phone,
            'password_hash' => $this->hashPassword((string) $input['password']),
            'full_name' => User::inputString($input, 'full_name'),
            // Whatever the form used to send for `role`: a sign-up is one kind of thing, and the host and
            // provider desks are granted later by /api/applications. The field is ignored rather than
            // trusted, so an old bundle that still posts role=landlord cannot hand itself a portal.
            'role' => User::DEFAULT_ROLE,
            'is_verified' => $autoVerified,
        ]);

        $this->profiles->ensure($user->id);
        // Charged once the row exists, so a mistyped form costs the visitor nothing, and before the
        // two codes are queued, so the number that is counted is the number that was spent.
        $this->noteSignup($clientIp);
        $channels = ['email' => $this->queueEmailVerification($user)];
        if ($phone !== null) {
            $channels['sms'] = $this->queuePhoneVerification($user);
        }

        $payload = ['user_id' => $user->id, 'user' => $user->toSessionArray()];
        if (!$autoVerified) {
            $verification = [
                'required' => true,
                'channels' => array_keys($channels),
                'sent_to' => array_values(array_filter([$email, $phone])),
                // how long the screen should sit on "Send a new code" before it is worth asking again
                'cooldown_seconds' => $this->resendWindow(),
            ];
            if ($this->revealsDevCodes()) {
                // dev only: the console transports print it anyway, this just saves a log dive
                $verification['dev_codes'] = array_filter($channels);
            }
            $payload['verification'] = $verification;
        }

        $this->logger->info('registered user id=' . $user->id . ' role=' . $user->role . ' email=' . $user->email
            . ' verified=' . ($autoVerified ? 'yes' : 'no (otp pending)'));

        return $payload;
    }

    /**
     * POST /api/internal/users — the ops portal's invite acceptance.
     *
     * A property owner invites a manager or housekeeper by email; the invitee follows the
     * link, chooses a password, and services/ops calls this endpoint with the shared token.
     * The account is born verified because the invite link already proved the mailbox — the
     * ordinary OTP round-trip would only ask the same person to prove the same inbox twice.
     *
     * The role is restricted to User::INVITED_ROLES here: this is the one path that skips
     * the public sign-up form, so it must not become a way to mint a landlord or an admin.
     *
     * @param array<string, mixed> $input email, full_name, password, role
     * @return array<string, mixed> {user}
     */
    public function createInvitedUser(array $input): array
    {
        $email = strtolower(trim((string) ($input['email'] ?? '')));
        $fullName = trim((string) ($input['full_name'] ?? ''));
        $password = (string) ($input['password'] ?? '');
        $role = strtolower(trim((string) ($input['role'] ?? '')));

        $errors = [];
        if (filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            $errors['email'] = 'A valid email address is required.';
        }
        if (Text::characters($fullName) < 2 || Text::characters($fullName) > 120) {
            $errors['full_name'] = 'Tell us a name between 2 and 120 characters.';
        }
        if (strlen($password) < 8 || strlen($password) > 200) {
            $errors['password'] = 'Choose a password of at least 8 characters.';
        }
        if (!in_array($role, User::INVITED_ROLES, true)) {
            $errors['role'] = 'Invites are for manager or housekeeper accounts.';
        }
        if ($errors !== []) {
            throw new ValidationException($errors);
        }
        if ($this->users->findByEmail($email) !== null) {
            throw new DuplicateUserException('email');
        }

        $user = $this->users->create([
            'email' => $email,
            'phone' => null,
            'password_hash' => $this->hashPassword($password),
            'full_name' => $fullName,
            'role' => $role,
            'is_verified' => true,
        ]);
        $this->profiles->ensure($user->id);
        $this->logger->info('invited user created id=' . $user->id . ' role=' . $role . ' email=' . $email);

        return ['user' => $user->toSessionArray()];
    }

    /**
     * The one place a password turns into a digest, and the one place that decides the
     * scheme: Argon2id when this PHP can do it, bcrypt when it cannot.
     *
     * The fallback is a decision rather than a shrug. PASSWORD_ARGON2ID is missing from some
     * builds, and a service that cannot hash a password cannot let anybody in — so it uses
     * the algorithm it does have and says so through passwordScheme() instead of throwing at
     * the member. Existing bcrypt digests keep verifying either way; the ones still sitting
     * in the table are moved up by rehashOnLogin() as their owners sign in.
     */
    private function hashPassword(string $plain): string
    {
        [$algorithm, $options] = $this->passwordScheme();

        return password_hash($plain, $algorithm, $options);
    }

    /**
     * The scheme new digests are written under, in the shape both password_hash() and
     * password_needs_rehash() accept. One method for both, so a rehash that is decided
     * against different options than the hash was written with — the usual way an upgrade
     * silently does nothing — cannot happen here.
     *
     * Defaults are OWASP's floor for an interactive login: 19 MiB, 2 passes, 1 thread,
     * measured on this build at ~50 ms per hash. CF_ARGON2_* moves them up as hardware allows.
     *
     * @return array{0: int, 1: array<string, int>}
     */
    private function passwordScheme(): array
    {
        $want = strtolower(trim($this->config->string('CF_PASSWORD_ALGORITHM', 'argon2id')));
        if ($want !== 'bcrypt' && defined('PASSWORD_ARGON2ID')) {
            return [PASSWORD_ARGON2ID, [
                'memory_cost' => max(1024, $this->config->int('CF_ARGON2_MEMORY_KIB', 19456)),
                'time_cost' => max(1, $this->config->int('CF_ARGON2_TIME_COST', 2)),
                'threads' => max(1, $this->config->int('CF_ARGON2_THREADS', 1)),
            ]];
        }

        // bcrypt cost is 04..31 in the digest and unusable past ~15 on request CPU limits.
        return [PASSWORD_BCRYPT, ['cost' => max(4, min(15, $this->config->int('CF_PASSWORD_COST', 10)))]];
    }

    /**
     * Rewrites a digest that is weaker than the current scheme, silently, the moment the
     * member has proved the password — because that instant is the only one in this
     * service's life where the plaintext exists to re-hash it with.
     *
     * It deliberately does not touch password_changed_at (see UserRepository::rehashPassword):
     * the member changed nothing, and an audit column that moves on its own teaches whoever
     * reads it that someone's password was reset.
     */
    private function rehashOnLogin(User $user, string $plain): void
    {
        [$algorithm, $options] = $this->passwordScheme();
        if (!password_needs_rehash($user->passwordHash, $algorithm, $options)) {
            return;
        }
        // The one case where "needs rehash" must be refused: this build has fallen back to bcrypt
        // while the row already holds an Argon2id digest (the key was set, then unset, or the image
        // changed). password_needs_rehash() calls that an upgrade because bcrypt is the weaker of
        // the two, so honouring it would replace a strong digest with a weaker one at the exact
        // moment the member proved they own the account. Leaving it alone costs nothing: when the
        // deployment gains Argon2id back, the next sign-in upgrades it.
        if ($algorithm === PASSWORD_BCRYPT && str_starts_with($user->passwordHash, '$argon2')) {
            return;
        }

        try {
            $this->users->rehashPassword($user->id, password_hash($plain, $algorithm, $options));
            $this->logger->info('password digest upgraded to the current scheme for user id=' . $user->id);
        } catch (Throwable $error) {
            // The login is already earned. Failing to improve the stored digest is a reason
            // to try again next time, not a reason to refuse someone their own password.
            $this->logger->warn('password rehash failed for user id=' . $user->id . ': ' . $error->getMessage());
        }
    }

    /**
     * CF_DEV_REVEAL_OTP puts a live code, or a working reset link, into an HTTP response. That is
     * both its whole use and its whole danger: it answers "does this address exist" and hands
     * whoever reads it a credential. So it takes two settings to open, not one — the flag and
     * CF_APP_ENV=dev, read exactly, because the deployed value is `production` and Config::isDev()
     * calls anything that is not the literal string `prod` a development box.
     */
    private function revealsDevCodes(): bool
    {
        return $this->config->bool('CF_DEV_REVEAL_OTP', false)
            && strtolower(trim($this->config->string('CF_APP_ENV', 'dev'))) === 'dev';
    }

    /** The digest verified when no account matches, at the cost the real path would pay. */
    private function timingSafeDummyHash(): string
    {
        // Compared against bcrypt rather than PASSWORD_ARGON2ID, because on a build that lacks
        // Argon2id the constant itself is undefined and naming it here would be a fatal error in
        // the one branch that exists to serve such a build.
        return $this->passwordScheme()[0] === PASSWORD_BCRYPT
            ? self::TIMING_SAFE_DUMMY_HASH
            : self::TIMING_SAFE_DUMMY_HASH_ARGON2ID;
    }

    /** Creates an 'verify_email' OTP row and hands it to the mailer. Returns the code in dev. */
    private function queueEmailVerification(User $user): string
    {
        return $this->issueCode($user, 'email', 'verify_email')['code'];
    }

    /** Creates a 'verify_phone' OTP row and hands it to the SMS transport. Returns the code. */
    private function queuePhoneVerification(User $user): string
    {
        return $this->issueCode($user, 'sms', 'verify_phone')['code'];
    }

    /**
     * The one door through which every code leaves this service. It retires the code
     * that is still open for the purpose, mints six CSPRNG digits, stores only their
     * keyed digest, and hands the digits to the transport. A caller gets the digits
     * back so the dev payloads can show them; nothing else may write otp_codes.
     *
     * @return array{code: string, expires_in: int}
     */
    private function issueCode(User $user, string $channel, string $purpose): array
    {
        $this->guardResendRate($user->id, $purpose);

        $ttl = max(60, $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60);
        $code = SessionToken::numericCode(CodeHash::DIGITS);
        $hash = $this->codes->hash($user->id, $purpose, $code);

        // Resend invalidates the previous code before the new one exists: two open
        // codes for one purpose would double the guessing budget and strand a stale
        // row that nobody can spend. And it happens after the digest, so an
        // environment with no CF_CODE_SECRET fails without retiring working codes.
        $this->otps->cancelAll($user->id, $purpose);
        $this->otps->create(
            $user->id,
            $channel,
            $purpose,
            $hash,
            $ttl,
            max(1, $this->config->int('CF_OTP_MAX_ATTEMPTS', OtpRepository::DEFAULT_MAX_ATTEMPTS)),
        );

        $this->deliverCode($user, $channel, $purpose, $code, $ttl);

        return ['code' => $code, 'expires_in' => $ttl];
    }

    /**
     * Worded per purpose, sent over the channel that purpose was issued on.
     *
     * A transport that answers "false" is a delivery failure, not a reason to unwind the
     * registration: the account row and its pending code are already written, and deleting
     * them would leave someone who typed their email twice with no account to resend to.
     * So the failure is said out loud (the code never is, not even in a log) and the caller
     * carries on, and the member's way back in is POST /api/verify/resend.
     *
     * @return bool whether the transport accepted the message
     */
    private function deliverCode(User $user, string $channel, string $purpose, string $code, int $ttl): bool
    {
        $minutes = intdiv($ttl, 60);

        if ($channel === 'sms') {
            $sent = $this->sms->send(
                (string) $user->phone,
                $purpose === 'verify_phone'
                    ? 'AccoFinder phone verification code: ' . $code . ' (valid ' . $minutes . ' minutes)'
                    : 'AccoFinder verification code: ' . $code . ' (valid ' . $minutes . ' minutes)',
                ['purpose' => $purpose, 'user_id' => $user->id],
            );
            if (!$sent) {
                $this->logger->error('code delivery failed channel=sms purpose=' . $purpose
                    . ' user_id=' . $user->id . ' — the account stays pending and can request another code');
            }

            return $sent;
        }

        [$subject, $body] = match ($purpose) {
            'login_2fa' => ['Your AccoFinder sign-in code',
                'Your sign-in code is ' . $code . '. It is valid for ' . $minutes . ' minutes.'],
            'verify_email' => ['Confirm your AccoFinder account',
                'Your AccoFinder confirmation code is ' . $code . ' (valid ' . $minutes . ' min).'
                . ' Open ' . $this->verifyPageUrl() . ' and enter it to finish signing up.'],
            default => ['Your AccoFinder code', 'Code ' . $code],
        };
        $sent = $this->mailer->send($user->email, $subject, $body, ['purpose' => $purpose, 'user_id' => $user->id]);
        if (!$sent) {
            $this->logger->error('code delivery failed channel=email purpose=' . $purpose
                . ' user_id=' . $user->id . ' — the account stays pending and can request another code');
        }

        return $sent;
    }

    /** The resend throttle, enforced wherever a code is minted rather than per caller. */
    private function guardResendRate(int $userId, string $purpose): void
    {
        $window = $this->resendWindow();
        $max = max(1, $this->config->int('CF_OTP_MAX_PER_WINDOW', 3));
        if ($this->otps->countRecent($userId, $purpose, $window) < $max) {
            return;
        }

        // Measured, not assumed: the wait is until this member's oldest counted code leaves
        // the window, so the countdown a screen draws matches the door it will really meet.
        $wait = $this->otps->waitUntilSlot($userId, $purpose, $window);
        $minutes = max(1, intdiv($wait + 59, 60));

        throw new HttpException(429, 'too_many_codes', 'Too many codes requested — try again in '
            . $minutes . ' minute' . ($minutes === 1 ? '' : 's') . '.', [
            'retry_after' => $wait,
            'next_step' => ['action' => 'wait', 'retry_after_seconds' => $wait],
        ]);
    }

    /** Length of a code-request window, in seconds. One place, so the guard and the payloads agree. */
    private function resendWindow(): int
    {
        return max(1, $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60));
    }

    /**
     * Checks a submitted code against the open codes of |$purposes| and spends the
     * one that matches. Nothing here can be raced: the spend is one UPDATE whose
     * WHERE clause carries "still open, not expired, attempts left", so a second
     * concurrent request on the same code gets false and signs nobody in.
     *
     * A wrong code is charged to the newest open row. On the configured cap the code
     * is retired, so the digits become unguessable rather than guessable forever.
     *
     * @param list<string> $purposes
     * @return array{id: int, purpose: string, channel: string}
     * @throws HttpException 400 wrong or expired, 429 too many wrong tries
     */
    private function redeemCode(int $userId, array $purposes, string $code, string $errorCode = 'invalid_code'): array
    {
        $open = [];
        foreach ($purposes as $purpose) {
            $row = $this->otps->findLatestActive($userId, $purpose);
            if ($row !== null) {
                $open[$purpose] = $row;
            }
        }

        if ($open === []) {
            throw new HttpException(400, $errorCode, self::CODE_WRONG_MESSAGE);
        }

        foreach ($open as $purpose => $row) {
            if (!$this->codes->matches((string) $row['code_hash'], $userId, (string) $purpose, $code)) {
                continue;
            }

            if ((int) $row['attempts'] >= (int) $row['max_attempts']) {
                throw new HttpException(429, 'too_many_attempts', self::CODE_LOCKED_MESSAGE);
            }

            if (!$this->otps->consume((int) $row['id'])) {
                throw new HttpException(400, $errorCode, self::CODE_WRONG_MESSAGE);
            }

            return ['id' => (int) $row['id'], 'purpose' => (string) $purpose, 'channel' => (string) $row['channel']];
        }

        $purpose = (string) array_key_first($open);
        $row = $open[$purpose];
        $cap = (int) $row['max_attempts'];
        $used = $this->otps->registerFailedAttempt((int) $row['id']);
        $this->logger->warn('code rejected user_id=' . $userId . ' purpose=' . $purpose . ' attempts=' . $used . '/' . $cap);

        if ($used >= $cap) {
            $this->otps->cancelAll($userId, $purpose);

            throw new HttpException(429, 'too_many_attempts', self::CODE_LOCKED_MESSAGE);
        }

        throw new HttpException(400, $errorCode, self::CODE_WRONG_MESSAGE . ' '
            . ($cap - $used) . ' attempt' . ($cap - $used === 1 ? '' : 's') . ' left before this code stops working.');
    }

    /** Where a code gets entered. Same origin as the login pages, never a browser-supplied URL. */
    private function verifyPageUrl(): string
    {
        return rtrim($this->config->string('CF_PUBLIC_URL', 'http://account.accofinder.test'), '/') . '/verify';
    }

    /**
     * Whether a member must prove an address before the platform hands out a session.
     * True unless an environment says otherwise: the safe answer to a missing setting
     * is "verify first", since the escape hatch (CF_AUTO_VERIFY_ON_REGISTER) is a
     * separate, deliberate switch.
     */
    private function requiresVerifiedLogin(): bool
    {
        return $this->config->bool('CF_REQUIRE_VERIFIED_LOGIN', true);
    }

    /**
     * An unverified member who just proved their password is told two things: that the
     * account is PENDING_VERIFICATION, and exactly which doors finish the job. This is
     * not a leak — the caller holds the password — and it is what turns a dead-end 403
     * into a recoverable step.
     *
     * @return array<string, mixed>
     */
    private function verificationNextStep(User $user): array
    {
        $channels = [];
        if ($user->email !== '') {
            $channels[] = 'email';
        }
        if ($user->phone !== null && $user->phone !== '') {
            $channels[] = 'sms';
        }

        return [
            'action' => 'verify',
            'status' => $user->status(),
            'channels' => $channels,
            'page' => $this->verifyPageUrl(),
            'routes' => ['resend' => '/api/verify/resend', 'confirm' => '/api/verify'],
        ];
    }

    /**
     * The verification gate, in one place. It runs before a login_2fa challenge is
     * emailed (a pending member must not be sent a sign-in code they cannot use) and
     * again in mintSession(), which the MFA door reaches without passing through here.
     */
    private function guardUnverifiedLogin(User $user, string $authMethod): void
    {
        if ($user->isVerified || !$this->requiresVerifiedLogin()) {
            return;
        }

        $this->logger->warn('login blocked, unverified user_id=' . $user->id . ' method=' . $authMethod);

        throw new HttpException(403, 'account_unverified', 'Confirm your email or phone first.',
            ['next_step' => $this->verificationNextStep($user)]);
    }

    /** @return list<string> */
    private function allowedSocialProviders(): array
    {
        // Empty by default: an environment that forgets the key must refuse social sign-in
        // rather than silently open google/microsoft/apple.
        $raw = $this->config->string('CF_SOCIAL_LOGIN_PROVIDERS', '');
        $values = array_map('trim', explode(',', $raw));

        return array_values(array_unique(array_filter($values, static fn (string $value): bool => $value !== '')));
    }

    /**
     * Must this account answer a second factor *at sign-in*?
     *
     * Yes when the member turned two-factor on for themselves (`is_enabled`), or when their own row carries a
     * per-account requirement (`required_for_roles`) that somebody set deliberately. What it no longer asks is the
     * legacy role word: the third arm used to be `in_array($user->role, CF_MFA_REQUIRED_ROLES)`, whose default is
     * `landlord`, so the factor guarded the sign-in of everyone the old column named — including a member approved
     * to host after sign-up, at their very first ordinary login, and a member whose host desk was withdrawn but
     * whose word still says landlord. Brief §4 asks for the opposite shape: sign in normally, and answer the
     * factor at the boundary of the Host Portal, once per session (stepUpState(), confirmStepUp(),
     * migrations/2026-12-16-host-step-up.sql).
     *
     * This is a move, not a removal. Both personal arms above are honoured exactly as before, and the desk is
     * guarded one request later by a gate that reads the grant rather than the word. CF_MFA_REQUIRED_ROLES is now
     * read by nothing in the service.
     */
    private function requiresMfa(User $user): bool
    {
        $row = $this->mfa->get($user->id);
        if ($row === null) {
            return false;
        }

        return (bool) ($row['is_enabled'] ?? false) || !empty($row['required_for_roles']);
    }

    // ----------------------------------------------------------------- step-up

    /**
     * How recently a second factor has to have been answered for a sensitive action.
     *
     * A verification remembered at 09:00 should not still be authorising a listing destruction at 17:59 in one
     * long session, which is what this window is for. It is a policy number rather than a credential, so it is
     * config; the 15-minute default matches the lifetime the sign-in handoff already gives its own one-time
     * ticket, so the platform has one idea of "recently proved".
     */
    public function stepUpFreshSeconds(): int
    {
        $minutes = (int) $this->config->string('CF_STEP_UP_FRESH_MINUTES', '15');

        return max(60, $minutes * 60);
    }

    /**
     * Where this session stands on the second factor — the question a desk has to ask before it opens a
     * protected host page (brief §4).
     *
     * `required` comes from the grant, read at this instant rather than from a desk's cached copy: a reviewer who
     * withdraws the host desk has closed these pages as surely as they closed the desk, and a marker left on the
     * session row is harmless because nothing asks the marker without asking the grant first. `verified_at` is the
     * session's own, so logout, a password reset and a suspension each take it away by deleting the row.
     *
     * @return array{required: bool, verified_at: string|null, fresh: bool}
     */
    public function stepUpState(?string $rawToken): array
    {
        $hit = $this->sessions->validate($rawToken, false);
        if ($hit === null) {
            return ['required' => false, 'verified_at' => null, 'fresh' => false];
        }

        return $this->stepUpStateFor($hit['user'], $hit['mfa_verified_at']);
    }

    /**
     * @param User      $user       the session's account, from the same read that carried the marker
     * @param string|null $verifiedAt the session row's mfa_verified_at, as Postgres printed it
     * @return array{required: bool, verified_at: string|null, fresh: bool}
     */
    private function stepUpStateFor(User $user, ?string $verifiedAt): array
    {
        if ($verifiedAt === null) {
            return ['required' => $user->hosts(), 'verified_at' => null, 'fresh' => false];
        }

        // Postgres prints a timestamptz as `2026-12-16 10:22:31.123456+00` (or with a T, depending on
        // DateStyle), and strtotime() reads both spellings and honours the offset it carries. The seconds do not
        // matter against a minute-scale window. A stamp this cannot read is treated as stale rather than fresh:
        // the failure mode of a step-up must be one more code, never one fewer.
        $stamp = strtotime(trim($verifiedAt));
        if ($stamp === false) {
            return ['required' => $user->hosts(), 'verified_at' => $verifiedAt, 'fresh' => false];
        }

        return [
            'required' => $user->hosts(),
            'verified_at' => $verifiedAt,
            'fresh' => (time() - $stamp) <= $this->stepUpFreshSeconds(),
        ];
    }

    /**
     * Sends the code that opens the protected host pages: the same factor, the same channel choice and the same
     * attempt limits as the sign-in challenge. A step-up is not a weaker thing, it is the same thing asked at a
     * moment when it protects something.
     *
     * @return array<string, mixed>
     */
    public function requestStepUp(User $user, ?string $channel = null): array
    {
        $payload = $this->requestMfaChallenge($user, $channel);
        $this->logger->info('host step-up sent user_id=' . $user->id . ' channel=' . $payload['channel']);

        return $payload;
    }

    /**
     * Answers the challenge for the session that asked, and marks that session verified.
     *
     * It deliberately does not mint a session the way verifyMfaChallenge() does. The member is already signed in
     * — that is how they reached the page — and a second credential for one sign-in would leave the first one
     * live and unverified, which is the reverse of what a step-up means. The stamp goes on the sign-in's family
     * for the same reason (SessionRepository::markStepUp): on a deployment where two hosts each hold a row for one
     * sign-in, the page is shown by one of them and the work is done on the other.
     *
     * The code's purpose is `login_2fa`, shared with the sign-in challenge on purpose: both prove the same fact
     * (this member received what was sent to their own mailbox or phone), each is redeemed once by
     * OtpRepository::consume(), and neither is reachable without the code. A separate purpose would need a
     * change to a CHECK constraint to buy a distinction with no security value, which brief §1 asks me not to do.
     *
     * @return array{user: array<string, mixed>, step_up: array<string, mixed>}
     */
    public function confirmStepUp(?string $rawToken, ?string $code, ?string $channel = null): array
    {
        $hit = $this->sessions->validate($rawToken, false);
        if ($hit === null) {
            throw HttpException::unauthenticated('Sign in again to confirm this step.');
        }
        $user = $hit['user'];
        if ($user->isSuspended) {
            throw new HttpException(403, 'account_suspended', 'This account has been suspended. Contact AccoFinder support.');
        }

        $code = is_string($code) ? trim($code) : '';
        if (!CodeHash::isWellFormed($code)) {
            throw new ValidationException(['code' => 'Enter the 6-digit code from your email or SMS.']);
        }

        $redeemed = $this->redeemCode($user->id, ['login_2fa'], $code, 'invalid_step_up_code');
        $this->otps->cancelAll($user->id, 'login_2fa');
        $answeredOn = strtolower(trim((string) ($channel ?? '')));
        // Not markVerified(): the step-up is the platform's ask, not the member's login factor, and enabling that
        // factor here would make the next ordinary sign-in demand a code (brief §4, UserMfaRepository).
        $this->mfa->markStepUpVerified($user->id, in_array($answeredOn, ['email', 'sms'], true)
            ? $answeredOn
            : strtolower((string) $redeemed['channel']));

        if (!$this->sessions->markStepUp($hit['family_token_hash'])) {
            // The whole family went away between the code and this call — signed out, or reset from another
            // device. The factor was still spent, so say the session ended rather than report a verification
            // nobody holds.
            throw HttpException::unauthenticated('That session has ended. Sign in again to continue.');
        }

        $this->logger->info('host step-up verified user_id=' . $user->id . ' channel=' . $redeemed['channel']);

        return [
            'user' => $user->toSessionArray(),
            'step_up' => $this->stepUpState($rawToken),
        ];
    }

    /** @return array{enabled: bool, required: bool, default_channel: string, backup_sms_enabled: bool, last_verified_at: ?string} */
    private function mfaState(User $user): array
    {
        $row = $this->mfa->get($user->id);
        $defaultChannel = strtolower((string) ($this->config->string('CF_MFA_DEFAULT_CHANNEL', 'email')));
        if ($defaultChannel !== 'email' && $defaultChannel !== 'sms') {
            $defaultChannel = 'email';
        }

        if ($row === null) {
            return [
                'enabled' => false,
                'required' => $this->requiresMfa($user),
                'default_channel' => $defaultChannel,
                'backup_sms_enabled' => $this->config->bool('CF_MFA_SMS_ENABLED', true),
                'last_verified_at' => null,
            ];
        }

        return [
            'enabled' => (bool) ($row['is_enabled'] ?? false),
            'required' => $this->requiresMfa($user),
            'default_channel' => in_array(strtolower((string) ($row['default_channel'] ?? $defaultChannel)), ['email', 'sms'], true)
                ? strtolower((string) ($row['default_channel'] ?? $defaultChannel))
                : $defaultChannel,
            'backup_sms_enabled' => (bool) ($row['backup_sms_enabled'] ?? $this->config->bool('CF_MFA_SMS_ENABLED', true)),
            'last_verified_at' => $row['last_verified_at'] ?? null,
        ];
    }

    /**
     * Verifies credentials and creates a server-side session once all required
     * ownership checks have passed. Landlord accounts may be sent a 2FA challenge
     * instead of a session when MFA is required.
     *
     * The caller's address is part of the signature because the throttle needs both
     * buckets; a page POST that does not supply it is throttled per account only.
     *
     * @return array{user: array<string, mixed>, token?: string, cookie?: array<string, scalar|null>, challenge_required?: bool, mfa?: array<string, mixed>}
     * @throws HttpException 401 wrong credentials, 403 suspended or unverified, 429 blocked
     */
    public function login(string $email, string $password, string $userAgent = '', string $requestHost = '', string $clientIp = ''): array
    {
        $errors = User::validateLogin(['email' => $email, 'password' => $password]);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $email = strtolower(trim($email));
        $this->guardLoginThrottle($email, $clientIp);

        $user = $this->users->findByEmail($email);
        $hash = $user?->passwordHash ?? $this->timingSafeDummyHash();
        if (!password_verify($password, $hash) || $user === null) {
            $this->noteFailedLogin($email, $clientIp);
            $this->logger->warn('failed login for ' . $email);
            throw new HttpException(401, 'invalid_credentials', 'Email or password is incorrect.');
        }

        $this->clearLoginThrottle($email, $clientIp);
        $this->rehashOnLogin($user, $password);

        return $this->finalizeAuthenticatedLogin($user, $userAgent, $requestHost, 'password');
    }

    /**
     * Refuses a caller whose failed-login counters are still hot, before the password
     * is even looked at — the point of a lockout is that the guesses stop costing work.
     * Both buckets are read and the longer wait wins.
     */
    /**
     * The anonymous sign-up door: how many accounts this address may have created recently.
     *
     * Login is throttled, verification codes have a resend window, and this door had neither, so the
     * cheapest script against `POST /api/register` minted accounts without limit — and each one cost a
     * bcrypt hash, a profile row, and up to two messages that are billed per send. The default here is
     * a burst ceiling with a short memory rather than a daily quota, because in South Africa a dozen
     * members of one household signing up behind a single carrier-grade NAT address is a normal morning,
     * not an attack. All three numbers are settings so an operator can move them without a deploy.
     *
     * An empty address is no bucket at all: `AuthThrottleRepository` returns '' for one, `retryAfter('')`
     * is 0, and the charge no-ops. Failing open on a request we cannot attribute is the honest choice —
     * the alternative is one shared `signup|address|` bucket that locks out the platform's own form.
     * Nothing identifying goes in the log line, which is the same reason the table hashes the address.
     */
    private function guardSignupThrottle(string $clientIp): void
    {
        $wait = $this->throttle->retryAfter($this->throttle->signupAddressBucket($clientIp));
        if ($wait === 0) {
            return;
        }

        $this->logger->warn('sign-up throttled — waiting ' . $wait . 's');

        $minutes = max(1, intdiv($wait + 59, 60));

        throw new HttpException(429, 'too_many_signups', 'Too many accounts have been created from here recently. Try again in '
            . $minutes . ' minute' . ($minutes === 1 ? '' : 's') . '.', [
            'retry_after' => $wait,
            'next_step' => ['action' => 'wait', 'retry_after_seconds' => $wait],
        ]);
    }

    /** Charges a created account to the address that created it. */
    private function noteSignup(string $clientIp): void
    {
        $this->warnAddressShape($clientIp);

        $this->throttle->registerFailure(
            $this->throttle->signupAddressBucket($clientIp),
            max(1, $this->config->int('CF_SIGNUP_WINDOW_MINUTES', 60)) * 60,
            max(1, $this->config->int('CF_SIGNUP_IP_MAX', 12)),
            max(1, $this->config->int('CF_SIGNUP_BLOCK_MINUTES', 30)) * 60,
        );
    }

    private function guardLoginThrottle(string $email, string $clientIp): void
    {
        $wait = max(
            $this->throttle->retryAfter($this->throttle->accountBucket($email)),
            $this->throttle->retryAfter($this->throttle->addressBucket($clientIp)),
        );
        if ($wait === 0) {
            return;
        }

        $this->logger->warn('login throttled for ' . $email . ' — waiting ' . $wait . 's');

        $minutes = max(1, intdiv($wait + 59, 60));

        throw new HttpException(429, 'too_many_login_attempts', 'Too many wrong passwords. Try again in '
            . $minutes . ' minute' . ($minutes === 1 ? '' : 's') . '.', [
            'retry_after' => $wait,
            'next_step' => ['action' => 'wait', 'retry_after_seconds' => $wait],
        ]);
    }

    /**
     * Charges a bad credential pair to the account and to the address it came from.
     *
     * `login|address` is charged even when it is known to be useless, and the warning below exists
     * so that "useless" is never again invisible: the per-address limit is a defence in depth behind
     * the per-account one, and it reads as working whether or not the address is anybody's.
     */
    private function noteFailedLogin(string $email, string $clientIp): void
    {
        $this->warnAddressShape($clientIp);

        $window = max(1, $this->config->int('CF_LOGIN_WINDOW_MINUTES', 15)) * 60;
        $block = max(1, $this->config->int('CF_LOGIN_BLOCK_MINUTES', 15)) * 60;

        $account = $this->throttle->registerFailure(
            $this->throttle->accountBucket($email),
            $window,
            max(1, $this->config->int('CF_LOGIN_MAX_ATTEMPTS', 10)),
            $block,
        );
        $address = $this->throttle->registerFailure(
            $this->throttle->addressBucket($clientIp),
            $window,
            max(3, $this->config->int('CF_LOGIN_IP_MAX_ATTEMPTS', 30)),
            $block,
        );

        if ($account['retry_after'] > 0 || $address['retry_after'] > 0) {
            $this->logger->warn('login locked after ' . $account['attempts'] . ' failed attempt(s) for ' . $email);
        }
    }

    /**
     * Says the quiet thing out loud: an address counter only defends anything if the address is
     * somebody's, and there are two ways for it not to be.
     *
     * Both branches below are certain from the single value in hand. The third failure mode — an
     * address that is public but belongs to the platform, and rotates between requests, which is
     * exactly what production did on 2026-12-19 (release report F11) — cannot be told from a
     * caller's public address by looking at one request, so no log line claims to know it. That one
     * is settled across requests instead: `GET /api/internal/ip-shape` reports the class of every
     * hop a live request carries, and `tools/ip-chain-check.js` asks that door N times from one
     * machine and counts how many different callers it is told about. The digest it counts is the
     * same 12-hex prefix this class writes into `login|address|…`, so distinct digests are distinct
     * buckets: one bucket over N requests is the pass condition, N buckets over N requests is F11,
     * and a chosen class that is not public is the other half of the finding — which that tool
     * prints as its own line, and which no single request can be made to confess.
     *
     * Silent in dev, where every request does arrive from loopback through the local gateway and
     * that is the expected answer rather than a finding.
     */
    private function warnAddressShape(string $clientIp): void
    {
        if (self::$addressShapeWarned || $this->config->isDev()) {
            return;
        }

        $class = ClientAddress::classOf($clientIp);
        if ($class === 'public') {
            return;
        }
        self::$addressShapeWarned = true;

        if ($class === 'invalid') {
            $this->logger->warn('the per-address login and sign-up limits are inactive: a request reached the '
                . 'service with no usable peer address, so every address bucket resolves to none and is dropped. '
                . 'Make REMOTE_ADDR reach PHP (fastcgi_param / proxy_set_header X-Real-IP is not enough).');

            return;
        }

        $this->logger->warn('the per-address login and sign-up limits are charging a ' . $class . ' address, which '
            . 'is a machine on a network rather than a caller: everyone behind that hop shares one counter, so a '
            . 'single attacker is counted as many. Name the addresses whose forwarding headers may be read in '
            . 'CF_TRUSTED_PROXIES, and if the platform writes the caller into a header other than the ones in '
            . 'CF_IP_HEADERS add it there; GET /api/internal/ip-shape reports which header answered, the class of '
            . 'every hop, and the ranges to put in the first setting.');
    }

    /**
     * A successful sign-in proves this account's password, so its own counter starts
     * fresh. The address bucket deliberately survives: a shared NAT (a campus, an
     * office, the gateway loopback in dev) is not absolved of its failed-attempt
     * history by one member getting their password right, and clearing it on every
     * success would hand an attacker a reset button between guesses.
     */
    private function clearLoginThrottle(string $email, string $clientIp): void
    {
        $this->throttle->clear($this->throttle->accountBucket($email));
    }

    /**
     * Social sign-in is disabled until a provider ID token can be verified here.
     *
     * The route used to accept the caller's own body as the provider's answer and,
     * when the body named a registered address, hand out that member's session. No
     * signature, issuer or audience was checked, so "log in as google" was really
     * "log in as whoever I type". A provider allow-list is not a mitigation: the
     * flaw is in the trust boundary, not in which providers are switched on.
     *
     * Kept mounted so an enabled-but-unfinished deployment says so explicitly.
     */
    public function loginWithProvider(string $provider, array $profile, string $userAgent = '', string $requestHost = ''): array
    {
        $provider = strtolower(trim($provider));
        if (!in_array($provider, $this->allowedSocialProviders(), true)) {
            throw new HttpException(422, 'provider_not_allowed', 'This identity provider is not enabled for AccoFinder.');
        }

        $this->logger->warn('social login refused: ID-token verification is not implemented provider=' . $provider);

        throw new HttpException(501, 'social_login_unavailable',
            'Social sign-in is not available yet. Sign in with your email and password.');
    }

    /** Issues a one-time code for login verification and sends it via the configured default channel. */
    public function requestMfaChallenge(User $user, ?string $channel = null): array
    {
        $state = $this->mfaState($user);
        $selected = $channel === null ? $state['default_channel'] : strtolower((string) $channel);
        if ($selected !== 'email' && $selected !== 'sms') {
            $selected = $state['default_channel'];
        }
        if ($selected === 'sms' && !$this->smsAllowed($state)) {
            $selected = 'email';
        }

        return $this->issueLoginMfaChallenge($user, $selected);
    }

    /**
     * Whether a text is a channel this deployment will actually send on.
     *
     * Either half is enough: the member's own `backup_sms_enabled`, or the platform-wide switch. That is the
     * same OR the fallback above applies, and it has to stay the same one — a screen that hides the text
     * because a row says off, while the service still honours a switch that says on, would take away a channel
     * the member is entitled to.
     *
     * @param array<string, mixed> $state a mfaState() answer
     */
    private function smsAllowed(array $state): bool
    {
        return (bool) ($state['backup_sms_enabled'] ?? false)
            || $this->config->bool('CF_MFA_SMS_ENABLED', true);
    }

    /**
     * Whether the step-up screen may *offer* a text: the member has a number and the deployment will dial it.
     *
     * This exists because of what the fallback above does. `requestMfaChallenge()` does not refuse an SMS
     * request when the channel is closed, it answers `channel: 'email'` and posts to the mailbox — so a screen
     * that offered a text on the strength of `$user->phone` alone would be a button that says "texted", sends
     * an email, and leaves the member staring at a phone. Production runs `CF_MFA_SMS_ENABLED=false` with
     * `CF_SMS_TRANSPORT=console` today (docs/test-urls.md §6), which is exactly that button.
     */
    public function smsChannelOpen(User $user): bool
    {
        return trim((string) $user->phone) !== '' && $this->smsAllowed($this->mfaState($user));
    }

    /**
     * Verifies a login_2fa code and then mints the session.
     *
     * The request host and user-agent travel with the call for the same reason they
     * do on login(): the cookie's Domain= is derived from the host that answered,
     * and an empty host yields a host-only cookie. MFA is required exactly for
     * landlords, whose next hop is the portal — a host-only cookie there is a
     * session the portal never sees.
     */
    public function verifyMfaChallenge(
        User $user,
        ?string $code,
        ?string $channel = null,
        string $userAgent = '',
        string $requestHost = '',
    ): array {
        $code = is_string($code) ? trim($code) : '';

        // A recovery code is the other credential that answers this challenge, and it is *shape-detected* rather
        // than tried-and-then-fallen-through: six digits can never read as sixteen hex characters, so every
        // ordinary code takes exactly the path it took before this line existed. Nothing here asks whether the
        // account is the platform one — the kit table is the authority, and only a minted kit can be spent —
        // which keeps the rule "whoever holds a live code from that table has a way back in" true for any
        // account ever given a kit, not just the row the bootstrap created.
        $recovery = self::normalizeRecoveryCode($code);
        if ($recovery !== '') {
            return $this->spendRecoveryCode($user, $recovery, $userAgent, $requestHost);
        }

        if (!CodeHash::isWellFormed($code)) {
            throw new ValidationException(['code' => 'Enter the 6-digit code from your email or SMS.']);
        }

        $hit = $this->redeemCode($user->id, ['login_2fa'], $code, 'invalid_mfa_code');
        $this->otps->cancelAll($user->id, 'login_2fa');
        // Which channel the member actually answered on is the code's fact, not the caller's: a
        // request that names no channel arrives as an empty string, and writing that into
        // user_mfa.default_channel is a check-constraint violation on the way to a session.
        $answeredOn = strtolower(trim((string) ($channel ?? '')));
        $this->mfa->markVerified($user->id, $answeredOn === 'sms' || $answeredOn === 'email'
            ? $answeredOn
            : strtolower((string) $hit['channel']));

        [$rawToken, $cookie] = array_values($this->mintSession($user, $userAgent, $requestHost));
        // The session this challenge just paid for carries the factor that made it, so a member who answered at
        // sign-in is not asked again on the first protected host page. Same marker confirmStepUp() writes for a
        // session that was already open; a login that needed no challenge never reaches here.
        $this->sessions->markStepUp(SessionToken::hash($rawToken));
        $this->users->touchLastLogin($user->id);
        $this->logger->info('mfa verified user_id=' . $user->id . ' channel=' . $hit['channel']);

        return [
            'user' => $user->toSessionArray(),
            'token' => $rawToken,
            'cookie' => $cookie,
        ];
    }

    /** Sends a login_2fa code using the chosen channel and returns the payload for the client. */
    private function issueLoginMfaChallenge(User $user, string $channel): array
    {
        $chosen = in_array($channel, ['email', 'sms'], true) ? $channel : 'email';
        $issued = $this->issueCode($user, $chosen, 'login_2fa');

        $payload = ['channel' => $chosen, 'expires_in' => $issued['expires_in']];
        // The handle the member answers the challenge with. There is no session at
        // this point, so it is the only thing that ties their code back to their
        // account when POST /api/mfa/verify arrives.
        $handle = $this->codes->challengeToken($user->id, time() + (int) $issued['expires_in']);
        if ($handle !== '') {
            $payload['challenge'] = $handle;
        }
        if ($this->revealsDevCodes()) {
            $payload['dev_code'] = $issued['code'];
        }

        return $payload;
    }

    /**
     * POST /api/mfa/request {challenge, channel?} for a member who has given the
     * right password and not yet the second factor — the same door as
     * requestMfaChallenge(), reached without a session.
     *
     * @return array<string, mixed>
     */
    public function requestMfaChallengeByHandle(string $handle, ?string $channel = null): array
    {
        return $this->requestMfaChallenge($this->userFromMfaHandle($handle), $channel);
    }

    /**
     * POST /api/mfa/verify {challenge, code} without a session. The account is the
     * one the handle names, and the handle only this server can sign.
     *
     * @return array<string, mixed>
     */
    public function verifyMfaChallengeByHandle(
        string $handle,
        ?string $code,
        ?string $channel = null,
        string $userAgent = '',
        string $requestHost = '',
    ): array {
        $user = $this->userFromMfaHandle($handle);
        // The password was proved minutes ago, not at this instant. An account
        // suspended or un-verified in that window must not be handed a session for
        // a code that was issued before it changed.
        if ($user->isSuspended) {
            throw new HttpException(403, 'account_suspended', 'This account has been suspended. Contact AccoFinder support.');
        }
        $this->guardUnverifiedLogin($user, 'mfa');

        return $this->verifyMfaChallenge($user, $code, $channel, $userAgent, $requestHost);
    }

    private function userFromMfaHandle(string $handle): User
    {
        $userId = $this->codes->challengeUser($handle);
        $user = $userId === null ? null : $this->users->findById($userId);
        if ($user === null) {
            throw new HttpException(401, 'mfa_challenge_unknown',
                'That sign-in step has expired. Sign in again to get a new code.');
        }

        return $user;
    }

    /** Creates or updates the provider link for a user. Local accounts are the identity root of truth. */
    public function linkSocialProvider(User $user, string $provider, array $profile): array
    {
        $provider = strtolower(trim($provider));
        if (!in_array($provider, $this->allowedSocialProviders(), true)) {
            throw new HttpException(422, 'provider_not_allowed', 'This identity provider is not enabled for AccoFinder.');
        }

        $providerUserId = trim((string) ($profile['provider_user_id'] ?? $profile['sub'] ?? ''));
        if ($providerUserId === '') {
            throw new ValidationException(['provider_user_id' => 'Missing provider user id.']);
        }

        $existing = $this->providers->findByProviderUserId($provider, $providerUserId);
        if ($existing !== null && (int) ($existing['user_id'] ?? 0) !== $user->id) {
            throw new HttpException(409, 'provider_already_linked', 'That social account is already linked to another user.');
        }

        $this->providers->upsert($user->id, [
            'provider' => $provider,
            'provider_user_id' => $providerUserId,
            'email' => (string) ($profile['email'] ?? ''),
            'email_verified' => (bool) ($profile['email_verified'] ?? false),
            'access_token_enc' => (string) ($profile['access_token_enc'] ?? ''),
            'refresh_token_enc' => (string) ($profile['refresh_token_enc'] ?? ''),
        ]);

        return ['ok' => true, 'provider' => $provider, 'user_id' => $user->id];
    }

    /**
     * After a successful password or provider login, apply the same ownership and
     * MFA rules before minting the cf_session cookie.
     *
     * @return array{user: array<string, mixed>, token?: string, cookie?: array<string, scalar|null>, challenge_required?: bool, mfa?: array<string, mixed>}
     */
    private function finalizeAuthenticatedLogin(User $user, string $userAgent = '', string $requestHost = '', string $authMethod = 'password'): array
    {
        if ($user->isSuspended) {
            $this->logger->warn('login blocked, suspended user_id=' . $user->id . ' method=' . $authMethod);
            throw new HttpException(403, 'account_suspended', 'This account has been suspended. Contact AccoFinder support.');
        }
        $this->guardUnverifiedLogin($user, $authMethod);

        $mfa = $this->mfaState($user);
        if ($mfa['required']) {
            $challenge = $this->issueLoginMfaChallenge($user, $mfa['default_channel']);
            $this->logger->info('login challenge required user_id=' . $user->id . ' method=' . $authMethod . ' role=' . $user->role . ' channel=' . $challenge['channel']);

            return [
                'user' => $user->toSessionArray(),
                'challenge_required' => true,
                'mfa' => $challenge,
            ];
        }

        [$rawToken, $cookie] = array_values($this->mintSession($user, $userAgent, $requestHost));
        $this->users->touchLastLogin($user->id);
        $this->logger->info('login ok user_id=' . $user->id . ' method=' . $authMethod);

        return [
            'user' => $user->toSessionArray(),
            'token' => $rawToken,
            'cookie' => $cookie,
        ];
    }

    /** @return list<array<string, mixed>> */
    public function listSocialProviders(User $user): array
    {
        return $this->providers->listForUser($user->id);
    }

    /**
     * Turns on the member's own second factor and remembers the channel they prefer.
     *
     * `is_enabled` is what requiresMfa() now asks, so this is the whole of the sign-in factor: a member who
     * switches it on answers a code every time, whoever their legacy word used to be.
     *
     * What it refuses to write is required_for_roles. The line used to merge CF_MFA_REQUIRED_ROLES and
     * $user->role into that array, which took the compatibility mirror and froze it into a per-account
     * requirement that outlived the grant it was derived from — brief §3's "must not override or contradict the
     * actual capability grants" in its most durable form, because it survived even a revocation. A list an
     * operator set deliberately for this account is passed through untouched: nothing in this call was asked
     * to change it, and a member turning on their own 2FA is not a reason to rewrite someone else's policy.
     *
     * @return array<string, mixed> the state as it now stands, in the shape mfaState() prints
     */
    public function enableMfa(User $user, ?string $channel = null, bool $backupSms = false): array
    {
        $state = $this->mfaState($user);
        $defaultChannel = strtolower((string) ($channel ?? $state['default_channel']));
        if (!in_array($defaultChannel, ['email', 'sms'], true)) {
            $defaultChannel = 'email';
        }
        // A second read of a row mfaState() already fetched, rather than a wider return from it: the state
        // payload is what a desk sees, and `required_for_roles` is policy an operator set, which belongs to
        // neither this call's answer nor its question.
        $row = $this->mfa->get($user->id);

        $this->mfa->upsert($user->id, [
            'is_enabled' => true,
            'required_for_roles' => is_array($row['required_for_roles'] ?? null) ? array_values($row['required_for_roles']) : [],
            'default_channel' => $defaultChannel,
            'backup_sms_enabled' => $backupSms || $this->config->bool('CF_MFA_SMS_ENABLED', true),
            'last_verified_at' => null,
        ]);

        return $this->mfaState($user);
    }

    /** Registers a passkey bound to a local account. */
    public function registerPasskey(User $user, string $credentialId, string $publicKey, string $rpId = '', array $transports = []): array
    {
        if ($this->config->bool('CF_PASSKEYS_ENABLED', false) === false) {
            throw new HttpException(403, 'passkeys_disabled', 'Passkeys are not enabled for this deployment.');
        }
        if (trim($credentialId) === '' || trim($publicKey) === '') {
            throw new ValidationException(['credential_id' => 'A passkey credential must include an id and a public key.']);
        }

        return $this->passkeys->add($user->id, trim($credentialId), trim($publicKey), trim($rpId), $transports);
    }

    /**
     * Passkey sign-in is not implemented: it cannot be, without verifying a
     * WebAuthn assertion against the stored public key (challenge, signature,
     * sign count). The previous implementation looked the credential id up and
     * minted a session — a credential id is not a secret, so that made every
     * registered passkey a password anyone could replay.
     *
     * The route stays mounted so an older client gets a clear answer instead of a
     * 404, but it refuses until the assertion check exists.
     */
    public function verifyPasskeyLogin(
        string $credentialId,
        string $publicKey = '',
        string $userAgent = '',
        string $requestHost = '',
    ): array {
        $this->logger->warn('passkey login refused: WebAuthn assertion verification is not implemented'
            . ' (credential_id_length=' . strlen(trim($credentialId)) . ')');

        throw new HttpException(501, 'passkey_login_unavailable',
            'Passkey sign-in is not available yet. Sign in with your email and password.');
    }

    /** @return list<array<string, mixed>> */
    public function listPasskeys(User $user): array
    {
        return $this->passkeys->listForUser($user->id);
    }

    /**
     * Creates the server-side session row (token stored as a sha256 hash, never in
     * the clear) and the matching cf_session cookie spec. Used by login and by a
     * successful email/phone confirmation, so both paths land the same way.
     *
     * `$familyTokenHash` is set only by a handoff redemption: the second session
     * belongs to the sign-in that started the first one, so logging out ends both.
     *
     * @return array{token: string, cookie: array<string, scalar|null>, expires_in: int}
     */
    private function mintSession(
        User $user,
        string $userAgent = '',
        string $requestHost = '',
        ?string $familyTokenHash = null,
    ): array {
        // The one place a cf_session is born, so it is the place the invariant lives:
        // no session for a member who has not proved an address. POST /api/mfa/verify
        // reaches here without passing finalizeAuthenticatedLogin().
        $this->guardUnverifiedLogin($user, 'session');

        $rawToken = SessionToken::generate();
        $ttlSeconds = $this->sessionTtlSeconds();
        $this->sessions->create(
            SessionToken::hash($rawToken),
            $user->id,
            $this->sessions->newExpiry((int) ceil($ttlSeconds / 86400)),
            $userAgent,
            $familyTokenHash,
        );

        return [
            'token' => $rawToken,
            'cookie' => $this->sessionCookie($rawToken, $requestHost),
            'expires_in' => $ttlSeconds,
        ];
    }

    /**
     * POST /api/logout — hard-invalidate every row of the incoming session's sign-in family.
     *
     * The cookie is expired even when the store cannot answer. A member who asks to be signed out and
     * gets a 500 instead keeps a live session in the browser and is then shown an error page where the
     * login form should be, which is worse for them than a sign-out whose server-side half has to be
     * redone — and that cookie cannot reach the row either way. `revoked: false` is the honest answer,
     * and the log says what failed.
     */
    public function logout(?string $rawToken, string $requestHost = ''): array
    {
        $deleted = false;

        try {
            $deleted = $this->sessions->deleteByToken($rawToken);
            $this->logger->info('logout session_removed=' . ($deleted ? 'yes' : 'no'));
        } catch (Throwable $error) {
            $this->logger->error('logout could not reach the session store — ' . $error::class . ': ' . $error->getMessage());
        }

        return [
            'ok' => true,
            'revoked' => $deleted,
            'cookie' => $this->expiredCookie($requestHost),
        ];
    }

    /** GET /api/me and the HTML pages: resolve the cookie to a user (or null). */
    public function authenticate(?string $rawToken): ?User
    {
        $result = $this->sessions->validate($rawToken);

        return $result === null ? null : $result['user'];
    }

    /**
     * The identity read behind the HTML pages only: the same lookup, except that a store which cannot
     * answer is reported as "nobody is signed in" rather than escaping as a 500.
     *
     * /api/* keeps failing truthfully, because a peer service that read "no user" out of an outage would
     * sign the whole estate out on a network blip. A page has nothing to get wrong: the login screen a
     * member sees while their session cannot be read is the screen they need anyway, and the cause
     * belongs in the log rather than in front of them.
     */
    public function authenticateForPage(?string $rawToken): ?User
    {
        try {
            return $this->authenticate($rawToken);
        } catch (Throwable $error) {
            $this->logger->warn('identity read for an HTML page failed — ' . $error::class . ': ' . $error->getMessage());

            return null;
        }
    }

    // ----------------------------------------------------------------- handoff

    /**
     * The one-time ticket that carries a finished sign-in onto another host's cookie jar.
     *
     * A session cookie cannot leave this host when the platform lives on a different public
     * suffix (`.azurewebsites.net`): RFC 6265 §5.2.3 makes the browser throw away a cookie
     * whose Domain= the responding address is not inside of. So instead of asking the browser
     * to hold one cookie for two sites, /session-check redirects with a ticket and the target
     * service redeems it over the internal channel for a session of its own.
     *
     * Returns the raw ticket — it goes into exactly one redirect and is never stored in the
     * clear — or null when there is no session to hand off.
     */
    public function issueHandoffTicket(?string $rawToken, string $audience): ?string
    {
        $audience = strtolower(trim($audience));
        if ($audience === '') {
            return null;
        }

        $result = $this->sessions->validate($rawToken);
        if ($result === null) {
            return null;
        }

        $ticket = SessionToken::generate();
        $this->tickets->create(
            SessionToken::hash($ticket),
            $result['token_hash'],
            $result['family_token_hash'],
            $result['user']->id,
            $audience,
            $this->handoffTtlSeconds(),
        );
        $this->logger->info('signin_handoff issued user_id=' . $result['user']->id . ' audience=' . $audience);

        return $ticket;
    }

    /**
     * Redeems a handoff ticket for the session the target host will store in its own cookie.
     *
     * Single use is enforced by the UPDATE that spends the row, so a second call — the same
     * redirect reopened, a link copied into a second browser — gets null. The audience has to
     * match the one the ticket was minted for, so a ticket handed to the platform cannot be
     * redeemed by the portal service, or the other way round.
     *
     * @return array{user: User, token: string, expires_in: int}|null
     */
    public function redeemHandoffTicket(?string $rawTicket, string $audience, string $userAgent = ''): ?array
    {
        $audience = strtolower(trim($audience));
        if ($audience === '' || !SessionToken::isWellFormed($rawTicket)) {
            return null;
        }

        $row = $this->tickets->consume(SessionToken::hash((string) $rawTicket), $audience);
        if ($row === null) {
            $this->logger->warn('signin_handoff refused (unknown, spent, expired or wrong audience) audience=' . $audience);

            return null;
        }

        $user = $this->users->findById((int) $row['user_id']);
        if ($user === null) {
            return null;
        }

        // A ticket can outlive the account it was minted for: suspending a member deletes their
        // sessions, and the handoff still sitting in a browser tab must not mint a replacement.
        if ($user->isSuspended) {
            $this->logger->warn('signin_handoff refused, suspended user_id=' . $user->id);

            return null;
        }

        $minted = $this->mintSession($user, $userAgent, $audience, (string) $row['family_token_hash']);

        return ['user' => $user, 'token' => $minted['token'], 'expires_in' => $minted['expires_in']];
    }

    /** How long a handoff ticket stays redeemable. It is a redirect, not a login link. */
    public function handoffTtlSeconds(): int
    {
        return max(10, $this->config->int('CF_SIGNIN_TICKET_TTL_SECONDS', 60));
    }

    public function userById(int $id): User
    {
        $user = $this->users->findById($id);
        if ($user === null) {
            throw HttpException::notFound('No such user.');
        }

        return $user;
    }

    /**
     * The §1 validation query is a projection (id, email, full_name, role,
     * is_verified), so a session user carries no phone/created_at. Endpoints
     * that need the whole row call this.
     */
    public function refresh(User $user): User
    {
        return $this->users->findById($user->id) ?? $user;
    }

    /**
     * GET /api/users/:id — the public card other surfaces render. Deliberately
     * excludes email/phone: those need a session and are not public.
     *
     * @return array<string, mixed>
     */
    public function userCard(int $id): array
    {
        $user = $this->userById($id);
        $profile = $this->profiles->findByUser($user->id);

        return $user->toPublicCard() + [
            'city' => is_array($profile) ? (string) ($profile['city'] ?? '') : '',
            'about' => is_array($profile) ? (string) ($profile['about'] ?? '') : '',
        ];
    }

    // ------------------------------------------------------------- own profile
    // GET/POST /api/profile. The owner view: unlike userCard() it may carry email,
    // phone and the timestamps, because the caller proved who they are with the
    // session cookie. Other services reach it by forwarding that cookie (CONTRACTS §1) —
    // still no service reads `account.*` by SQL.

    /**
     * @return array{user: array<string, mixed>, profile: array<string, mixed>}
     */
    public function ownerProfile(User $user): array
    {
        $full = $this->refresh($user);
        // accounts predating the profiles table (and fixtures) get their row here,
        // so the page always has something to edit.
        $this->profiles->ensure($full->id);
        $profile = $this->profiles->findByUser($full->id) ?? ['about' => '', 'city' => '', 'preferences' => [], 'updated_at' => null];

        return [
            'user' => [
                'id' => $full->id,
                'email' => $full->email,
                'phone' => $full->phone,
                'full_name' => $full->fullName,
                'role' => $full->role,
                'is_verified' => $full->isVerified,
                'is_suspended' => $full->isSuspended,
                'avatar_seed' => $full->avatarSeed,
                'created_at' => $full->createdAt,
                'last_login_at' => $full->lastLoginAt,
            ],
            'profile' => [
                'about' => (string) ($profile['about'] ?? ''),
                'city' => (string) ($profile['city'] ?? ''),
                'preferences' => is_array($profile['preferences'] ?? null) ? $profile['preferences'] : [],
                'updated_at' => $profile['updated_at'] ?? null,
            ],
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array{user: array<string, mixed>, profile: array<string, mixed>}
     */
    public function updateProfile(User $user, array $input): array
    {
        $errors = User::validateProfile($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $full = $this->refresh($user);
        $fullName = User::inputString($input, 'full_name');
        if ($fullName !== $full->fullName) {
            $this->users->setFullName($full->id, $fullName);
        }

        $current = $this->profiles->findByUser($full->id);
        $about = User::inputString($input, 'about');
        $city = User::inputString($input, 'city');
        if ($current === null || $about !== (string) $current['about'] || $city !== (string) $current['city']) {
            $this->profiles->save($full->id, $about, $city);
        }

        $this->logger->info('profile updated user_id=' . $full->id);

        return $this->ownerProfile($full);
    }

    // ------------------------------------------------------- verification stubs

    /**
     * POST /api/phone/otp-request. Returns the dev-only code when
     * CF_DEV_REVEAL_OTP=true so the other services' flows can be tested.
     *
     * @return array<string, mixed>
     */
    public function requestPhoneOtp(User $user): array
    {
        if ($user->phone === null || $user->phone === '') {
            throw new HttpException(422, 'phone_missing', 'Add a phone number to your account first.');
        }

        $issued = $this->issueCode($user, 'sms', 'verify_phone');

        $payload = ['ok' => true, 'channel' => 'sms', 'expires_in' => $issued['expires_in']];
        if ($this->revealsDevCodes()) {
            $payload['dev_code'] = $issued['code'];
        }

        return $payload;
    }

    /**
     * POST /api/phone/otp-verify {code} — consumes the OTP, flips the platform
     * verified flag and stamps profiles.preferences.phone_verified_at.
     *
     * @return array<string, mixed>
     */
    public function verifyPhoneOtp(User $user, ?string $code): array
    {
        $code = is_string($code) ? trim($code) : '';
        if (!CodeHash::isWellFormed($code)) {
            throw new ValidationException(['code' => 'Enter the 6-digit code from the SMS.']);
        }

        $this->redeemCode($user->id, ['verify_phone'], $code);
        $this->otps->cancelAll($user->id, 'verify_phone');
        if (!$user->isVerified) {
            $this->users->setVerified($user->id, true);
        }
        $verifiedAt = (new \DateTimeImmutable('now'))->format('c');
        $this->profiles->ensure($user->id);
        $this->profiles->putPreference($user->id, 'phone_verified_at', $verifiedAt);

        $fresh = $this->users->findById($user->id) ?? $user;
        $this->logger->info('phone verified user_id=' . $user->id);

        return ['ok' => true, 'user' => $fresh->toSessionArray()];
    }

    /** Same flow as the phone one, kept for parity when email verification is switched on. */
    public function requestEmailOtp(User $user): array
    {
        $issued = $this->issueCode($user, 'email', 'verify_email');

        return ['ok' => true, 'channel' => 'email', 'expires_in' => $issued['expires_in']];
    }

    // -------------------------------------------- registration verification (2FA)
    // CONTRACTS §2: a new account proves it owns an email (and, when given, a phone)
    // before any portal will serve it. These two calls run WITHOUT a session — the
    // session is what confirming the code buys you.

    /**
     * POST /api/verify/resend {email, channel}. Issues a fresh code on one channel and
     * retires the one still open for that purpose, so only the newest code can ever be
     * entered.
     *
     * A unknown address, an address that is already verified, and a known account with
     * no phone all answer exactly like a delivered code: the point of /verify is to
     * finish a pending sign-up, so anything else is either not this member's business
     * or an account-existence oracle. The wait is still counted per account server-side.
     *
     * @return array<string, mixed>
     */
    public function requestVerification(string $email, string $channel = 'email'): array
    {
        $channel = $channel === 'sms' ? 'sms' : 'email';
        $payload = ['ok' => true, 'channel' => $channel, 'cooldown_seconds' => $this->resendWindow()];
        $user = $this->users->findByEmail(strtolower(trim($email)));
        if ($user === null || $user->isVerified) {
            return $payload;
        }

        $purpose = $channel === 'sms' ? 'verify_phone' : 'verify_email';
        if ($purpose === 'verify_phone' && ($user->phone === null || $user->phone === '')) {
            return $payload;
        }

        $code = $purpose === 'verify_phone'
            ? $this->queuePhoneVerification($user)
            : $this->queueEmailVerification($user);

        if ($this->revealsDevCodes()) {
            $payload['dev_codes'] = [$channel => $code];
        }

        return $payload;
    }

    /**
     * POST /api/verify {email, code} → 200 {user} + cf_session, or a 2FA challenge.
     *
     * The code proves one address; it is not a session grant by itself. Minting goes
     * through finalizeAuthenticatedLogin() for exactly the same reason a password
     * does — a landlord's second factor is still owed — and an account that is
     * already verified has no pending sign-up to finish, so a code for it is refused
     * with the same answer as a wrong one.
     *
     * @return array<string, mixed>
     */
    public function confirmVerification(string $email, ?string $code, string $userAgent = '', string $requestHost = ''): array
    {
        $user = $this->users->findByEmail(strtolower(trim($email)));
        $code = is_string($code) ? trim($code) : '';
        if (!CodeHash::isWellFormed($code)) {
            throw new ValidationException(['code' => 'Enter the 6-digit code we sent you.']);
        }

        // one generic failure: wrong code, unknown account and already-proved account
        // must be indistinguishable
        if ($user === null || $user->isVerified) {
            throw new HttpException(400, 'invalid_code', self::CODE_WRONG_MESSAGE);
        }

        $hit = $this->redeemCode($user->id, ['verify_email', 'verify_phone'], $code);
        $purpose = $hit['purpose'];

        $this->otps->cancelAll($user->id, $purpose);
        if ($purpose === 'verify_email') {
            $this->users->setEmailVerified($user->id);
        } elseif (!$user->isVerified) {
            $this->users->setVerified($user->id, true);
        }
        $this->profiles->ensure($user->id);
        $this->profiles->putPreference($user->id, $purpose . '_verified_at', (new \DateTimeImmutable('now'))->format('c'));

        $fresh = $this->users->findById($user->id) ?? $user;
        $result = $this->finalizeAuthenticatedLogin($fresh, $userAgent, $requestHost, 'otp:' . $purpose);
        $this->users->touchLastLogin($fresh->id);
        $this->logger->info('verification confirmed user_id=' . $fresh->id . ' via=' . $purpose);

        $payload = [
            'ok' => true,
            'user' => $result['user'],
            'verified_via' => $purpose,
        ];
        if (($result['challenge_required'] ?? false) === true) {
            $payload['challenge_required'] = true;
            $payload['mfa'] = $result['mfa'];
        } else {
            $payload['cookie'] = $result['cookie'];
        }

        return $payload;
    }

    // ------------------------------------------------------------ password reset
    // CONTRACTS §2 §5: forgot-password always answers the same, the link is a
    // single-use token (CF_RESET_TTL_MINUTES, twenty minutes by default) stored only as
    // a hash, and spending it changes the password, burns the link and logs the user out
    // everywhere — as one write, not as four that a crash can split.

    /**
     * POST /api/password/forgot {email}. Returns the same shape whether or not the
     * address exists; the only difference is the dev-only link, which is gated
     * behind CF_DEV_REVEAL_OTP precisely because it would leak existence.
     *
     * Issuing a link retires the ones already outstanding, so a member who asks twice is
     * left with one live path rather than two — an email inbox accumulates links, and
     * every one of them is a way in.
     *
     * @return array<string, mixed>
     */
    public function forgotPassword(string $email, string $ip = ''): array
    {
        $payload = ['ok' => true];
        $user = $this->users->findByEmail(strtolower(trim($email)));
        if ($user === null) {
            $this->logger->info('password-forgot for unknown address');

            return $payload;
        }

        $window = $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60);
        if ($this->resets->countRecent($user->id, $window) >= $this->config->int('CF_OTP_MAX_PER_WINDOW', 3)) {
            // throttled, but the caller still sees the neutral answer
            $this->logger->warn('password-forgot throttled user_id=' . $user->id);

            return $payload;
        }

        $ttl = max(60, $this->config->int('CF_RESET_TTL_MINUTES', 20) * 60);
        $token = bin2hex(random_bytes(32));
        $this->resets->cancelAllForUser($user->id);
        $this->resets->create(hash('sha256', $token), $user->id, $ttl, $ip);

        $link = rtrim($this->config->string('CF_PUBLIC_URL', 'http://account.accofinder.test'), '/')
            . '/reset?token=' . $token;
        $sent = $this->mailer->send(
            $user->email,
            'Reset your AccoFinder password',
            'Open ' . $link . ' to choose a new password. The link works once and expires in '
                . (int) ($ttl / 60) . ' minutes. If you did not ask for this, ignore it — your password stays as it is.',
            ['purpose' => 'reset_password', 'user_id' => $user->id],
        );
        if (!$sent) {
            // The answer stays the neutral "check your inbox" — saying it failed would be a
            // confirmation that the address has an account. The log is where the operator finds out.
            $this->logger->error('reset link delivery failed user_id=' . $user->id
                . ' — the link exists but nobody received it; another request after the window will retry');
        }
        $this->logger->info('password reset link issued user_id=' . $user->id);

        if ($this->revealsDevCodes()) {
            $payload['dev_link'] = $link;
        }

        return $payload;
    }

    /**
     * POST /api/password/reset {token, password, password_confirm}.
     *
     * One transaction, three writes: the new hash with its timestamp, every link of that
     * account burned, every session revoked. The frame is the point — a reset that landed
     * only partway would leave a member with a new password, a link that still works and
     * whoever else was signed in still sitting there.
     *
     * The link is recognised before the new password is judged, so the two failure kinds
     * stay separate: an unknown, spent or expired token costs the account nothing at all
     * (there is no row to charge, and the answer is the same words either way), while a
     * real token submitted CF_RESET_MAX_ATTEMPTS times with unusable passwords is taken
     * out of play rather than left open until its expiry.
     *
     * It does not verify the account, and that is deliberate. A link that arrived by email
     * is a decent proof of the address, but verification is its own step in this contract:
     * a member who resets before confirming still meets PENDING_VERIFICATION at the login
     * door, and is told so here, in the answer, so the screen can carry them to /verify.
     *
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function resetPassword(array $input): array
    {
        $token = trim((string) ($input['token'] ?? ''));
        if ($token === '') {
            throw $this->invalidResetLink();
        }

        $tokenHash = hash('sha256', $token);
        $maxAttempts = max(1, $this->config->int(
            'CF_RESET_MAX_ATTEMPTS',
            PasswordResetRepository::DEFAULT_MAX_ATTEMPTS,
        ));

        $outcome = $this->db->transaction(function () use ($tokenHash, $input, $maxAttempts): array {
            $row = $this->resets->openForSpend($tokenHash);
            if ($row === null) {
                return ['status' => 'unusable'];
            }

            $userId = (int) $row['user_id'];
            if ((int) $row['attempts'] >= $maxAttempts) {
                // Out of tries while still open: burn it now, so the next attempt meets a
                // closed door instead of a link that keeps answering "try again".
                $this->resets->cancelAllForUser($userId);

                return ['status' => 'unusable'];
            }

            $errors = User::validateNewPassword($input);
            if ($errors !== []) {
                $this->resets->chargeAttempt($tokenHash);

                return ['status' => 'invalid_password', 'errors' => $errors];
            }

            $this->users->updatePasswordHash($userId, $this->hashPassword((string) $input['password']));

            return [
                'status' => 'done',
                'user_id' => $userId,
                'links_burned' => $this->resets->cancelAllForUser($userId),
                'sessions_revoked' => $this->sessions->deleteAllForUser($userId),
            ];
        });

        switch ($outcome['status']) {
            case 'unusable':
                $this->logger->warn('password reset refused: link unknown, spent, expired or out of attempts');
                throw $this->invalidResetLink();
            case 'invalid_password':
                /** @var array<string, string> $errors */
                $errors = $outcome['errors'];
                throw new ValidationException($errors);
        }

        $userId = (int) $outcome['user_id'];
        $revoked = (int) $outcome['sessions_revoked'];
        $this->logger->info('password reset completed user_id=' . $userId
            . ' sessions_revoked=' . $revoked . ' links_burned=' . (int) $outcome['links_burned']);

        $payload = ['ok' => true, 'sessions_revoked' => $revoked];

        $user = $this->userById($userId);

        // §8 asks that the member be told. It goes to the address the reset link was just delivered
        // to, carries no link and no token, and its failure cannot undo the reset: the password is
        // already changed and the sessions are already gone, so a bounced mail is a log line.
        if (!$this->mailer->send(
            $user->email,
            'Your AccoFinder password was changed',
            'Your AccoFinder password was changed, and ' . $revoked . ' signed-in device'
                . ($revoked === 1 ? ' was' : 's were') . ' signed out.' . "\n\n"
                . 'If this was you, you can ignore this message.' . "\n"
                . 'If it was not, someone has access to your mailbox and your account. Sign in with'
                . ' your new password and ask for another reset from a device you trust.',
            ['purpose' => 'password_changed', 'user_id' => $userId],
        )) {
            $this->logger->error('password-change notice undeliverable user_id=' . $userId
                . ' — the reset happened; the member was not told');
        }

        if (!$user->isVerified && $this->requiresVerifiedLogin()) {
            $payload['verification_required'] = true;
            // login's next_step has no address because the caller typed it; here the screen
            // has nothing to carry over. The link that proved this reset was delivered to
            // that mailbox, so giving the address back to its owner is not a leak — and it
            // is what lets /verify open prefilled instead of asking again.
            $payload['next_step'] = $this->verificationNextStep($user) + ['email' => $user->email];
        }

        return $payload;
    }

    /**
     * One answer for every unusable link. Which of the four it was is logged, never said:
     * "that link expired" versus "that link was already used" tells an attacker who holds a
     * stolen token that it was real.
     */
    private function invalidResetLink(): HttpException
    {
        return new HttpException(
            400,
            'invalid_reset_link',
            'That reset link is not valid — it may already be used or expired. Ask for a new one.',
        );
    }

    // ------------------------------------------------------- staff management
    // CONTRACTS §4 POST /api/internal/admin/:user_id — identity rows may only be
    // written by this service; the staff service calls in and keeps its own audit log.

    public function adminSetSuspended(int $userId, bool $suspended, int $adminId): User
    {
        $target = $this->userById($userId);
        if ($suspended) {
            // Both guards answer before anything is written: suspending the platform account is refused by the
            // trigger and would otherwise surface as a 500, and suspending the only live admin is allowed by
            // the database and would leave the console unopenable.
            $this->guardNotProtectedAccount($target, 'suspended');
            $this->guardNotLastAdmin($target, 'suspended');
        }
        $this->users->setSuspended($userId, $suspended);
        if ($suspended) {
            // suspension means "no service will take you": drop every live session now
            $this->sessions->deleteAllForUser($userId);
        }
        $this->logger->info('admin=' . $adminId . ' ' . ($suspended ? 'suspended' : 'unsuspended') . ' user=' . $userId);

        return $this->userById($userId);
    }

    public function adminSetRole(int $userId, string $role, int $adminId): User
    {
        $role = strtolower(trim($role));
        if (!in_array($role, User::ROLES, true)) {
            throw new ValidationException(['role' => 'Unknown role ' . $role . ' — expected one of ' . implode(', ', User::ROLES) . '.']);
        }
        $target = $this->userById($userId);
        // The role column is the legacy mirror of the capability grants, so this is not the way a desk is given
        // or withdrawn — brief §3. It still has to answer to both guards, because a word is what the old
        // screens read: `admin` -> `seeker` on the base account is a demotion, and on the only live admin it is
        // a lockout. An *upgrade* to admin needs neither guard, so it is not refused.
        if ($target->isSystem && $role !== User::SYSTEM_ROLE) {
            $this->guardNotProtectedAccount($target, 'demoted');
        }
        if ($target->role === 'admin' && $role !== 'admin') {
            $this->guardNotLastAdmin($target, 'demoted');
        }
        $this->users->setRole($userId, $role);
        $this->logger->info('admin=' . $adminId . ' set role of user=' . $userId . ' to ' . $role);

        return $this->userById($userId);
    }

    /**
     * Verification is a badge, not a lockout, so unlike suspension this keeps the
     * member's live sessions — they are not being thrown off the platform.
     */
    public function adminSetVerified(int $userId, bool $verified, int $adminId): User
    {
        $target = $this->userById($userId);
        // Only the revocation is refused. Verification is not what protects the platform account — `is_system`
        // is — but an unverified base account cannot sign in at all while CF_REQUIRE_VERIFIED_LOGIN is on, so
        // ticking this box off would build a lockout out of a setting nobody meant as one. Granting it stays
        // open, because the bootstrap leaves the row unverified on purpose and an operator is how a mailbox
        // that would not accept a code gets marked proved.
        if (!$verified) {
            $this->guardNotProtectedAccount($target, 'un-verified');
        }
        $this->users->setVerified($userId, $verified);
        $this->logger->info('admin=' . $adminId . ($verified ? ' verified' : ' revoked verification of') . ' user=' . $userId);

        return $this->userById($userId);
    }

    // -------------------------------------------------- the platform account
    // docs/ops-stage-1-base-account.md §3, §4, §7. One account in the estate is not a member record: it is
    // the login the console falls back on when every administrator has been locked out, and it is the only
    // row the database itself refuses to delete, suspend, demote or strip its flag from
    // (db/migrations/2026-12-20-base-account.sql). Putting that guarantee in Postgres rather than here is the
    // point — a bug in any desk, or in this service, cannot walk it back. What lives in this section is the
    // door the account is born through, and the four rules that door keeps:
    //
    //   - Two secrets, not one. X-Internal-Token (InternalController::guard) AND CF_OPS_BOOTSTRAP_TOKEN. The
    //     first is a service-to-service credential every Node desk already holds, so on its own it would mean
    //     any desk could mint the un-removable account — which is requirement §3's "no self-promotion"
    //     defeated at the front door.
    //   - One call can ever succeed. A second answers 410 whether the first row was made here or by hand,
    //     because findSystem() reads the same unique index the database enforces.
    //   - The mailbox is proved before the account is usable: the row is written *unverified* and a
    //     verify_email code goes out, so a mistyped company address cannot strand the last-resort login in a
    //     mailbox nobody can open. That costs the bootstrapper one extra step, and the step is the point.
    //   - The factor and the printed kit are minted in the same call. An account that can be locked out of
    //     and cannot be recovered from is worse than no account, and 42501 says it cannot be deleted.

    /** The one row the estate cannot lose, or null when the bootstrap has not run yet. */
    public function systemAccount(): ?User
    {
        return $this->users->findSystem();
    }

    /**
     * POST /api/internal/system-account — the bootstrap, and the only supported way this row comes into being.
     *
     * Deliberately *not* reachable from /api/register: public registration writes `is_system => false` and the
     * unique index forbids a second platform account, so the flag can only arrive through a door that two
     * secrets open. It is also not reachable through an INSERT: the trigger's UPDATE branch refuses to set the
     * flag on a row that was born without it, which is what stops an existing administrator from promoting
     * themselves into it (brief §3).
     *
     * Nothing here returns a session, and nothing here logs the password, the codes or the token. The account
     * lands unverified on purpose: whoever ran this has one more thing to prove — that the mailbox opens.
     *
     * @param array<string, mixed> $input email, password, full_name, phone?
     * @return array<string, mixed> the row as a desk sees it, the factor state, and the one-time kit
     */
    public function createSystemAccount(array $input, string $presentedToken): array
    {
        if ($this->users->findSystem() !== null) {
            // Asked before the token, because this answer is true for anybody at all and says nothing they can
            // use: the console has to be able to say "the estate already has its platform account" to a caller
            // whose second secret has simply been removed from the environment after the bootstrap ran. If the
            // token came first, every desk that still holds X-Internal-Token would read a 503 or a 403 and be
            // unable to tell "already set up" from "your configuration is wrong" — which is how a finished
            // deployment ends up being bootstrapped twice by hand.
            //
            // What it does not leak is the address: the 410 body carries no row, and the flag is not secret
            // policy. A wrong token still gets the refusal below and creates nothing either way.
            $this->logger->error('system-account bootstrap refused: a platform account already exists');
            throw new PlatformAccountExistsException();
        }

        $this->guardBootstrapToken($presentedToken);

        $errors = User::validateSystemAccount($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $email = strtolower(trim((string) $input['email']));
        $phone = User::normalizePhone((string) ($input['phone'] ?? ''));
        // Hashed before the transaction rather than inside it: argon2id is the slow part of this call by orders of
        // magnitude and needs no lock, so doing it under an open write transaction would hold every other writer
        // out of `account` while the CPU works. The comment about the scheme belongs to the value, so it moves
        // with it.
        //
        // This is the one place a platform password becomes a digest, and it is the same place every other password
        // becomes one: Argon2id on a build that has it, the scheme passwordScheme() picked otherwise. A separate
        // bootstrap hash would be a second thing to keep current — and the last-resort login is the row that must
        // not be left on a stale scheme.
        $digest = $this->hashPassword((string) $input['password']);
        $fullName = trim((string) $input['full_name']);

        // §4 of docs/ops-stage-1-base-account.md promises one unit, and this is the call that needs it more than
        // any other in the service: a platform row that exists *without* its factor or its kit is a lockout with a
        // 410 on the front door, because the endpoint refuses to run twice and the row cannot be deleted to try
        // again. Only the writes are inside. The mailed code stays outside on purpose — it is a message, not a
        // row, and a code that is queued after the commit is a code that cannot describe an account which does
        // not exist.
        [$user, $mfa, $kit] = $this->db->transaction(function () use ($email, $phone, $digest, $fullName): array {
            $user = $this->users->create([
                'email' => $email,
                'phone' => $phone !== '' ? $phone : null,
                'password_hash' => $digest,
                'full_name' => $fullName,
                'role' => User::SYSTEM_ROLE,
                'is_verified' => false,
                'is_system' => true,
            ]);
            $this->profiles->ensure($user->id);

            // The factor is enrolled before anything is handed back, so there is no window in which the account
            // exists and can be signed into on a password alone. Email is the channel because the mailbox is the
            // thing this call is proving; SMS joins only if a number was supplied and this deployment dials at all.
            $mfa = $this->enableMfa(
                $user,
                'email',
                $phone !== '' && $this->config->bool('CF_MFA_SMS_ENABLED', true),
            );

            return [$user, $mfa, $this->mintRecoveryKit($user->id)];
        });

        $code = $this->queueEmailVerification($user);

        $this->logger->info('platform account bootstrapped user_id=' . $user->id
            . ' kit=' . $kit['kit_id'] . ' recovery_codes=' . count($kit['codes']));

        return [
            'ok' => true,
            'created' => true,
            'user' => $user->toStaffRecord(),
            'mfa' => $mfa,
            // Returned once and stored only as digests: RecoveryCodeRepository has no read that can print them
            // again, so this array is the only copy that will ever exist. Print it, then leave the page.
            'recovery_kit' => [
                'kit_id' => $kit['kit_id'],
                'codes' => array_map([self::class, 'formatRecoveryCode'], $kit['codes']),
                'count' => count($kit['codes']),
                'expires_at' => $kit['expires_at'],
                'warning' => 'These codes are shown once and are not recoverable. Print them and store them'
                    . ' somewhere physical; each one spends itself, and the account cannot be deleted if they'
                    . ' are all gone.',
            ],
            'verification' => [
                'email_pending' => true,
                'entered_at' => $this->verifyPageUrl(),
                // Gated by the same two settings as every other live code in this service, and for the same
                // reason: printing a working confirmation code in a production response answers "is this
                // address real" and hands over a credential in one field.
                'dev_code' => $this->revealsDevCodes() ? $code : null,
            ],
            'next_step' => [
                'action' => 'verify_and_sign_in',
                'instructions' => 'Enter the emailed code at ' . $this->verifyPageUrl() . ', then sign in at'
                    . ' the account service. The first sign-in will ask for a second factor; that is the'
                    . ' enrolment above working.',
            ],
        ];
    }

    /**
     * The second of the two secrets, checked here rather than in the controller so that no other route can
     * reach the bootstrap by calling the service directly.
     *
     * A missing CF_OPS_BOOTSTRAP_TOKEN closes the door instead of leaving it open against an empty expectation
     * — the same rule CF_INTERNAL_SECRET follows, and the reason there is no committed default here either.
     */
    private function guardBootstrapToken(string $presented): void
    {
        $expected = $this->config->string('CF_OPS_BOOTSTRAP_TOKEN', '');
        if ($expected === '') {
            $this->logger->error('system-account bootstrap unavailable: CF_OPS_BOOTSTRAP_TOKEN is not set');
            throw new HttpException(503, 'bootstrap_disabled',
                'The bootstrap door is closed: the account service has no CF_OPS_BOOTSTRAP_TOKEN configured.'
                . ' Set it, then retry. Nothing was created.');
        }
        // A bootstrap token shorter than 32 characters is not a secret, it is a word. Refusing it rather than
        // honouring it is the cheaper of the two failures: this credential mints the one account that cannot
        // be removed, and it is checked by a comparison that never leaks its length.
        if (strlen($expected) < 32) {
            throw new HttpException(503, 'bootstrap_weak',
                'CF_OPS_BOOTSTRAP_TOKEN is set but only ' . strlen($expected) . ' characters long; the bootstrap'
                . ' door needs at least 32. Generate one with `openssl rand -hex 32` and set it again.'
                . ' Nothing was created.');
        }
        if (trim($presented) === '') {
            $this->logger->error('system-account bootstrap refused: no bootstrap token was presented');
            throw HttpException::forbidden(
                'No bootstrap token was presented. Send the X-Ops-Bootstrap-Token header as well as'
                . ' X-Internal-Token.',
                'bootstrap_token_missing',
            );
        }
        if (!hash_equals($expected, $presented)) {
            $this->logger->error('system-account bootstrap refused: the bootstrap token did not match');
            throw HttpException::forbidden('The bootstrap token is wrong.', 'bad_bootstrap_token');
        }
    }

    /**
     * Issues a fresh printed kit: voids whatever is outstanding, so a lost sheet stops being a key, and returns
     * the new codes once. |$voidExisting| is false only for a deployment that wants two sheets live at handover.
     *
     * @return array{kit_id: string, codes: list<string>, voided: int, written: int, expires_at: string|null}
     */
    public function mintRecoveryKit(int $userId, bool $voidExisting = true): array
    {
        $voided = $voidExisting ? $this->recovery->voidAll($userId) : 0;

        $codes = [];
        $digests = [];
        // Duplicates are impossible at 2^64 and fatal if they happen (code_hash is UNIQUE), so no dedupe
        // dance: a collision would surface as an INSERT error rather than as a silently short kit.
        for ($i = 0; $i < RecoveryCodeRepository::KIT_SIZE; $i++) {
            $code = self::newRecoveryCode();
            $codes[] = $code;
            $digests[] = RecoveryCodeRepository::digest($code);
        }

        $kitId = RecoveryCodeRepository::newKitId();
        $validForDays = max(0, $this->config->int('CF_RECOVERY_CODE_VALID_DAYS', 0));
        $written = $this->recovery->mint($userId, $digests, $kitId, $validForDays);
        if ($written !== count($digests)) {
            // Loud, because a short kit is a sheet with blank squares on it: the printed page would promise
            // ten ways back in and the table would hold eight.
            $this->logger->error('recovery kit incomplete user_id=' . $userId . ' kit=' . $kitId
                . ' written=' . $written . ' of ' . count($digests));
        }

        $this->logger->info('recovery kit minted user_id=' . $userId . ' kit=' . $kitId
            . ' codes=' . $written . ' voided=' . $voided);

        return [
            'kit_id' => $kitId,
            'codes' => $codes,
            'voided' => $voided,
            'written' => $written,
            'expires_at' => $validForDays > 0
                ? (new \DateTimeImmutable('now'))->add(new \DateInterval('P' . $validForDays . 'D'))->format('c')
                : null,
        ];
    }

    /**
     * Rotates the platform account's sheet: the old codes stop working, a new one is minted, and both halves
     * happen behind the same secret that minted the first kit.
     *
     * A separate method rather than a flag on the controller, because "who may print new credentials for the
     * un-deletable account" is a rule, and a rule the transport enforces is a rule the next transport forgets.
     *
     * @return array{kit_id: string, codes: list<string>, voided: int, written: int, expires_at: string|null}
     */
    public function rotateRecoveryKit(string $presentedToken): array
    {
        $this->guardBootstrapToken($presentedToken);

        $user = $this->users->findSystem();
        if ($user === null) {
            throw new HttpException(409, 'no_system_account',
                'There is no platform account to rotate a kit for. Run the bootstrap first.');
        }

        return $this->mintRecoveryKit($user->id);
    }

    /**
     * The kit as an operator can safely read it: which sheets exist, how much of each is left, and whether
     * somebody has been spending codes lately. Never a code.
     *
     * @return array<string, mixed>
     */
    public function recoveryKitState(User $user): array
    {
        $kits = $this->recovery->kits($user->id);

        return [
            'user_id' => $user->id,
            'valid' => $this->recovery->countValid($user->id),
            'spent_last_24h' => $this->recovery->countUsedWithin($user->id, 86400),
            'kits' => $kits,
            'exhausted' => $kits !== [] && ($kits[0]['valid'] ?? 0) === 0,
        ];
    }

    /**
     * One recovery code, as it is generated: 16 lowercase hex characters, 64 bits of CSPRNG.
     *
     * Longer than an OTP on purpose. A six-digit code is delivered to a channel the owner already holds and
     * dies in ten minutes, so its guessing budget is paid for by expiry; a recovery code sits in a drawer for a
     * year, so it has to be paid for in length. The alphabet is hex rather than base32 because the sheet is
     * copied by hand and every character of `0123456789abcdef` has one shape, unlike O and 0.
     */
    public static function newRecoveryCode(): string
    {
        return bin2hex(random_bytes(8));
    }

    /** The same code as it is printed: four groups of four, so a hand can copy it without losing a digit. */
    public static function formatRecoveryCode(string $code): string
    {
        $canonical = self::normalizeRecoveryCode($code);

        return $canonical === '' ? $code : implode('-', str_split($canonical, 4));
    }

    /**
     * Accepts either spelling — typed with the dashes or without them — and returns canonical hex, or '' when
     * the string cannot be a recovery code. That '' is what makes the login door safe to extend: a six-digit OTP
     * is never read as one of these, so the path every existing test walks is untouched.
     */
    public static function normalizeRecoveryCode(string $raw): string
    {
        $candidate = strtolower(str_replace([' ', '-', "\t", "\n"], '', trim($raw)));

        return preg_match('/^[0-9a-f]{16}$/', $candidate) === 1 ? $candidate : '';
    }

    /**
     * Turns in one recovery code and completes the sign-in it stands in for.
     *
     * Three things happen, and the order is the design: the spend is a single UPDATE whose WHERE clause carries
     * "still valid, not expired", so two concurrent requests cannot both land; the session is minted only after
     * it returns true; and a wrong code is charged to the account's throttle bucket, because a code nobody can
     * guess is still a door worth not standing at forever.
     *
     * What it deliberately does *not* do is stamp `user_mfa.last_verified_at`. That column is the record that the
     * enrolled channel worked, and a code read out of a drawer is evidence that it did not. The session still
     * carries the factor marker (markStepUp), so the consoles open; the account's own history stays honest.
     *
     * @return array<string, mixed> the same shape verifyMfaChallenge() returns, plus the kit's remaining count
     */
    private function spendRecoveryCode(User $user, string $code, string $userAgent, string $requestHost): array
    {
        $bucket = $this->throttle->accountBucket($user->email);
        $wait = $this->throttle->retryAfter($bucket);
        if ($wait > 0) {
            throw new HttpException(429, 'too_many_attempts', self::CODE_LOCKED_MESSAGE, [
                'retry_after' => $wait,
                'next_step' => ['action' => 'wait', 'retry_after_seconds' => $wait],
            ]);
        }

        if (!$this->recovery->consume($user->id, RecoveryCodeRepository::digest($code))) {
            $window = max(60, $this->config->int('CF_LOGIN_WINDOW_MINUTES', 15) * 60);
            $block = max(1, $this->config->int('CF_LOGIN_BLOCK_MINUTES', 15)) * 60;
            $charge = $this->throttle->registerFailure(
                $bucket,
                $window,
                max(1, $this->config->int('CF_RECOVERY_MAX_ATTEMPTS', 5)),
                $block,
            );
            $left = $charge['retry_after'];
            $this->logger->warn('recovery code rejected user_id=' . $user->id
                . ' attempts=' . $charge['attempts'] . ' blocked=' . ($left > 0 ? 'yes' : 'no'));
            if ($left > 0) {
                throw new HttpException(429, 'too_many_attempts', self::CODE_LOCKED_MESSAGE, [
                    'retry_after' => $left,
                    'next_step' => ['action' => 'wait', 'retry_after_seconds' => $left],
                ]);
            }

            // The same words a wrong OTP gets. "That is not a recovery code" versus "that recovery code is
            // spent" would tell a holder of one dead sheet that the account has a live one.
            throw new HttpException(400, 'invalid_mfa_code', self::CODE_WRONG_MESSAGE);
        }

        $this->throttle->clear($bucket);
        // The emailed challenge this code replaces is spent as well: leaving it open would leave a second,
        // shorter credential sitting in the table for the same sign-in.
        $this->otps->cancelAll($user->id, 'login_2fa');

        [$rawToken, $cookie] = array_values($this->mintSession($user, $userAgent, $requestHost));
        $this->sessions->markStepUp(SessionToken::hash($rawToken));
        $this->users->touchLastLogin($user->id);

        $left = $this->recovery->countValid($user->id);
        // Error rather than info: a recovery code spent is the last-resort door used, and the remaining count is
        // the number somebody needs in front of them before the kit runs out with no way back in.
        $this->logger->error('recovery code spent user_id=' . $user->id . ' codes_left=' . $left);

        // The log line is only evidence after the fact, and nobody reads it at the moment it would matter. Tell a
        // human, on the way out, that the drawer key was used.
        $this->notifyRecoverySpend($user, $left);

        return [
            'user' => $user->toSessionArray(),
            'token' => $rawToken,
            'cookie' => $cookie,
            'recovery' => [
                'code_spent' => true,
                'codes_left' => $left,
                'rotate_kit' => $left === 0,
            ],
        ];
    }

    /**
     * Announces a spent recovery code to the account's own address, and to `CF_RECOVERY_ALERT_EMAIL` as well when
     * the deployment sets one.
     *
     * Two copies rather than one, because the two readers fail differently. The holder of the sheet is the person
     * who can act on it, but for the platform account the scenario the kit exists for is precisely a mailbox nobody
     * can open — so a notice that only ever reaches that mailbox is a control that goes quiet exactly when it is
     * wanted. The alert address is the second pair of eyes, and it is deliberately optional with no committed
     * value: an operator who has not chosen one gets one message, not a bounce and not a silent nothing.
     *
     * Same rule as the password-change notice at `resetPassword()`: the sign-in has already happened, the code is
     * already spent, so a failed delivery is an ERROR line and never an undo. The body carries no link, no token,
     * no code and no digest — a case asserts that — because the message may be read on a phone, and a recovery
     * code is worth nothing to anybody who receives a mail about one.
     */
    private function notifyRecoverySpend(User $user, int $left): void
    {
        $alert = trim($this->config->string('CF_RECOVERY_ALERT_EMAIL', ''));
        $subject = 'A recovery code was used on your AccoFinder account';
        $body = 'A recovery code was used to sign in to the AccoFinder account ' . $user->email . ".\n\n"
            . $left . ' of ' . RecoveryCodeRepository::KIT_SIZE . ' codes on the printed sheet are still live.'
            . " Each one spends itself, and the database holds only digests, so a sheet cannot be read back out.\n\n"
            . 'If this was you: nothing more is needed, though a low count is the moment to rotate the kit from a'
            . ' session you trust and print the new page.\n'
            . 'If this was not you: the printed page is in someone else\'s hands. Change the password, reset the'
            . ' second factor, and rotate the recovery kit. Rotation voids every outstanding code and signs every'
            . ' device out.\n';

        $targets = $alert === '' ? [$user->email] : array_values(array_unique([$user->email, $alert]));
        foreach ($targets as $address) {
            if ($this->mailer->send($address, $subject, $body, [
                'purpose' => 'recovery_code_spent',
                'user_id' => $user->id,
                'codes_left' => $left,
            ])) {
                continue;
            }

            $this->logger->error('recovery-code notice undeliverable user_id=' . $user->id
                . ' copy=' . (strcasecmp($address, $alert) === 0 ? 'alert' : 'account')
                . ' — the code was spent and the sign-in stands; nobody was told by mail');
        }
    }

    /**
     * Refuses an admin write that would break the one account the estate cannot afford to lose.
     *
     * The trigger is the guarantee; this is the *answer*. Without it a console operator sees SQLSTATE 42501
     * echoed as a 500 with no row and no rule named, which is how an operator concludes the console is broken
     * and reaches for raw SQL — the exact path the whole design exists to close.
     */
    private function guardNotProtectedAccount(User $target, string $action): void
    {
        if (!$target->isSystem) {
            return;
        }

        $this->logger->error('refused ' . $action . ' on the platform account user_id=' . $target->id);

        throw new HttpException(403, 'protected_account', 'The platform account cannot be ' . $action
            . '. It is the console\'s last-resort login: the database itself refuses its demotion, suspension'
            . ' and deletion, and this service refuses any change that would lock it out of itself.'
            . ' Its email, password and verification can be updated — what it cannot do is stop being the'
            . ' account nobody may remove.'
            . ' To change what this account can reach, change the permissions it is given, not its existence.');
    }

    /**
     * Refuses the write that would leave the console with nobody able to use it.
     *
     * Counted from `role = 'admin' AND NOT is_suspended AND is_verified` — when this deployment asks for a
     * verified address before it hands out a session — rather than from a caller's claim, and the platform
     * account is inside that count: once the bootstrap has run *and its mailbox has been confirmed* there are at
     * least two live administrators and this guard stops binding ordinary ones, which is the right behaviour —
     * the base account is the reason lockout stopped being fatal. On a deployment that has not run the bootstrap
     * it is the only thing standing between a misclick and an unrecoverable console, which is why it is on by
     * default and why the switch exists at all (a fixture host that wants to demote its single seeded admin can
     * turn it off).
     *
     * The verification arm is not decoration. A bootstrapped base account sits in `PENDING_VERIFICATION` until
     * somebody opens the mailbox, and while it sits there it cannot sign in, so counting it would mean the
     * protection arrived on the day of the bootstrap and the estate was still one misclick from an unopenable
     * console. The row joins the count when it can actually be used.
     */
    private function guardNotLastAdmin(User $target, string $action): void
    {
        if ($target->isSystem || $target->role !== 'admin') {
            return;
        }
        if (!$this->config->bool('CF_GUARD_LAST_ADMIN', true)) {
            return;
        }
        if ($this->users->countAdmins($this->requiresVerifiedLogin()) > 1) {
            return;
        }

        $this->logger->error('refused ' . $action . ' for the last live administrator user_id=' . $target->id);

        // Two different estates reach this line, and they need two different instructions. Before the bootstrap
        // the answer is to run it. After a bootstrap whose confirmation mail was never opened, the platform
        // account already exists, so telling an operator to create it sends them at a door that answers 410 —
        // what they have to do is confirm the mailbox, which takes the two minutes the message below asks for.
        $system = $this->users->findSystem();
        $wayOut = $system !== null && !$system->isVerified
            ? 'The platform account exists but is still PENDING_VERIFICATION, so it cannot sign in yet: confirm'
                . ' its mailbox (user_id ' . $system->id . '), and this refusal goes away.'
            : 'or bootstrap the platform account, which is what this guard is a stopgap for.';

        throw new HttpException(403, 'last_admin', 'This is the only live administrator, so ' . $action
            . ' would leave the console with nobody who can sign in to it. Promote or un-suspend another'
            . ' account first — ' . $wayOut);
    }

    /**
     * POST /api/internal/admin/:user_id {action: 'set_email'} — a controlled address change.
     *
     * Brief §3 asks for "controlled email and password updates" on the protected account, and this is the
     * update rather than a repair: the address moves, and nothing else about the identity does.
     *
     * Two things are deliberately lost and both are the price of the change being real. Verification goes,
     * because `is_verified` is a statement about *this* mailbox and nobody has proved it yet — a flag carried
     * across an address change would let a typo become a verified platform account. And every live session is
     * dropped, because the email is the channel the second factor is sent over: signing someone in at the old
     * address while the recovery path now points elsewhere is a session nobody can re-challenge. A password
     * reset already kills sessions for the same reason, so the pair is consistent rather than novel.
     *
     * The new address is never told "you are now the platform account" — the member simply has a pending code,
     * exactly like a sign-up, so an address typed by mistake gets no information about what it was added to.
     *
     * On the platform account the move needs the bootstrap secret as well as the internal token, and that is the
     * one place where the two secrets are not interchangeable. `email` is the channel the second factor is sent
     * to, so rewriting it re-points the recovery path of the account that cannot be deleted. An operator who can
     * edit users must not be able to do that; an operator who holds the setup credential can, and every session
     * dies while they do it, so the takeover window the change would otherwise open is closed before the new
     * mailbox has even been proved.
     */
    public function adminSetEmail(int $userId, string $email, int $adminId, string $presentedToken = ''): User
    {
        $target = $this->userById($userId);

        // guardBootstrapToken() is the same comparison the bootstrap runs, and it is reached only for this row:
        // an ordinary member's address change is an ordinary admin action, while moving the platform account's
        // re-points the recovery channel of the account that cannot be deleted. Checked here rather than in the
        // controller because this is the layer that knows which row is protected, and a header the controller
        // merely forwards cannot be mistaken for a decision.
        if ($target->isSystem) {
            $this->guardBootstrapToken($presentedToken);
        }

        $email = strtolower(trim($email));
        if (preg_match('/^[^\s@]+@[a-z0-9.\-]+\.[a-z]{2,}$/i', $email) !== 1) {
            throw new ValidationException(['email' => 'Enter a valid email address.']);
        }
        if ($email === strtolower((string) $target->email)) {
            return $target;
        }
        $taken = $this->users->findByEmail($email);
        if ($taken !== null && $taken->id !== $target->id) {
            throw new DuplicateUserException('email');
        }
        if ($target->isSystem) {
            $fixtureLike = User::validateSystemAccount(['email' => $email, 'password' => 'x', 'full_name' => $target->fullName]);
            if (isset($fixtureLike['email'])) {
                throw new ValidationException(['email' => $fixtureLike['email']]);
            }
        }

        $this->users->setEmail($target->id, $email);
        $dropped = $this->sessions->deleteAllForUser($target->id);
        $fresh = $this->users->findById($target->id) ?? $target;
        $this->queueEmailVerification($fresh);

        // No address and no code, because this response is read by a desk rather than by the mailbox's owner,
        // and the log is read by whoever comes after. `sessions=` is the number that proves the change bit.
        $this->logger->info('admin=' . $adminId . ' changed the address of user=' . $target->id
            . ', verification reset, sessions dropped=' . $dropped);

        return $this->userById($target->id);
    }

    /**
     * Staff directory reads (CONTRACTS §4): the filters arrive already normalised and
     * are only ever turned into SQL inside UserRepository.
     *
     * @param array{q?: string, role?: string, capability?: string, verified?: ?bool, suspended?: ?bool} $filters
     * @return list<User>
     */
    public function searchUsers(array $filters, int $limit, int $offset): array
    {
        return $this->users->search($filters, $limit, $offset);
    }

    /** @param array{q?: string, role?: string, capability?: string, verified?: ?bool, suspended?: ?bool} $filters */
    public function countUsers(array $filters): int
    {
        return $this->users->countSearch($filters);
    }

    public function userForStaff(int $userId): ?User
    {
        return $userId > 0 ? $this->users->findById($userId) : null;
    }

    // ---------------------------------------------------------- dev fixtures

    /**
     * Idempotently provisions one shared dev fixture (used by src/Console.php
     * seed-admins, which other teams' services sign in with). Existing rows are
     * never re-hashed — a password someone changed locally survives.
     *
     * @param array<string, mixed> $spec email, password, full_name, role, phone?, city?
     * @return array{user: User, created: bool}
     */
    public function ensureFixture(array $spec): array
    {
        $email = strtolower(User::inputString($spec, 'email'));
        $role = strtolower(User::inputString($spec, 'role')) ?: 'seeker';
        if (!in_array($role, User::ROLES, true)) {
            throw new ValidationException(['role' => 'Unknown role ' . $role . ' — expected one of ' . implode(', ', User::ROLES) . '.']);
        }
        $phone = User::inputString($spec, 'phone');
        $city = User::inputString($spec, 'city');

        $existing = $this->users->findByEmail($email);
        if ($existing !== null) {
            if ($existing->phone === null && $phone !== '') {
                $this->users->setPhone($existing->id, $phone);
            }
            $this->profiles->ensure($existing->id, '', $city);

            return ['user' => $this->users->findById($existing->id) ?? $existing, 'created' => false];
        }

        $user = $this->users->upsertByEmail([
            'email' => $email,
            'phone' => $phone !== '' ? $phone : null,
            'password_hash' => $this->hashPassword(User::inputString($spec, 'password')),
            'full_name' => User::inputString($spec, 'full_name') ?: ucwords($role),
            'role' => $role,
            'is_verified' => true,
        ]);
        $this->profiles->ensure($user->id, '', $city);

        return ['user' => $user, 'created' => true];
    }

    // ------------------------------------------------------------------ cookies

    public function sessionTtlSeconds(): int
    {
        return $this->config->int('CF_SESSION_TTL_DAYS', 14) * 86400;
    }

    /** @return array<string, scalar|null> cf_session cookie spec carrying the raw token */
    public function sessionCookie(string $rawToken, string $requestHost = ''): array
    {
        return $this->cookie($rawToken, $this->sessionTtlSeconds(), $requestHost);
    }

    /** @return array<string, scalar|null> cookie spec that clears cf_session */
    public function expiredCookie(string $requestHost = ''): array
    {
        return $this->cookie('', 0, $requestHost);
    }

    /**
     * CONTRACTS.md §1 attributes: HttpOnly, Path=/, SameSite=Lax, Secure in any non-dev
     * environment, and Domain only where the browser is allowed to keep it.
     *
     * RFC 6265 §5.2.3 discards a cookie whose Domain= is neither the responding host nor
     * one of its ancestors. Attaching `.accofinder.test` to a response served from
     * `acco-account.azurewebsites.net` therefore never enabled shared sign-in: it guaranteed
     * that no session survived anywhere, and every page behind the login read as though
     * nobody had signed in. A host-only cookie is the honest floor — it is kept by the host
     * that minted it, and reaching a second host is carried by a one-time sign-in ticket.
     *
     * @return array<string, scalar|null>
     */
    private function cookie(string $value, int $maxAge, string $requestHost): array
    {
        return Response::cookieSpec(
            $this->config->sessionCookieName(),
            $value,
            $maxAge,
            true,
            $this->config->string('CF_COOKIE_SAMESITE', 'Lax'),
            '/',
            $this->cookieDomainFor($requestHost),
            $this->config->cookieSecure(),
        );
    }

    /**
     * The configured shared domain, but only for a host that may legally store it.
     *
     * RFC 6265 §5.2.3 is necessary but not enough. Browsers special-case the name `localhost`:
     * `Domain=.accofinder.localhost` is narrowed to the issuing host, never shared. Returning it
     * anyway made every caller that asks "will the browser carry this to the next host?" answer
     * yes, so /session-check skipped the handoff ticket and the member landed on the next service
     * signed out. A domain the browser will not share is reported as no domain at all.
     */
    public function cookieDomainFor(string $requestHost): string
    {
        $configured = strtolower(trim($this->config->cookieDomain()));
        $host = strtolower(trim($requestHost));
        $suffix = ltrim($configured, '.');
        $dot = strrpos($suffix, '.');
        $tld = $dot === false ? $suffix : substr($suffix, $dot + 1);
        if ($configured === '' || $host === '' || $suffix === '' || $tld === 'localhost') {
            return '';
        }

        return ($host === $suffix || str_ends_with($host, '.' . $suffix)) ? $configured : '';
    }

    public function sessionCookieName(): string
    {
        return $this->config->sessionCookieName();
    }

    /** Reads the incoming cookie value off a request-like cookie bag. */
    public function incomingToken(array $cookies): ?string
    {
        $value = $cookies[$this->config->sessionCookieName()] ?? null;

        return is_string($value) && $value !== '' ? $value : null;
    }
}
