<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Config;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Logger;
use AccoFinder\Core\Response;
use AccoFinder\Core\SessionToken;
use AccoFinder\Core\ValidationException;
use AccoFinder\Models\User;
use AccoFinder\Repositories\AuthProviderRepository;
use AccoFinder\Repositories\DuplicateUserException;
use AccoFinder\Repositories\OtpRepository;
use AccoFinder\Repositories\PasskeyRepository;
use AccoFinder\Repositories\PasswordResetRepository;
use AccoFinder\Repositories\ProfileRepository;
use AccoFinder\Repositories\SessionRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;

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

    public function __construct(
        private readonly Config $config,
        private readonly UserRepository $users,
        private readonly SessionRepository $sessions,
        private readonly OtpRepository $otps,
        private readonly PasswordResetRepository $resets,
        private readonly ProfileRepository $profiles,
        private readonly AuthProviderRepository $providers,
        private readonly UserMfaRepository $mfa,
        private readonly PasskeyRepository $passkeys,
        private readonly MailerInterface $mailer,
        private readonly SmsInterface $sms,
        private readonly Logger $logger,
    ) {
    }

    // ---------------------------------------------------------------- register

    /**
     * POST /api/register. Creates the account, then hands a code to every channel
     * the user gave us. While CF_AUTO_VERIFY_ON_REGISTER is true (the dev default)
     * the row is born verified so existing flows keep working; flip it to false and
     * the response says verification.required and the account stays locked out of
     * the portals until POST /api/verify succeeds.
     *
     * @param array<string, mixed> $input
     * @return array<string, mixed> user_id, user, and when unverified: verification{required, channels, sent_to, dev_codes}
     */
    public function register(array $input): array
    {
        $errors = User::validateRegistration($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $email = strtolower(User::inputString($input, 'email'));
        $phone = User::inputString($input, 'phone');
        $phone = $phone === '' ? null : $phone;

        if ($this->users->findByEmail($email) !== null) {
            throw new DuplicateUserException('email');
        }
        if ($phone !== null && $this->users->findByPhone($phone) !== null) {
            throw new DuplicateUserException('phone');
        }

        $autoVerified = $this->config->bool('CF_AUTO_VERIFY_ON_REGISTER', true);
        $user = $this->users->create([
            'email' => $email,
            'phone' => $phone,
            'password_hash' => $this->hashPassword((string) $input['password']),
            'full_name' => User::inputString($input, 'full_name'),
            'role' => strtolower(User::inputString($input, 'role')),
            'is_verified' => $autoVerified,
        ]);

        $this->profiles->ensure($user->id);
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
            ];
            if ($this->config->bool('CF_DEV_REVEAL_OTP', true)) {
                // dev only: the console transports print it anyway, this just saves a log dive
                $verification['dev_codes'] = array_filter($channels);
            }
            $payload['verification'] = $verification;
        }

        $this->logger->info('registered user id=' . $user->id . ' role=' . $user->role . ' email=' . $user->email
            . ' verified=' . ($autoVerified ? 'yes' : 'no (otp pending)'));

        return $payload;
    }

    /** bcrypt digest at the configured cost — the only place passwords get hashed. */
    private function hashPassword(string $plain): string
    {
        return password_hash($plain, PASSWORD_BCRYPT, [
            'cost' => $this->config->int('CF_PASSWORD_COST', 10),
        ]);
    }

    /** Creates an 'verify_email' OTP row and hands it to the mailer. Returns the code in dev. */
    private function queueEmailVerification(User $user): string
    {
        $ttl = $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60;
        $code = SessionToken::numericCode(6);
        $this->otps->create($user->id, 'email', 'verify_email', $code, $ttl);
        $this->mailer->send(
            $user->email,
            'Confirm your AccoFinder account',
            'Your AccoFinder confirmation code is ' . $code . ' (valid ' . (int) ($ttl / 60) . ' min).'
            . ' Open ' . $this->verifyPageUrl() . ' and enter it to finish signing up.',
            ['purpose' => 'verify_email', 'user_id' => $user->id],
        );

        return $code;
    }

    /** Creates a 'verify_phone' OTP row and hands it to the SMS transport. Returns the code. */
    private function queuePhoneVerification(User $user): string
    {
        $ttl = $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60;
        $code = SessionToken::numericCode(6);
        $this->otps->create($user->id, 'sms', 'verify_phone', $code, $ttl);
        $this->sms->send(
            (string) $user->phone,
            'AccoFinder phone verification code: ' . $code . ' (valid ' . (int) ($ttl / 60) . ' minutes)',
            ['purpose' => 'verify_phone', 'user_id' => $user->id],
        );

        return $code;
    }

    /** Where a code gets entered. Same origin as the login pages, never a browser-supplied URL. */
    private function verifyPageUrl(): string
    {
        return rtrim($this->config->string('CF_PUBLIC_URL', 'http://account.accofinder.localhost'), '/') . '/verify';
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

    /** @return list<string> */
    private function requiredMfaRoles(): array
    {
        $raw = $this->config->string('CF_MFA_REQUIRED_ROLES', 'landlord');
        $values = array_map('trim', explode(',', $raw));

        return array_values(array_unique(array_filter($values, static fn (string $value): bool => $value !== '')));
    }

    private function requiresMfa(User $user): bool
    {
        $row = $this->mfa->get($user->id);
        if ($row !== null && !empty($row['required_for_roles'])) {
            $requiredRoles = is_array($row['required_for_roles']) ? $row['required_for_roles'] : [];

            return in_array($user->role, $requiredRoles, true) || in_array($user->role, $this->requiredMfaRoles(), true);
        }

        return in_array($user->role, $this->requiredMfaRoles(), true);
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
     * @return array{user: array<string, mixed>, token?: string, cookie?: array<string, scalar|null>, challenge_required?: bool, mfa?: array<string, mixed>}
     */
    public function login(string $email, string $password, string $userAgent = '', string $requestHost = ''): array
    {
        $errors = User::validateLogin(['email' => $email, 'password' => $password]);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $user = $this->users->findByEmail($email);
        $hash = $user?->passwordHash ?? self::TIMING_SAFE_DUMMY_HASH;
        if (!password_verify($password, $hash) || $user === null) {
            $this->logger->warn('failed login for ' . strtolower($email));
            throw new HttpException(401, 'invalid_credentials', 'Email or password is incorrect.');
        }
        if ($user->isSuspended) {
            $this->logger->warn('login blocked, suspended user_id=' . $user->id);
            throw new HttpException(403, 'account_suspended', 'This account has been suspended. Contact AccoFinder support.');
        }
        if ($user->isVerified === false && $this->config->bool('CF_REQUIRE_VERIFIED_LOGIN', false)) {
            $this->logger->warn('login blocked, unverified user_id=' . $user->id);
            throw new HttpException(403, 'account_unverified', 'Confirm your email or phone first.');
        }

        return $this->finalizeAuthenticatedLogin($user, $userAgent, $requestHost, 'password');
    }

    /**
     * Local-account-first social login: a provider row can only attach to an existing
     * local user, never create a provider-only account.
     */
    public function loginWithProvider(string $provider, array $profile, string $userAgent = '', string $requestHost = ''): array
    {
        $provider = strtolower(trim($provider));
        if (!in_array($provider, $this->allowedSocialProviders(), true)) {
            throw new HttpException(422, 'provider_not_allowed', 'This identity provider is not enabled for AccoFinder.');
        }

        $providerUserId = trim((string) ($profile['provider_user_id'] ?? $profile['sub'] ?? ''));
        if ($providerUserId === '') {
            throw new ValidationException(['provider_user_id' => 'Missing provider user id.']);
        }

        $linked = $this->providers->findByProviderUserId($provider, $providerUserId);
        if ($linked !== null) {
            $user = $this->users->findById((int) ($linked['user_id'] ?? 0));
            if ($user === null) {
                throw new HttpException(404, 'local_account_missing', 'The local account for this social sign-in was removed.');
            }

            $this->providers->upsert($user->id, [
                'provider' => $provider,
                'provider_user_id' => $providerUserId,
                'email' => (string) ($profile['email'] ?? ''),
                'email_verified' => (bool) ($profile['email_verified'] ?? false),
                'access_token_enc' => (string) ($profile['access_token_enc'] ?? ''),
                'refresh_token_enc' => (string) ($profile['refresh_token_enc'] ?? ''),
            ]);

            return $this->finalizeAuthenticatedLogin($user, $userAgent, $requestHost, 'social:' . $provider);
        }

        $email = strtolower(trim((string) ($profile['email'] ?? '')));
        if ($email !== '') {
            $user = $this->users->findByEmail($email);
            if ($user !== null) {
                $this->providers->upsert($user->id, [
                    'provider' => $provider,
                    'provider_user_id' => $providerUserId,
                    'email' => $email,
                    'email_verified' => (bool) ($profile['email_verified'] ?? false),
                    'access_token_enc' => (string) ($profile['access_token_enc'] ?? ''),
                    'refresh_token_enc' => (string) ($profile['refresh_token_enc'] ?? ''),
                ]);

                return $this->finalizeAuthenticatedLogin($user, $userAgent, $requestHost, 'social:' . $provider);
            }
        }

        throw new HttpException(409, 'local_account_required', 'Create a local AccoFinder account first, then connect this ' . strtoupper($provider) . ' sign-in to it.');
    }

    /** Issues a one-time code for login verification and sends it via the configured default channel. */
    public function requestMfaChallenge(User $user, ?string $channel = null): array
    {
        $state = $this->mfaState($user);
        $selected = $channel === null ? $state['default_channel'] : strtolower((string) $channel);
        if ($selected !== 'email' && $selected !== 'sms') {
            $selected = $state['default_channel'];
        }
        if ($selected === 'sms' && !$state['backup_sms_enabled'] && !$this->config->bool('CF_MFA_SMS_ENABLED', true)) {
            $selected = 'email';
        }

        return $this->issueLoginMfaChallenge($user, $selected);
    }

    /** Verifies a login_2fa code and then mints the session. */
    public function verifyMfaChallenge(User $user, ?string $code, ?string $channel = null): array
    {
        $code = is_string($code) ? trim($code) : '';
        if (preg_match('/^\d{6}$/', $code) !== 1) {
            throw new ValidationException(['code' => 'Enter the 6-digit code from your email or SMS.']);
        }

        $otp = $this->otps->findActiveMatch($user->id, 'login_2fa', $code);
        if ($otp === null) {
            throw new HttpException(400, 'invalid_mfa_code', 'That verification code is wrong or has expired.');
        }

        $this->otps->consume((int) $otp['id']);
        $this->otps->cancelAll($user->id, 'login_2fa');
        $this->mfa->markVerified($user->id, strtolower((string) ($channel ?? (string) ($otp['channel'] ?? 'email'))));

        [$rawToken, $cookie] = array_values($this->mintSession($user, '', ''));
        $this->users->touchLastLogin($user->id);
        $this->logger->info('mfa verified user_id=' . $user->id . ' channel=' . ($channel ?? (string) ($otp['channel'] ?? 'email')));

        return [
            'user' => $user->toSessionArray(),
            'token' => $rawToken,
            'cookie' => $cookie,
        ];
    }

    /** Sends a login_2fa code using the chosen channel and returns the payload for the client. */
    private function issueLoginMfaChallenge(User $user, string $channel): array
    {
        $ttl = $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60;
        $chosen = in_array($channel, ['email', 'sms'], true) ? $channel : 'email';
        $code = SessionToken::numericCode(6);
        $this->otps->create($user->id, $chosen, 'login_2fa', $code, $ttl);

        if ($chosen === 'sms') {
            $this->sms->send(
                (string) $user->phone,
                'AccoFinder verification code: ' . $code . ' (valid ' . (int) ($ttl / 60) . ' minutes)',
                ['purpose' => 'login_2fa', 'user_id' => $user->id],
            );
        } else {
            $this->mailer->send(
                $user->email,
                'Your AccoFinder sign-in code',
                'Your sign-in code is ' . $code . '. It is valid for ' . (int) ($ttl / 60) . ' minutes.',
                ['purpose' => 'login_2fa', 'user_id' => $user->id],
            );
        }

        $payload = ['channel' => $chosen, 'expires_in' => $ttl];
        if ($this->config->bool('CF_DEV_REVEAL_OTP', true)) {
            $payload['dev_code'] = $code;
        }

        return $payload;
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
        if ($user->isVerified === false && $this->config->bool('CF_REQUIRE_VERIFIED_LOGIN', false)) {
            $this->logger->warn('login blocked, unverified user_id=' . $user->id . ' method=' . $authMethod);
            throw new HttpException(403, 'account_unverified', 'Confirm your email or phone first.');
        }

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

    /** Enables MFA for the user and stores their preferred/default channel. */
    public function enableMfa(User $user, ?string $channel = null, bool $backupSms = false): array
    {
        $state = $this->mfaState($user);
        $defaultChannel = strtolower((string) ($channel ?? $state['default_channel']));
        if (!in_array($defaultChannel, ['email', 'sms'], true)) {
            $defaultChannel = 'email';
        }

        $this->mfa->upsert($user->id, [
            'is_enabled' => true,
            'required_for_roles' => array_values(array_unique(array_merge($this->requiredMfaRoles(), $user->hasRole('landlord') ? ['landlord'] : [], $state['required'] ? [$user->role] : []))),
            'default_channel' => $defaultChannel,
            'backup_sms_enabled' => $backupSms || $this->config->bool('CF_MFA_SMS_ENABLED', true),
            'last_verified_at' => null,
        ]);

        return $this->mfaState($user);
    }

    /** Registers a passkey bound to a local account. */
    public function registerPasskey(User $user, string $credentialId, string $publicKey, string $rpId = '', array $transports = []): array
    {
        if ($this->config->bool('CF_PASSKEYS_ENABLED', true) === false) {
            throw new HttpException(403, 'passkeys_disabled', 'Passkeys are not enabled for this deployment.');
        }
        if (trim($credentialId) === '' || trim($publicKey) === '') {
            throw new ValidationException(['credential_id' => 'A passkey credential must include an id and a public key.']);
        }

        return $this->passkeys->add($user->id, trim($credentialId), trim($publicKey), trim($rpId), $transports);
    }

    /**
     * Verifies a registered passkey and establishes the session for that local account.
     * This keeps passkeys tied to a real local user instead of creating provider-only identities.
     */
    public function verifyPasskeyLogin(string $credentialId, string $publicKey = '', string $userAgent = '', string $requestHost = ''): array
    {
        if ($this->config->bool('CF_PASSKEYS_ENABLED', true) === false) {
            throw new HttpException(403, 'passkeys_disabled', 'Passkeys are not enabled for this deployment.');
        }

        $credentialId = trim($credentialId);
        if ($credentialId === '') {
            throw new ValidationException(['credential_id' => 'A passkey credential id is required.']);
        }

        $row = $this->passkeys->findByCredentialId($credentialId);
        if ($row === null) {
            throw new HttpException(401, 'passkey_not_found', 'This passkey is not registered for any local account.');
        }

        $user = $this->users->findById((int) ($row['user_id'] ?? 0));
        if ($user === null) {
            throw new HttpException(404, 'local_account_missing', 'The local account for this passkey is no longer available.');
        }

        $storedKey = trim((string) ($row['public_key'] ?? ''));
        if ($storedKey !== '' && trim($publicKey) !== '' && $storedKey !== trim($publicKey)) {
            throw new HttpException(401, 'passkey_mismatch', 'This passkey does not match the registered device key.');
        }

        return $this->finalizeAuthenticatedLogin($user, $userAgent, $requestHost, 'passkey');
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
     * @return array{token: string, cookie: array<string, scalar|null>}
     */
    private function mintSession(User $user, string $userAgent = '', string $requestHost = ''): array
    {
        $rawToken = SessionToken::generate();
        $ttlSeconds = $this->sessionTtlSeconds();
        $this->sessions->create(
            SessionToken::hash($rawToken),
            $user->id,
            $this->sessions->newExpiry((int) ceil($ttlSeconds / 86400)),
            $userAgent,
        );

        return [
            'token' => $rawToken,
            'cookie' => $this->sessionCookie($rawToken, $requestHost),
        ];
    }

    /** POST /api/logout — hard-invalidate the incoming session row. */
    public function logout(?string $rawToken, string $requestHost = ''): array
    {
        $deleted = $this->sessions->deleteByToken($rawToken);
        $this->logger->info('logout session_removed=' . ($deleted ? 'yes' : 'no'));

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

        $window = $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60);
        $max = $this->config->int('CF_OTP_MAX_PER_WINDOW', 3);
        if ($this->otps->countRecent($user->id, 'verify_phone', $window) >= $max) {
            throw new HttpException(429, 'too_many_codes', 'Too many codes requested — try again in a minute.');
        }

        $ttl = $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60;
        $code = SessionToken::numericCode(6);
        $this->otps->create($user->id, 'sms', 'verify_phone', $code, $ttl);
        $this->sms->send(
            $user->phone,
            'AccoFinder verification code: ' . $code . ' (valid ' . (int) ($ttl / 60) . ' minutes)',
            ['purpose' => 'verify_phone', 'user_id' => $user->id],
        );

        $payload = ['ok' => true, 'channel' => 'sms', 'expires_in' => $ttl];
        if ($this->config->bool('CF_DEV_REVEAL_OTP', true)) {
            $payload['dev_code'] = $code;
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
        if (preg_match('/^\d{6}$/', $code) !== 1) {
            throw new ValidationException(['code' => 'Enter the 6-digit code from the SMS.']);
        }

        $otp = $this->otps->findActiveMatch($user->id, 'verify_phone', $code);
        if ($otp === null) {
            $this->logger->warn('otp-verify failed user_id=' . $user->id);
            throw new HttpException(400, 'invalid_code', 'That code is wrong or has expired.');
        }

        $this->otps->consume((int) $otp['id']);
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
        $ttl = $this->config->int('CF_OTP_TTL_MINUTES', 10) * 60;
        $code = SessionToken::numericCode(6);
        $this->otps->create($user->id, 'email', 'verify_email', $code, $ttl);
        $this->mailer->send(
            $user->email,
            'Your AccoFinder code',
            'Code ' . $code,
            ['purpose' => 'verify_email', 'user_id' => $user->id],
        );

        return ['ok' => true, 'channel' => 'email', 'expires_in' => $ttl];
    }

    // -------------------------------------------- registration verification (2FA)
    // CONTRACTS §2: a new account proves it owns an email (and, when given, a phone)
    // before any portal will serve it. These two calls run WITHOUT a session — the
    // session is what confirming the code buys you.

    /**
     * POST /api/verify/resend {email, channel}. Resends a code on one channel.
     * A unknown email is answered exactly like a known one, so this cannot be used
     * to probe who has an account.
     *
     * @return array<string, mixed>
     */
    public function requestVerification(string $email, string $channel = 'email'): array
    {
        $user = $this->users->findByEmail(strtolower(trim($email)));
        $payload = ['ok' => true, 'channel' => $channel];
        if ($user === null) {
            return $payload;
        }

        $purpose = $channel === 'sms' ? 'verify_phone' : 'verify_email';
        $window = $this->config->int('CF_OTP_RESEND_WINDOW_SECONDS', 60);
        if ($this->otps->countRecent($user->id, $purpose, $window) >= $this->config->int('CF_OTP_MAX_PER_WINDOW', 3)) {
            throw new HttpException(429, 'too_many_codes', 'Too many codes requested — try again in a minute.');
        }

        if ($purpose === 'verify_phone') {
            if ($user->phone === null || $user->phone === '') {
                throw new HttpException(422, 'phone_missing', 'Add a phone number to your account first.');
            }
            $code = $this->queuePhoneVerification($user);
        } else {
            $code = $this->queueEmailVerification($user);
        }

        if ($this->config->bool('CF_DEV_REVEAL_OTP', true)) {
            $payload['dev_codes'] = [$channel => $code];
        }

        return $payload;
    }

    /**
     * POST /api/verify {email, code} → 200 {user} + cf_session.
     * Consumes the matching OTP, marks the account verified and logs the user in,
     * so the browser lands on its role portal exactly as after a password login.
     *
     * @return array<string, mixed>
     */
    public function confirmVerification(string $email, ?string $code, string $userAgent = '', string $requestHost = ''): array
    {
        $user = $this->users->findByEmail(strtolower(trim($email)));
        $code = is_string($code) ? trim($code) : '';
        if (preg_match('/^\d{6}$/', $code) !== 1) {
            throw new ValidationException(['code' => 'Enter the 6-digit code we sent you.']);
        }

        $emailOtp = $user === null ? null : $this->otps->findActiveMatch($user->id, 'verify_email', $code);
        $phoneOtp = $emailOtp === null && $user !== null
            ? $this->otps->findActiveMatch($user->id, 'verify_phone', $code)
            : null;
        $hit = $emailOtp ?? $phoneOtp;
        if ($user === null || $hit === null) {
            // one generic failure: wrong code and unknown account must be indistinguishable
            throw new HttpException(400, 'invalid_code', 'That code is wrong or has expired.');
        }

        $purpose = $emailOtp !== null ? 'verify_email' : 'verify_phone';

        $this->otps->consume((int) $hit['id']);
        $this->otps->cancelAll($user->id, $purpose);
        if (!$user->isVerified) {
            $this->users->setVerified($user->id, true);
        }
        $this->profiles->ensure($user->id);
        $this->profiles->putPreference($user->id, $purpose . '_verified_at', (new \DateTimeImmutable('now'))->format('c'));

        $fresh = $this->users->findById($user->id) ?? $user;
        $session = $this->mintSession($fresh, $userAgent, $requestHost);
        $this->users->touchLastLogin($fresh->id);
        $this->logger->info('verification confirmed user_id=' . $fresh->id . ' via=' . $purpose);

        return [
            'ok' => true,
            'user' => $fresh->toSessionArray(),
            'verified_via' => $purpose,
            'token' => $session['token'],
            'cookie' => $session['cookie'],
        ];
    }

    // ------------------------------------------------------------ password reset
    // CONTRACTS §2 §5: forgot-password always answers the same, the link is a
    // single-use 60-minute token stored only as a hash, and using it logs the user
    // out everywhere.

    /**
     * POST /api/password/forgot {email}. Returns the same shape whether or not the
     * address exists; the only difference is the dev-only link, which is gated
     * behind CF_DEV_REVEAL_OTP precisely because it would leak existence.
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

        $ttl = $this->config->int('CF_RESET_TTL_MINUTES', 60) * 60;
        $token = bin2hex(random_bytes(32));
        $this->resets->create(hash('sha256', $token), $user->id, $ttl, $ip);

        $link = rtrim($this->config->string('CF_PUBLIC_URL', 'http://account.accofinder.localhost'), '/')
            . '/reset?token=' . $token;
        $this->mailer->send(
            $user->email,
            'Reset your AccoFinder password',
            'Open ' . $link . ' to choose a new password. The link works once and expires in '
                . (int) ($ttl / 60) . ' minutes. If you did not ask for this, ignore it — your password stays as it is.',
            ['purpose' => 'reset_password', 'user_id' => $user->id],
        );
        $this->logger->info('password reset link issued user_id=' . $user->id);

        if ($this->config->bool('CF_DEV_REVEAL_OTP', true)) {
            $payload['dev_link'] = $link;
        }

        return $payload;
    }

    /**
     * POST /api/password/reset {token, password, password_confirm}.
     * Consumes the token, sets the new password and revokes every session, so a
     * reset is also the escape hatch when someone else is signed in.
     *
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function resetPassword(array $input): array
    {
        $errors = User::validateNewPassword($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $token = trim((string) ($input['token'] ?? ''));
        $row = $token === '' ? null : $this->resets->findValid(hash('sha256', $token));
        if ($row === null) {
            throw new HttpException(400, 'invalid_reset_link', 'That reset link is not valid — it may already be used or expired.');
        }

        $userId = (int) $row['user_id'];
        $this->users->updatePasswordHash($userId, $this->hashPassword((string) $input['password']));
        $this->resets->markUsed((string) $row['token_hash']);
        $this->resets->cancelAllForUser($userId);
        $revoked = $this->sessions->deleteAllForUser($userId);

        $this->logger->info('password reset completed user_id=' . $userId . ' sessions_revoked=' . $revoked);

        return ['ok' => true, 'sessions_revoked' => (int) $revoked];
    }

    // ------------------------------------------------------- staff management
    // CONTRACTS §4 POST /api/internal/admin/:user_id — identity rows may only be
    // written by this service; the staff service calls in and keeps its own audit log.

    public function adminSetSuspended(int $userId, bool $suspended, int $adminId): User
    {
        $this->userById($userId);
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
        $this->userById($userId);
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
        $this->userById($userId);
        $this->users->setVerified($userId, $verified);
        $this->logger->info('admin=' . $adminId . ($verified ? ' verified' : ' revoked verification of') . ' user=' . $userId);

        return $this->userById($userId);
    }

    /**
     * Staff directory reads (CONTRACTS §4): the filters arrive already normalised and
     * are only ever turned into SQL inside UserRepository.
     *
     * @param array{q?: string, role?: string, verified?: ?bool, suspended?: ?bool} $filters
     * @return list<User>
     */
    public function searchUsers(array $filters, int $limit, int $offset): array
    {
        return $this->users->search($filters, $limit, $offset);
    }

    /** @param array{q?: string, role?: string, verified?: ?bool, suspended?: ?bool} $filters */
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
            'password_hash' => password_hash(
                User::inputString($spec, 'password'),
                PASSWORD_BCRYPT,
                ['cost' => $this->config->int('CF_PASSWORD_COST', 10)],
            ),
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
     * CONTRACTS.md §1 attributes: HttpOnly, Path=/, SameSite=Lax,
     * Domain=.accofinder.localhost, Secure in any non-dev environment. The Domain
     * attribute must be attached even
     * when the request arrives as a bare hostname — the gateway forwards
     * Host without a port, and omitting Domain there would pin the cookie to
     * one subdomain and silently kill SSO. It is dropped only when the config
     * sets no cookie domain (single-host deployments).
     *
     * @return array<string, scalar|null>
     */
    private function cookie(string $value, int $maxAge, string $requestHost): array
    {
        $domain = $this->config->cookieDomain();

        return Response::cookieSpec(
            $this->config->sessionCookieName(),
            $value,
            $maxAge,
            true,
            $this->config->string('CF_COOKIE_SAMESITE', 'Lax'),
            '/',
            $domain,
            $this->config->cookieSecure(),
        );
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
