<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Models\User;
use AccoFinder\Services\AuthService;

/**
 * JSON API of the identity service (CONTRACTS.md §4 "services/account").
 * Thin: read the request, call AuthService, shape the JSON. No SQL, no rules.
 */
final class AuthController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly Config $config,
    ) {
    }

    /**
     * POST /api/register → 201 {user_id} (+ verification when 2FA is enforced)
     *
     * The address travels because the sign-up door is anonymous and expensive: AuthService counts
     * created accounts per source address and refuses the burst (`CF_SIGNUP_IP_MAX`). `Request::clientIp()`
     * is the hardened reader — it believes `X-Forwarded-For` only when the peer is a proxy, so a script
     * cannot rotate that header to open a fresh bucket per attempt.
     */
    public function register(Request $request): Response
    {
        $result = $this->auth->register($request->all(), $request->clientIp());
        $payload = ['user_id' => $result['user_id']];
        if (isset($result['verification'])) {
            $payload['verification'] = $result['verification'];
        }

        return Response::json($payload, 201);
    }

    /** POST /api/login {email, password} → 200 {user} + Set-Cookie cf_session or 200 {challenge_required} */
    public function login(Request $request): Response
    {
        $password = $request->input('password', '');

        $result = $this->auth->login(
            $request->stringInput('email'),
            is_string($password) ? $password : '',
            $request->userAgent(),
            $request->host(),
            $request->clientIp(),
        );

        if (isset($result['challenge_required']) && $result['challenge_required'] === true) {
            return Response::json($result);
        }

        return Response::json(['user' => $result['user']])->withCookie($result['cookie']);
    }

    /** POST /api/auth/provider/login {provider, provider_user_id, email?, email_verified?, access_token_enc?, refresh_token_enc?} */
    public function providerLogin(Request $request): Response
    {
        $result = $this->auth->loginWithProvider(
            (string) ($request->input('provider') ?? ''),
            $request->all(),
            $request->userAgent(),
            $request->host(),
        );

        if (isset($result['challenge_required']) && $result['challenge_required'] === true) {
            return Response::json($result);
        }

        return Response::json(['user' => $result['user']])->withCookie($result['cookie']);
    }

    /** POST /api/auth/provider/link {provider, provider_user_id, email?, email_verified?, access_token_enc?, refresh_token_enc?} */
    public function linkProvider(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in first to link a social account.');
        }

        return Response::json($this->auth->linkSocialProvider($user, (string) ($request->input('provider') ?? ''), $request->all()));
    }

    /** GET /api/auth/providers → list linked social accounts */
    public function providers(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in first.');
        }

        return Response::json(['providers' => $this->auth->listSocialProviders($user)]);
    }

    /** POST /api/mfa/request {channel?, challenge?} → {channel, expires_in[, challenge][, dev_code]} */
    public function mfaRequest(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user !== null) {
            return Response::json($this->auth->requestMfaChallenge($user, $request->stringInput('channel')));
        }

        // A challenged sign-in has no session to authenticate with, so it carries
        // the handle /api/login gave it. Without either, there is nothing to ask for.
        $handle = $request->stringInput('challenge');
        if ($handle === '') {
            throw HttpException::unauthenticated('Sign in first to continue with MFA.');
        }

        return Response::json($this->auth->requestMfaChallengeByHandle($handle, $request->stringInput('channel')));
    }

    /** POST /api/mfa/verify {code, channel?, challenge?} → {user} + Set-Cookie cf_session */
    public function mfaVerify(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            $handle = $request->stringInput('challenge');
            if ($handle === '') {
                throw HttpException::unauthenticated('Sign in first to finish MFA.');
            }

            $result = $this->auth->verifyMfaChallengeByHandle(
                $handle,
                $request->input('code'),
                $request->stringInput('channel'),
                $request->userAgent(),
                $request->host(),
            );

            return Response::json(['user' => $result['user']])->withCookie($result['cookie']);
        }

        $result = $this->auth->verifyMfaChallenge(
            $user,
            $request->input('code'),
            $request->stringInput('channel'),
            $request->userAgent(),
            $request->host(),
        );

        return Response::json(['user' => $result['user']])->withCookie($result['cookie']);
    }

    /**
     * POST /api/mfa/step-up/request {channel?} → {channel, expires_in[, dev_code]}
     *
     * The code that opens the Host Portal's protected pages. Session-only by construction: a step-up is what an
     * already-signed-in member owes, so unlike /api/mfa/request there is no `challenge` form of it and no
     * anonymous door. Nothing about which desk is being unlocked is read from the body — the account's grants say
     * that, and AuthService::stepUpState() is where the answer comes from.
     */
    public function stepUpRequest(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in first to confirm this step.');
        }

        return Response::json($this->auth->requestStepUp($user, $request->stringInput('channel')));
    }

    /** POST /api/mfa/step-up {code, channel?} → {user, step_up} */
    public function stepUpConfirm(Request $request): Response
    {
        return Response::json($this->auth->confirmStepUp(
            $this->token($request),
            $request->input('code'),
            $request->stringInput('channel'),
        ));
    }

    /** POST /api/passkeys/register {credential_id, public_key, rp_id?, transports?} */
    public function passkeyRegister(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in first to register a passkey.');
        }

        return Response::json($this->auth->registerPasskey(
            $user,
            (string) ($request->input('credential_id') ?? ''),
            (string) ($request->input('public_key') ?? ''),
            (string) ($request->input('rp_id') ?? ''),
            is_array($request->input('transports')) ? array_values($request->input('transports')) : [],
        ));
    }

    /** POST /api/passkeys/verify {credential_id, public_key?} → {user} + Set-Cookie cf_session */
    public function passkeyVerify(Request $request): Response
    {
        $result = $this->auth->verifyPasskeyLogin(
            (string) ($request->input('credential_id') ?? ''),
            (string) ($request->input('public_key') ?? ''),
            $request->userAgent(),
            $request->host(),
        );

        if (isset($result['challenge_required']) && $result['challenge_required'] === true) {
            return Response::json($result);
        }

        return Response::json(['user' => $result['user']])->withCookie($result['cookie']);
    }

    /** GET /api/passkeys → list passkeys for the current user */
    public function passkeys(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            throw HttpException::unauthenticated('Sign in first.');
        }

        return Response::json(['passkeys' => $this->auth->listPasskeys($user)]);
    }

    /** POST /api/logout → 200 {ok} + expired cf_session */
    public function logout(Request $request): Response
    {
        $result = $this->auth->logout($this->token($request), $request->host());

        return Response::json(['ok' => true, 'revoked' => $result['revoked']])->withCookie($result['cookie']);
    }

    /** GET /api/me → 200 {user} | 401 {"error":{"code":"unauthenticated"}} */
    public function me(Request $request): Response
    {
        $user = $this->userOrNull($request);
        if ($user === null) {
            return Response::error('unauthenticated', 'No valid cf_session cookie.', 401);
        }

        return Response::json(['user' => $user->toSessionArray()]);
    }

    /** POST /api/phone/otp-request {user_id?} → {ok, channel, expires_in[, dev_code]} */
    public function otpRequest(Request $request): Response
    {
        return Response::json($this->auth->requestPhoneOtp($this->subject($request)));
    }

    /** POST /api/phone/otp-verify {code, user_id?} → {ok, user} */
    public function otpVerify(Request $request): Response
    {
        $code = $request->input('code', '');

        return Response::json($this->auth->verifyPhoneOtp($this->subject($request), is_string($code) ? $code : ''));
    }

    /** POST /api/verify/resend {email, channel?} → {ok, channel[, dev_codes]} */
    public function verifyRequest(Request $request): Response
    {
        return Response::json($this->auth->requestVerification(
            $request->stringInput('email'),
            $request->stringInput('channel', 'email') ?: 'email',
        ));
    }

    /** POST /api/verify {email, code} → 200 {user} + Set-Cookie cf_session (or an MFA challenge) */
    public function verifyConfirm(Request $request): Response
    {
        $result = $this->auth->confirmVerification(
            $request->stringInput('email'),
            $request->input('code'),
            $request->userAgent(),
            $request->host(),
        );
        $cookie = $result['cookie'] ?? null;
        unset($result['cookie']);

        $response = Response::json($result);

        return is_array($cookie) ? $response->withCookie($cookie) : $response;
    }

    /** POST /api/password/forgot {email} → {ok} (same answer whether or not the address exists) */
    public function passwordForgot(Request $request): Response
    {
        return Response::json($this->auth->forgotPassword(
            $request->stringInput('email'),
            $request->clientIp(),
        ));
    }

    /** POST /api/password/reset {token, password, password_confirm} → {ok, sessions_revoked} */
    public function passwordReset(Request $request): Response
    {
        return Response::json($this->auth->resetPassword($request->all()));
    }

    private function token(Request $request): ?string
    {
        return $request->cookie($this->config->sessionCookieName());
    }

    private function userOrNull(Request $request): ?User
    {
        return $this->auth->authenticate($this->token($request));
    }

    /**
     * Which user a phone-OTP call acts on: the signed-in one, and only that one.
     *
     * This used to fall back to a body-supplied user_id when nobody was logged in. That
     * was an open door: an anonymous caller could name any account, have six digits
     * texted to its phone number, spend them here, and walk out with that account
     * marked verified. Nothing needed it either - the dev page calls these routes with a
     * session, and a member who has no session yet resumes through /api/verify/resend,
     * which is addressed by email, sends to the address on the account, and mints no
     * session until the code is entered.
     */
    private function subject(Request $request): User
    {
        $sessionUser = $this->userOrNull($request);
        if ($sessionUser === null) {
            throw HttpException::unauthenticated('Sign in first.');
        }

        $bodyUserId = $request->input('user_id');
        $explicitId = is_numeric($bodyUserId) ? (int) $bodyUserId : null;
        if ($explicitId !== null && $explicitId !== $sessionUser->id) {
            throw HttpException::forbidden('You can only request codes for your own account.', 'not_your_account');
        }

        // the §1 projection has no phone column — OTP needs the real row
        return $this->auth->refresh($sessionUser);
    }
}
