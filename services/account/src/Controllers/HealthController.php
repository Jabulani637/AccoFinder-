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
 *
 * GET /api/ready — the same round trip in the readiness shape (DEPLOYMENT §6):
 * the dependency detail behind the status, and 503 only for this service's own
 * database.
 */
final class HealthController
{
    /** When this object was built — see ready()'s note on PHP's per-request model. */
    private readonly float $startedAt;

    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly Logger $logger,
    ) {
        $this->startedAt = microtime(true);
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

    /**
     * GET /api/ready — dependency detail, per DEPLOYMENT §6. This service owns the
     * identity database and calls no peer of its own (§1: account is the peer everyone
     * else reaches), so an unreachable Postgres is the only state that answers 503.
     *
     * uptime_s is the lifetime of the request-handling process rather than of the box:
     * PHP re-runs public/index.php per request, so a long-lived-process clock is the
     * platform's business here, and a readiness probe only has to answer.
     */
    public function ready(Request $request): Response
    {
        $status = 'ready';
        $checks = ['database' => 'ok'];

        try {
            $this->db->fetchOne('SELECT 1 AS ok');
        } catch (Throwable $error) {
            // The operator gets the driver's message in the log; the public body gets the
            // fact and nothing else. A readiness probe is unauthenticated by definition,
            // and a PDO message names the host, port and SQLSTATE of the database.
            $this->logger->error('ready probe: database unreachable — ' . $error->getMessage());
            $checks['database'] = 'unreachable';
            $status = 'not_ready';
        }

        return Response::json([
            'status' => $status,
            'service' => $this->config->string('CF_SERVICE_NAME', 'account'),
            'checks' => $checks,
            'env' => $this->config->string('CF_APP_ENV', 'dev'),
            'uptime_s' => max(0, (int) round(microtime(true) - $this->startedAt)),
        ], $status === 'not_ready' ? 503 : 200);
    }
}
