<?php

declare(strict_types=1);

namespace AccoFinder\Core;

use RuntimeException;
use Throwable;

/**
 * Any failure that has an HTTP status and a machine-readable error code.
 * App renders it as {"error": {"code", "message"}} for /api/* (CONTRACTS.md §4)
 * and as an HTML page for the browser pages.
 */
class HttpException extends RuntimeException
{
    /** @param array<string, mixed> $details */
    public function __construct(
        private readonly int $status,
        private readonly string $errorCode,
        string $message,
        private readonly array $details = [],
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    public static function notFound(string $message = 'Not found'): self
    {
        return new self(404, 'not_found', $message);
    }

    public static function methodNotAllowed(string $message = 'Method not allowed'): self
    {
        return new self(405, 'method_not_allowed', $message);
    }

    public static function unauthorized(string $message = 'Authentication required', string $code = 'unauthorized'): self
    {
        return new self(401, $code, $message);
    }

    /** CONTRACTS.md §4: GET /api/me answers {"error":{"code":"unauthenticated"}}. */
    public static function unauthenticated(string $message = 'No valid session cookie.'): self
    {
        return new self(401, 'unauthenticated', $message);
    }

    public static function forbidden(string $message = 'Forbidden', string $code = 'forbidden'): self
    {
        return new self(403, $code, $message);
    }

    public static function conflict(string $message, string $code = 'conflict'): self
    {
        return new self(409, $code, $message);
    }

    public function status(): int
    {
        return $this->status;
    }

    public function errorCode(): string
    {
        return $this->errorCode;
    }

    /** @return array<string, mixed> */
    public function details(): array
    {
        return $this->details;
    }
}
