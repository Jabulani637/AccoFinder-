<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Core\ValidationException;
use AccoFinder\Models\User;
use AccoFinder\Services\AuthService;

/**
 * Service-to-service API (CONTRACTS.md §1 + §4): other AccoFinder services call
 * these with X-Internal-Token. No cookies, no CSRF header — machine callers are
 * authenticated by the shared secret; that is also why App's state-change guard
 * exempts /api/internal/*.
 *
 *   GET  /api/session/validate
 *   POST /api/internal/session/exchange  spends a sign-in handoff for a session on the caller's host
 *   GET  /api/internal/users            §4 staff directory
 *   GET  /api/internal/users/:user_id   §4 staff directory, one record
 *   POST /api/internal/admin/:user_id   §4 suspend|unsuspend|set_role|set_verified
 */
final class InternalController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly Config $config,
    ) {
    }

    /** GET /api/session/validate → {user} | 401 unauthenticated (§1). */
    public function validateSession(Request $request): Response
    {
        $this->guard($request);

        $token = $request->header('x-session-token') ?? $request->cookie($this->config->sessionCookieName());
        $user = $this->auth->authenticate($token);
        if ($user === null) {
            return Response::error('unauthenticated', 'No valid session for this token.', 401);
        }

        return Response::json(['user' => $user->toSessionArray()]);
    }

    /**
     * POST /api/internal/session/exchange {ticket, audience} → {token, expires_in, user}
     *
     * Spends a sign-in handoff on behalf of the service the member was redirected to. That
     * service puts the returned token in a cookie on ITS OWN host, which is the only way two
     * apps on separate public suffixes (acco-account + acco-web on .azurewebsites.net) can each
     * hold the session: RFC 6265 §5.2.3 forbids a Domain= that either of them could share.
     *
     * The token is a fresh session credential, so this response travels the internal channel only
     * (X-Internal-Token, TLS between the apps) and the ticket that paid for it is burned by the
     * same call — a second exchange for the same ticket answers 401 and mints nothing.
     */
    public function exchangeSession(Request $request): Response
    {
        $this->guard($request);

        $audience = strtolower(trim((string) $request->stringInput('audience')));
        if ($audience === '' || !preg_match('/^[a-z0-9.\-]+$/', $audience)) {
            throw new ValidationException(['audience' => 'The host the ticket was minted for is required.']);
        }

        $result = $this->auth->redeemHandoffTicket(
            (string) $request->stringInput('ticket'),
            $audience,
            (string) $request->stringInput('user_agent'),
        );
        if ($result === null) {
            return Response::error(
                'invalid_handoff_ticket',
                'This sign-in handoff is unknown, already used, expired, or minted for another host.',
                401,
            );
        }

        return Response::json([
            'token' => $result['token'],
            'expires_in' => $result['expires_in'],
            'user' => $result['user']->toSessionArray(),
        ]);
    }

    /**
     * GET /api/internal/users?q=&role=&verified=&suspended=&page=&per_page=
     * → {users, total, page, per_page} (CONTRACTS §4 staff management).
     */
    public function users(Request $request): Response
    {
        $this->guard($request);

        $perPage = min(max((int) ($request->input('per_page', 25) ?: 25), 1), 100);
        $page = max((int) ($request->input('page', 1) ?: 1), 1);
        $filters = [
            'q' => (string) $request->input('q', ''),
            'role' => (string) $request->input('role', ''),
            'verified' => self::tribool($request->input('verified', '')),
            'suspended' => self::tribool($request->input('suspended', '')),
        ];

        return Response::json([
            'users' => array_map(
                static fn (User $user): array => $user->toStaffRecord(),
                $this->auth->searchUsers($filters, $perPage, ($page - 1) * $perPage),
            ),
            'total' => $this->auth->countUsers($filters),
            'page' => $page,
            'per_page' => $perPage,
        ]);
    }

    /** GET /api/internal/users/:user_id → {user} · 404 (§4 staff management). */
    public function user(Request $request): Response
    {
        $this->guard($request);

        $user = $this->auth->userForStaff((int) (string) $request->param('user_id', '0'));
        if ($user === null) {
            throw HttpException::notFound('No such user.');
        }

        return Response::json(['user' => $user->toStaffRecord()]);
    }

    /** POST /api/internal/admin/:user_id {action, role?, admin_id, reason} → {ok, user} (§4). */
    public function admin(Request $request): Response
    {
        $this->guard($request);

        $userId = (int) (string) $request->param('user_id', '0');
        if ($userId <= 0) {
            throw new HttpException(400, 'bad_user_id', 'User ids are positive integers.');
        }
        $adminId = (int) $request->input('admin_id', 0);
        $action = strtolower(trim((string) $request->input('action', '')));

        $user = match ($action) {
            'suspend' => $this->auth->adminSetSuspended($userId, true, $adminId),
            'unsuspend' => $this->auth->adminSetSuspended($userId, false, $adminId),
            'set_role' => $this->auth->adminSetRole($userId, (string) $request->input('role', ''), $adminId),
            'set_verified' => $this->auth->adminSetVerified($userId, self::isTrue($request->input('verified', true)), $adminId),
            default => throw new HttpException(422, 'bad_action', 'action must be suspend|unsuspend|set_role|set_verified.'),
        };

        return Response::json(['ok' => true, 'user' => $user->toStaffRecord()]);
    }

    /** '' / absent / 'all' means "do not filter on this flag"; anything else is a real boolean. */
    private static function tribool(mixed $value): ?bool
    {
        if ($value === null || $value === '' || $value === 'all') {
            return null;
        }

        return self::isTrue($value);
    }

    private static function isTrue(mixed $value): bool
    {
        return $value === true || (is_string($value) && in_array(strtolower(trim($value)), ['1', 'true', 'yes', 'y'], true));
    }

    private function guard(Request $request): void
    {
        $given = (string) ($request->header('x-internal-token') ?? '');
        $expected = $this->config->string('CF_INTERNAL_SECRET', 'acco-dev-secret-2026');
        // The default is printed in this repository, so outside development it can only
        // mean the setting was never provided. Empty makes the check below refuse.
        if (!$this->config->isDev() && $expected === 'acco-dev-secret-2026') {
            $expected = '';
        }
        if ($expected === '' || !hash_equals($expected, $given)) {
            throw HttpException::forbidden('Missing or wrong X-Internal-Token.', 'bad_internal_token');
        }
    }
}
