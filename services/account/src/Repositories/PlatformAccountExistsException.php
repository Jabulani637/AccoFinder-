<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\HttpException;
use Throwable;

/**
 * 410 — account.users' `users_one_system` partial unique index was hit: the platform already has its
 * one base account, and this call tried to INSERT a second one.
 *
 * It is a separate exception rather than another field on DuplicateUserException because the two answers send
 * the operator in opposite directions. "email_taken" means fix the form and post again; "already_bootstrapped"
 * means the door you are standing at is finished and posting again will never work. The repository already
 * sniffs the constraint name out of the driver message for phone versus email, and that same sniff would
 * otherwise label a second platform account as somebody's address being taken.
 *
 * 410 rather than 409: the conflict is not with a row the caller might change, it is with a state this
 * endpoint can never again produce.
 */
final class PlatformAccountExistsException extends HttpException
{
    public function __construct(?Throwable $previous = null)
    {
        parent::__construct(
            410,
            'already_bootstrapped',
            'The AccoFinder platform account has already been created. It is created once, by design — '
            . 'sign in to it, or use a recovery code from the printed kit.',
            previous: $previous,
        );
    }
}
