<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * 422 — one or more input fields failed model validation.
 * Renders as {"error":{"code":"validation_failed","message":…,"fields":{field:msg}}}.
 */
final class ValidationException extends HttpException
{
    /** @param array<string, string> $fields field name => first error message */
    public function __construct(array $fields, string $message = 'Some fields need attention')
    {
        parent::__construct(422, 'validation_failed', $message, ['fields' => $fields]);
    }

    /** @return array<string, string> */
    public function fields(): array
    {
        /** @var array<string, string> $fields */
        $fields = $this->details()['fields'] ?? [];

        return $fields;
    }
}
