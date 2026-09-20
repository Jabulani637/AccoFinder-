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
 * GET/POST /api/profile — a member's OWN profile (CONTRACTS.md §4 services/account).
 *
 * Authenticated by the cf_session cookie alone, exactly like /api/me: the caller
 * is the person the cookie belongs to, so there is no :id in the path and no
 * authorisation question beyond "is this session live". That is also what lets
 * another portal render a profile — it forwards the visitor's cookie over HTTP
 * rather than reading `account.profiles`, which stays this service's private table.
 *
 * Thin by design (CONVENTIONS.md): resolve the session, call AuthService, shape JSON.
 */
final class ProfileController
{
    public function __construct(
        private readonly AuthService $auth,
        private readonly Config $config,
    ) {
    }

    public function show(Request $request): Response
    {
        return Response::json($this->auth->ownerProfile($this->owner($request)));
    }

    public function update(Request $request): Response
    {
        return Response::json($this->auth->updateProfile($this->owner($request), $request->all()));
    }

    private function owner(Request $request): User
    {
        $user = $this->auth->authenticate($request->cookie($this->config->sessionCookieName()));
        if ($user === null) {
            throw HttpException::unauthenticated('No valid cf_session cookie.');
        }

        return $user;
    }
}
