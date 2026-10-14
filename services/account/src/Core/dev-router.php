<?php

declare(strict_types=1);

/**
 * Router script for PHP's built-in dev server:
 *
 *     php -S 127.0.0.1:8000 -t public src/Core/dev-router.php
 *
 * Responsibilities (mirroring what services/gateway does in the composed stack):
 *   1. /static/*  -> C:\...\ACCOFINDER\shared\ui   (so the pages look right when
 *      you hit :8000 directly instead of going through the gateway)
 *   2. a real file inside public/ -> served untouched by the built-in server
 *   3. everything else            -> public/index.php
 *
 * This is dev-tooling, not application logic, which is why it is the one
 * namespaced-free script in src/.
 */

$serviceRoot = dirname(__DIR__, 2);
$publicRoot = realpath($serviceRoot . '/public') ?: $serviceRoot . '/public';
/* The repository checkout during development; a deployed artefact has no repository above it,
   so scripts/package-account-deploy.mjs bundles the design system at public/static, inside the
   docroot. The plain-copy staging (serviceRoot/shared/ui) is kept as the middle candidate for a
   deployment built by hand from the repository layout. */
$sharedUi = realpath($serviceRoot . '/../../shared/ui')
    ?: realpath($serviceRoot . '/shared/ui')
    ?: realpath($publicRoot . '/static')
    ?: $serviceRoot . '/../../shared/ui';
$requestedPath = (string) (parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH) ?: '/');
$requestedPath = '/' . ltrim($requestedPath, '/');

$MIME = [
    'css' => 'text/css',
    'js' => 'text/javascript',
    'mjs' => 'text/javascript',
    'json' => 'application/json',
    'svg' => 'image/svg+xml',
    'png' => 'image/png',
    'jpg' => 'image/jpeg',
    'jpeg' => 'image/jpeg',
    'gif' => 'image/gif',
    'webp' => 'image/webp',
    'ico' => 'image/x-icon',
    'woff' => 'font/woff',
    'woff2' => 'font/woff2',
    'map' => 'application/json',
    'txt' => 'text/plain',
];

$serveFile = static function (string $file) use ($MIME): bool {
    if (!is_file($file)) {
        return false;
    }
    $extension = strtolower((string) pathinfo($file, PATHINFO_EXTENSION));
    if ($extension === 'php') {
        return false; // never let the router script execute arbitrary php through a path guess
    }
    header('Content-Type: ' . ($MIME[$extension] ?? 'application/octet-stream'));
    header('Cache-Control: no-cache');
    header('Content-Length: ' . (string) filesize($file));
    readfile($file);

    return true;
};

/** resolves $relative inside $baseDir, refusing anything that escapes it */
$resolveInside = static function (string $baseDir, string $relative): ?string {
    $candidate = realpath($baseDir . '/' . ltrim(str_replace('\\', '/', $relative), '/'));

    return ($candidate !== false && str_starts_with($candidate, $baseDir) && is_file($candidate)) ? $candidate : null;
};

// 1. shared design system
if (str_starts_with($requestedPath, '/static/')) {
    $relative = substr($requestedPath, strlen('/static/'));
    // the gateway maps /static/ui/x and /static/x to the same directory — accept both
    $relative = preg_replace('#^ui/#', '', $relative) ?? $relative;
    $file = $resolveInside($sharedUi, (string) $relative);
    if ($file !== null && $serveFile($file)) {
        return true;
    }
    http_response_code(404);
    header('Content-Type: text/plain');
    echo 'static asset not found: ' . htmlspecialchars($relative, ENT_QUOTES);

    return true;
}

// 2. real files inside public/ (favicon, robots.txt, …)
if ($requestedPath !== '/') {
    $file = $resolveInside($publicRoot, substr($requestedPath, 1));
    if ($file !== null && $serveFile($file)) {
        return true;
    }
}

// 3. the application
require $publicRoot . '/index.php';
