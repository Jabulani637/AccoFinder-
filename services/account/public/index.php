<?php

declare(strict_types=1);

/**
 * AccoFinder account service — HTTP bootstrap (the only procedural file by
 * design: it loads the autoloader, wires the kernel and runs one request).
 *
 * Served by:  php -S 127.0.0.1:8000 -t public src/Core/dev-router.php
 * Behind the local gateway it is account.accofinder.localhost (:80).
 */

use AccoFinder\Core\App;
use AccoFinder\Core\Autoload;
use AccoFinder\Core\Config;
use AccoFinder\Core\Request;

$serviceRoot = dirname(__DIR__);

require $serviceRoot . '/src/Core/Autoload.php';
Autoload::initForProject($serviceRoot . '/src');

date_default_timezone_set('UTC');

// Nothing is allowed to leave this file uncaught, and the reason is a specific leak rather than a
// general taste for tidiness: PHP prints the arguments of every frame in an uncaught trace, and frame
// #0 of a failed database connection is PDO::__construct(dsn, user, PASSWORD). Until the connection
// became lazy, App::bootstrap() did that construct on every request, so on 2026-10-14 the deployed
// container wrote its Postgres password into the platform log once per health probe — the probe runs
// every few seconds whether or not anyone is looking at the site. App::handle() already renders
// Throwable as class + message + file:line with no trace; this is the same rule for the window before
// a route exists. The message is what names the cause, so it is kept; the trace is what carries the
// secret, so it is not.
try {
    App::bootstrap(Config::load())->run(Request::fromGlobals());
} catch (Throwable $error) {
    error_log('account service could not start: ' . $error::class . ': ' . $error->getMessage()
        . ' @ ' . $error->getFile() . ':' . $error->getLine());

    http_response_code(500);
    header('Content-Type: text/plain; charset=utf-8');
    echo "The account service could not handle this request.\n";
}
