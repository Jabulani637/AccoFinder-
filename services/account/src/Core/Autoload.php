<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Composer-free PSR-4-ish autoloader (CONVENTIONS.md: "custom PSR-4-style
 * spl_autoload in src/Core/Autoload.php").
 *
 * Maps AccoFinder\Core\View  ->  <src>/Core/View.php
 *      AccoFinder\Services\X  ->  <src>/Services/X.php
 */
final class Autoload
{
    /** @var array<string, string> namespace prefix (with trailing \) => base directory */
    private static array $prefixes = [];

    private static bool $registered = false;

    private function __construct()
    {
        // static-only façade
    }

    /**
     * @param string $prefix PascalCase namespace prefix, e.g. "AccoFinder"
     * @param string $baseDir absolute path of the directory holding the namespace root (e.g. .../src)
     */
    public static function register(string $prefix, string $baseDir): void
    {
        $prefix = trim($prefix, '\\') . '\\';
        $baseDir = rtrim(str_replace('\\', '/', $baseDir), '/');
        self::$prefixes[$prefix] = $baseDir;
        self::attach();
    }

    /** Registers the project autoloader for the whole AccoFinder\ namespace. */
    public static function initForProject(string $srcDir): void
    {
        self::register('AccoFinder', $srcDir);
    }

    public static function attach(): void
    {
        if (self::$registered) {
            return;
        }
        spl_autoload_register([self::class, 'load']);
        self::$registered = true;
    }

    /** @return bool true when the class was found and included */
    public static function load(string $class): bool
    {
        foreach (self::$prefixes as $prefix => $baseDir) {
            if (!str_starts_with($class, $prefix)) {
                continue;
            }
            $relative = substr($class, strlen($prefix));
            $file = $baseDir . '/' . str_replace('\\', '/', $relative) . '.php';
            if (is_file($file)) {
                require $file;
                return true;
            }
        }

        return false;
    }

    /** @return array<string, string> registered prefix => directory (for diagnostics) */
    public static function prefixes(): array
    {
        return self::$prefixes;
    }
}
