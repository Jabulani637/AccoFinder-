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

App::bootstrap(Config::load())->run(Request::fromGlobals());
