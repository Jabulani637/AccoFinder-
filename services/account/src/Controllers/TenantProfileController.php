<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Models\User;
use AccoFinder\Services\AuthService;
use AccoFinder\Services\TenantProfileService;

/**
 * The tenant's own rental details, and the landlord's one door to them.
 *
 * All four routes are cookie-authenticated: the visitor's cf_session is the
 * credential, the same transport /api/me uses, so no internal token is involved
 * and a landlord can never ask for a set they were not given.
 */
final class TenantProfileController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly TenantProfileService $profiles,
        private readonly Config $config,
    ) {
    }

    /** GET /api/tenant-profile — the signed-in member's own record. */
    public function show(Request $request): Response
    {
        return Response::json($this->profiles->show($this->owner($request)));
    }

    /** POST /api/tenant-profile — save it. */
    public function update(Request $request): Response
    {
        return Response::json($this->profiles->save($this->owner($request), $request->all()));
    }

    /** POST /api/tenant-profile/share — the tenant hands a copy to one landlord. */
    public function share(Request $request): Response
    {
        $user = $this->owner($request);
        if (!$user->hasRole('seeker')) {
            throw HttpException::forbidden('Only tenants share a rental application profile.', 'not_a_seeker');
        }

        $share = $this->profiles->share(
            $user,
            (int) $request->input('listing_id', 0),
            (int) $request->input('landlord_user_id', 0),
        );

        return Response::json(['ok' => true] + $share, 201);
    }

    /** GET /api/tenant-profile/shared/:token — the landlord who holds the grant reads it. */
    public function consumed(Request $request): Response
    {
        $token = trim((string) $request->param('token', ''));
        if ($token === '') {
            throw HttpException::notFound('That applicant detail set does not exist.');
        }

        return Response::json($this->profiles->consume($token, $this->owner($request)));
    }

    private function owner(Request $request): User
    {
        $user = $this->auth->authenticate($request->cookie($this->config->sessionCookieName()));
        if ($user === null) {
            throw HttpException::unauthenticated('No valid cf_session cookie.');
        }

        return $this->auth->refresh($user);
    }
}
