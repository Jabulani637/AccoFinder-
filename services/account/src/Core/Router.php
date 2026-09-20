<?php

declare(strict_types=1);

namespace AccoFinder\Core;

use Closure;

/**
 * Tiny method+path router with :param placeholders.
 *   $router->post('/api/users/:id', [$controller, 'show']);
 * Patterns are compiled once into regexes; `:id` matches one path segment.
 */
final class Router
{
    /**
     * @var array<string, list<array{pattern: string, regex: string, params: list<string>, handler: Closure|array{0: object|string, 1: string>}>>
     */
    private array $routes = [];

    /** @param Closure|array{0: object|string, 1: string} $handler */
    public function add(string $method, string $pattern, Closure|array $handler): self
    {
        $method = strtoupper($method);
        [$regex, $params] = self::compile($pattern);
        $this->routes[$method][] = [
            'pattern' => $pattern,
            'regex' => $regex,
            'params' => $params,
            'handler' => $handler,
        ];

        return $this;
    }

    /** @param Closure|array{0: object|string, 1: string} $handler */
    public function get(string $pattern, Closure|array $handler): self
    {
        return $this->add('GET', $pattern, $handler);
    }

    /** @param Closure|array{0: object|string, 1: string} $handler */
    public function post(string $pattern, Closure|array $handler): self
    {
        return $this->add('POST', $pattern, $handler);
    }

    /**
     * @return array{handler: Closure|array{0: object|string, 1: string}, params: array<string, string>, pattern: string}|null
     */
    public function match(string $method, string $path): ?array
    {
        foreach ($this->routes[strtoupper($method)] ?? [] as $route) {
            if (preg_match($route['regex'], $path, $matches) !== 1) {
                continue;
            }
            $params = [];
            foreach ($route['params'] as $name) {
                $params[$name] = $matches[$name] ?? '';
            }

            return ['handler' => $route['handler'], 'params' => $params, 'pattern' => $route['pattern']];
        }

        return null;
    }

    /** True when the path exists under another method (→ 405 instead of 404). */
    public function pathExists(string $path): bool
    {
        foreach ($this->routes as $routes) {
            foreach ($routes as $route) {
                if (preg_match($route['regex'], $path) === 1) {
                    return true;
                }
            }
        }

        return false;
    }

    /** @return array{0: string, 1: list<string>} compiled regex + ordered param names */
    private static function compile(string $pattern): array
    {
        // one placeholder syntax internally: /users/:id -> /users/{id}
        $normalized = preg_replace('#/:([a-zA-Z_][a-zA-Z0-9_]*)#', '/{$1}', $pattern) ?? $pattern;

        $params = [];
        $regex = '';
        $parts = preg_split('#(\{[a-zA-Z_][a-zA-Z0-9_]*\})#', $normalized, -1, PREG_SPLIT_DELIM_CAPTURE) ?: [];

        foreach ($parts as $part) {
            if ($part === '') {
                continue;
            }
            if (preg_match('#^\{([a-zA-Z_][a-zA-Z0-9_]*)\}$#', $part, $m) === 1) {
                $params[] = $m[1];
                $regex .= '(?P<' . $m[1] . '>[^/]+)';
                continue;
            }
            $regex .= preg_quote($part, '#');
        }

        return ['#^' . $regex . '$#', $params];
    }

    /** @return list<array{method: string, pattern: string}> route table (for README/debugging) */
    public function list(): array
    {
        $out = [];
        foreach ($this->routes as $method => $routes) {
            foreach ($routes as $route) {
                $out[] = ['method' => $method, 'pattern' => $route['pattern']];
            }
        }

        return $out;
    }
}
