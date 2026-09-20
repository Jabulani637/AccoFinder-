<?php

declare(strict_types=1);

namespace AccoFinder\Controllers;

use AccoFinder\Core\Config;
use AccoFinder\Core\Database;
use AccoFinder\Core\Logger;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use Throwable;

/**
 * GET /healthz and GET /api/health — the probe every deployment (Azure App
 * Service health check, the gateway, ARCHITECTURE.md §9) points at. It answers
 * even when Postgres is down, because "unhealthy" is a health answer: a 503 here
 * is what tells the platform to stop sending traffic to this instance.
 */
final class HealthController
{
    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly Logger $logger,
    ) {
    }

    public function health(Request $request): Response
    {
        $payload = [
            'status' => 'ok',
            'service' => $this->config->string('CF_SERVICE_NAME', 'account'),
            'env' => $this->config->string('CF_APP_ENV', 'dev'),
        ];

        try {
            $this->db->fetchOne('SELECT 1 AS ok');
        } catch (Throwable $error) {
            $this->logger->error('health probe: database unreachable — ' . $error->getMessage());
            $payload['status'] = 'degraded';
            $payload['database'] = 'unreachable';

            return Response::json($payload, 503);
        }

        $payload['database'] = 'ok';

        return Response::json($payload);
    }
}
