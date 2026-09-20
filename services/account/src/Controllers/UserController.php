<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\HttpException;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Services\AuthService;

/**
 * GET /api/users/:id — public profile card (CONTRACTS.md §4). Read-only, no PII.
 */
final class UserController
{
    public function __construct(private readonly AuthService $auth)
    {
    }

    public function show(Request $request): Response
    {
        $id = (int) (string) $request->param('id', '0');
        if ($id <= 0) {
            throw new HttpException(400, 'bad_user_id', 'User ids are positive integers.');
        }

        return Response::json(['user' => $this->auth->userCard($id)]);
    }
}
