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
use AccoFinder\Services\RoleApplicationService;

/**
 * Service-to-service API (CONTRACTS.md §1 + §4): other AccoFinder services call
 * these with X-Internal-Token. No cookies, no CSRF header — machine callers are
 * authenticated by the shared secret; that is also why App's state-change guard
 * exempts /api/internal/*.
 *
 *   GET  /api/session/validate
 *   POST /api/internal/session/exchange  spends a sign-in handoff for a session on the caller's host
 *   GET  /api/internal/session/step-up   brief §4: has this session answered the host second factor lately?
 *   GET  /api/internal/users            §4 staff directory
 *   GET  /api/internal/users/:user_id   §4 staff directory, one record
 *   POST /api/internal/admin/:user_id   §4 suspend|unsuspend|set_role|set_verified|set_email
 *   POST /api/internal/system-account   Stage 1: mint the platform account (two secrets)
 *   GET  /api/internal/system-account   Stage 1: does it exist, and how much of its kit is left
 *   POST /api/internal/system-account/recovery-kit  Stage 1: void the sheet, print a new one
 *   GET  /api/internal/applications     §4 role-application queue (brief §5)
 *   GET  /api/internal/applications/:id · /document · POST …/decide
 *   GET  /api/internal/users/:user_id/applications
 */
