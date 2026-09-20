<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\HttpException;
use Throwable;

/**
 * 409 — account.users UNIQUE(email)/UNIQUE(phone) was hit.
 * Translated by the repository layer so controllers never parse SQLSTATEs.
 */
final class DuplicateUserException extends HttpException
{
    public function __construct(public readonly string $field, ?Throwable $previous = null)
    {
        $message = $field === 'phone'
            ? 'That phone number is already registered.'
            : 'Someone with that email already has an account.';

        parent::__construct(409, $field . '_taken', $message, previous: $previous);
    }
}