final class InternalController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly Config $config,
        private readonly RoleApplicationService $applications,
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
     * GET /api/internal/session/step-up → {required, verified_at, fresh} | 401 unauthenticated
     *
     * Which desk unlocked, and how recently — asked by the Host Portal on the way to a protected page (brief §4).
     * It is a separate endpoint rather than one more field on /api/session/validate for a reason that is about a
     * browser rather than a shape: every desk caches the identity read for 60 seconds, so a member who has just
     * answered the challenge would keep being told they have not, and the portal would keep bouncing them back to
     * a page that bounces them straight again. A loop that resolves itself in a minute is still a minute of a
     * member watching the address bar. Nothing on this path is cached, and the answer is read from the session row
     * that carries it.
     */
    public function stepUpState(Request $request): Response
    {
        $this->guard($request);

        $token = $request->header('x-session-token') ?? $request->cookie($this->config->sessionCookieName());
        if ($token === null || $this->auth->authenticate($token) === null) {
            return Response::error('unauthenticated', 'No valid session for this token.', 401);
        }

        return Response::json($this->auth->stepUpState($token));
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
     * GET /api/internal/users?q=&role=&capability=&verified=&suspended=&ids=&page=&per_page=
     * → {users, total, page, per_page} (CONTRACTS §4 staff management).
     *
     * `ids` is a comma list, capped at UserRepository::SEARCH_BATCH, and it is here for the batched question a
     * directory page asks: "of these people I have already selected, who still holds the grant and who has been
     * suspended since". Answering it one call per row is what makes a defence-in-depth check too expensive to
     * run, and a check too expensive to run is a check that gets dropped.
     *
     * `role` and `capability` both narrow the same list, and they are not the same question: `role` matches the
     * legacy label on the row, `capability` matches the desk the applications service actually granted. A desk
     * that lists "hosts" or "providers" asks with `capability` (#59); `role` stays for the back office reads that
     * genuinely want the word, such as finding the rows a migration has not rewritten yet.
     */
    public function users(Request $request): Response
    {
        $this->guard($request);

        $perPage = min(max((int) ($request->input('per_page', 25) ?: 25), 1), 100);
        $page = max((int) ($request->input('page', 1) ?: 1), 1);
        $filters = [
            'q' => (string) $request->input('q', ''),
            'role' => (string) $request->input('role', ''),
            'capability' => (string) $request->input('capability', ''),
            'verified' => self::tribool($request->input('verified', '')),
            'suspended' => self::tribool($request->input('suspended', '')),
            'ids' => $request->input('ids', ''),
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

    /** POST /api/internal/admin/:user_id {action, role?, email?, admin_id, reason} → {ok, user} (§4). */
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
            // Brief §3's "controlled email update". A separate action rather than a field on the others, because
            // it is the one write that also resets verification and drops sessions, and an operator has to be
            // able to see that in the action name they clicked.
            'set_email' => $this->auth->adminSetEmail(
                $userId,
                (string) $request->input('email', ''),
                $adminId,
                // Forwarded raw: whether this row needs the second secret at all is the service's call, since it
                // is the only layer that knows which account is the protected one.
                (string) ($request->header('x-ops-bootstrap-token') ?? ''),
            ),
            default => throw new HttpException(422, 'bad_action', 'action must be suspend|unsuspend|set_role|set_verified|set_email.'),
        };

        return Response::json(['ok' => true, 'user' => $user->toStaffRecord()]);
    }

    // ------------------------------------------- the platform account (Stage 1)
    // docs/ops-stage-1-base-account.md §5. Three doors, and the split between them is the security model:
    // anything that *mints a credential* needs the bootstrap token on top of X-Internal-Token, and anything that
    // only reads needs the one secret every desk already holds. That matters because the bootstrap token is
    // meant to be removed from the environment once the account exists — a console that could not show "8 of 10
    // recovery codes left" after that point would be a console that finds out the kit is empty at the worst
    // possible moment.

    /**
     * POST /api/internal/system-account {email, password, full_name, phone?} → the account plus its printed kit.
     *
     * Two secrets, and the header names them both: X-Internal-Token says a known desk asked,
     * X-Ops-Bootstrap-Token says whoever asked is setting up the estate rather than wiring a feature. The
     * response carries the only copy of the recovery codes that will ever exist — they are stored as digests, so
     * there is no second read to fall back on and no way to recover a lost sheet other than rotating the kit.
     */
    public function bootstrapSystemAccount(Request $request): Response
    {
        $this->guard($request);

        return Response::json($this->auth->createSystemAccount(
            [
                'email' => $request->input('email', ''),
                'password' => (string) $request->input('password', ''),
                'full_name' => $request->input('full_name', ''),
                'phone' => $request->input('phone', ''),
            ],
            $this->bootstrapToken($request),
        ), 201);
    }

    /**
     * GET /api/internal/system-account → {exists, user, recovery} | {exists: false}
     *
     * Answers whether the bootstrap has run without needing the bootstrap token, which is the whole point of the
     * door: the ops console has to be able to say "this estate has no un-removable account yet" on a page load.
     * No code, no digest and no hint of one leaves here — kit counts and the row as the staff directory sees it.
     */
    public function systemAccountState(Request $request): Response
    {
        $this->guard($request);

        $user = $this->auth->systemAccount();
        if ($user === null) {
            return Response::json([
                'exists' => false,
                'next_step' => ['action' => 'bootstrap', 'via' => 'POST /api/internal/system-account'],
            ]);
        }

        return Response::json([
            'exists' => true,
            'user' => $user->toStaffRecord(),
            'recovery' => $this->auth->recoveryKitState($user),
        ]);
    }

    /**
     * POST /api/internal/system-account/recovery-kit → a fresh sheet, and the old ones voided.
     *
     * Guarded by both secrets for the obvious reason: this endpoint hands out working credentials for the
     * account that cannot be deleted. Rotation is the only answer to a lost sheet, so it has to be one call an
     * operator can make deliberately — not a side effect of signing in, and not a cron that silently replaces a
     * printed page somebody is holding. The secret is checked inside the service, next to the rule about which
     * account it applies to; this method only reads the header and prints the sheet.
     */
    public function rotateRecoveryKit(Request $request): Response
    {
        $this->guard($request);

        $kit = $this->auth->rotateRecoveryKit($this->bootstrapToken($request));

        return Response::json([
            'ok' => true,
            'recovery_kit' => [
                'kit_id' => $kit['kit_id'],
                'codes' => array_map([AuthService::class, 'formatRecoveryCode'], $kit['codes']),
                'count' => count($kit['codes']),
                'voided_previous' => $kit['voided'],
                'written' => $kit['written'],
                'expires_at' => $kit['expires_at'],
                'warning' => 'The previous sheet is voided. Print this one; these codes are shown once.',
            ],
        ], 201);
    }

    /**
     * The second secret, read off the request. Compared nowhere here: AuthService::guardBootstrapToken() owns
     * the check, so a controller that forwarded the value cannot be mistaken for one that accepted it — and a
     * new door that mints credentials gets the rule by calling the service, not by remembering to copy a
     * hash_equals line.
     */
    private function bootstrapToken(Request $request): string
    {
        return trim((string) ($request->header('x-ops-bootstrap-token') ?? ''));
    }

    /**
     * GET /api/internal/ip-shape → what the address reader saw on this very request.
     *
     * This door exists because which hop counts as the caller is a property of the deployment, not of
     * the code: locally the gateway *replaces* X-Forwarded-For with its peer address, while App Service's
     * front end appends itself to it. Assuming either one is exactly how a per-address throttle that never
     * accumulated reached production (release report 2026-12-19, F11). One call from the real edge settles
     * it: read `chosen_from` with `chosen_class` — `public` means the counter is tracking a caller, and
     * `peer` while hops exist means no header in CF_IP_HEADERS carried an address. Measured here on
     * 2026-12-20, that is what this platform does: X-Forwarded-For holds the front-end socket *with its
     * port*, and the caller's real address is in X-Client-IP.
     *
     * No address is returned. An IP is a person's position on the network, so only its class and a
     * truncated fingerprint leave the process, and the door is token-guarded regardless.
     *
     * `address_headers` answers the question one sample cannot: of the headers this platform writes,
     * which one holds the caller. `tools/ip-chain-check.js` calls this door repeatedly from one machine
     * and compares the digests — the header whose digest holds steady is the caller, and the ones that
     * change are hops that must not be charged to.
     */
    public function ipShape(Request $request): Response
    {
        $this->guard($request);

        $shape = $request->clientIpShape();
        $shape['address_headers'] = $request->addressHeaders();
        $shape['verdict'] = match (true) {
            $shape['chosen_from'] === 'peer' && $shape['hop_count'] > 0 => 'no header in CF_IP_HEADERS held an address,'
                . ' so the socket peer is charged. On App Service that is what happens when every candidate carries'
                . ' the front-end `address:port` instead of the caller: the fix is CF_IP_HEADERS naming the header'
                . ' this platform really writes the caller into, not CF_TRUSTED_PROXIES, because a link-local peer'
                . ' is already believed',
            !$shape['chosen_is_caller'] => 'the address being charged is a ' . $shape['chosen_class']
                . ' one from ' . $shape['chosen_from'] . ', not a caller: the per-address counters cannot'
                . ' accumulate against an attacker',
            $shape['trusted_entries'] === 0 && $shape['hop_count'] > 0 => 'nothing is listed in CF_TRUSTED_PROXIES,'
                . ' so X-Forwarded-For is walked with no ranges believed and the socket peer is charged — if this'
                . ' platform terminates requests before this service sees them, that peer changes per request,'
                . ' which is finding F11',
            default => 'the address being charged is a public one read from ' . $shape['chosen_from']
                . ', which is the pass condition for this door; only a run of samples can tell a caller\'s public'
                . ' address from a front end\'s, and tools/ip-chain-check.js is that run',
        };

        return Response::json($shape);
    }

    /** POST /api/internal/users {email, full_name, password, role} → 201 {user} (ops invite). */
    public function createUser(Request $request): Response
    {
        $this->guard($request);

        $result = $this->auth->createInvitedUser([
            'email' => $request->input('email', ''),
            'full_name' => $request->input('full_name', ''),
            'password' => $request->input('password', ''),
            'role' => $request->input('role', ''),
        ]);

        return Response::json($result, 201);
    }

    /**
     * GET /api/internal/applications?kind=&status=&limit=&offset= → {applications, counts} (§4, ops queue).
     *
     * The rows are `RoleApplication::toQueueRow()`: the form a reviewer has to compare against a document, the
     * applicant's name and contact, and an ID number reduced to its last four digits. A full national ID in a
     * list screen is a list of national IDs, and the queue is read by more people than a decision is made by.
     */
    public function applications(Request $request): Response
    {
        $this->guard($request);

        return Response::json($this->applications->queue(
            strtolower(trim((string) $request->queryParam('kind', ''))),
            strtolower(trim((string) $request->queryParam('status', ''))),
            min(max((int) ($request->queryParam('limit', '50') ?: 50), 1), 200),
            max(0, (int) ($request->queryParam('offset', '0') ?: 0)),
        ));
    }

    /** GET /api/internal/applications/:id → one application, as the queue sees it. */
    public function application(Request $request): Response
    {
        $this->guard($request);

        return Response::json($this->applications->detail($this->applicationId($request)));
    }

    /** GET /api/internal/applications/:id/document → the attached proof, inline. */
    public function applicationDocument(Request $request): Response
    {
        $this->guard($request);
        $file = $this->applications->reviewDocument($this->applicationId($request));

        return Response::file($file['path'], $file['mime'], $file['name'])
            ->withHeader('Cache-Control', 'private, no-store')
            ->withHeader('X-Content-Type-Options', 'nosniff');
    }

    /**
     * POST /api/internal/applications/:id/decide {action, reviewer_id, reason?, requested_item?}
     * → {application, user} (§4).
     *
     * The grant and the application are written in one transaction inside the service, so a reviewer's
     * "approved" can never exist without the desk it promises. `reviewer_id` is required because a decision
     * that cannot be traced to a person is not an audit trail.
     */
    public function decideApplication(Request $request): Response
    {
        $this->guard($request);

        $reviewerId = (int) $request->input('reviewer_id', 0);
        if ($reviewerId <= 0) {
            throw new HttpException(400, 'bad_reviewer_id', 'A decision records who made it.');
        }
        $action = strtolower(trim((string) $request->input('action', '')));

        return Response::json($this->applications->decide(
            $this->applicationId($request),
            $action,
            $reviewerId,
            is_string($request->input('reason', '')) ? trim((string) $request->input('reason', '')) : '',
            is_string($request->input('requested_item', ''))
                ? trim((string) $request->input('requested_item', ''))
                : '',
        ));
    }

    /** GET /api/internal/users/:user_id/applications → what one account has applied for. */
    public function userApplications(Request $request): Response
    {
        $this->guard($request);

        $user = $this->auth->userForStaff((int) (string) $request->param('user_id', '0'));
        if ($user === null) {
            throw HttpException::notFound('No such user.');
        }

        return Response::json(['applications' => $this->applications->mine($user)]);
    }

    private function applicationId(Request $request): int
    {
        $id = (int) (string) $request->param('id', '0');
        if ($id <= 0) {
            throw new HttpException(400, 'bad_application_id', 'Application ids are positive integers.');
        }

        return $id;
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
        // No committed default. The literal that used to stand here is published in a public
        // repository, so it authenticates nobody — and a host that forgot CF_INTERNAL_SECRET now
        // gets an empty expectation, which the check below refuses on its own terms. Before this
        // line existed, forgetting the setting left /internal/* open to anyone who had read the
        // source; the production gate that replaced it compared against the same published string,
        // which was the right shape and the wrong constant.
        $expected = $this->config->string('CF_INTERNAL_SECRET', '');
        if ($expected === '' || !hash_equals($expected, $given)) {
            throw HttpException::forbidden('Missing or wrong X-Internal-Token.', 'bad_internal_token');
        }
    }
}
