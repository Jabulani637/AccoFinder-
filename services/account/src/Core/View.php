<?php

declare(strict_types=1);

namespace AccoFinder\Core {

    use RuntimeException;

    /**
     * Minimal raw-PHP template renderer: extract($vars) + include templates/x.phtml.
     * Pages are wrapped in templates/layout.phtml unless rendered as a partial.
     *
     * Every value echoed by a template MUST go through e() — htmlspecialchars is the
     * only acceptable escaping (CONVENTIONS.md security rules).
     */
    final class View
    {
        public function __construct(private readonly string $templatesDir)
        {
        }

        /** HTML-escape anything printable. */
        public static function e(mixed $value): string
        {
            if ($value === null) {
                return '';
            }
            if (is_bool($value)) {
                return $value ? 'true' : 'false';
            }

            return htmlspecialchars((string) $value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        }

        /** JSON-escape for safe embedding inside an inline <script> block. */
        public static function json(mixed $value): string
        {
            return json_encode(
                $value,
                JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT
            ) ?: 'null';
        }

        /** "Nolitha Mbeki" -> "NM" — for the .cf-avatar circles. No ext/mbstring here. */
        public static function initials(mixed $name): string
        {
            $words = preg_split('/\s+/u', trim((string) $name)) ?: [];
            $letters = '';
            foreach (array_slice($words, 0, 2) as $word) {
                $letters .= self::firstChar((string) $word);
            }

            return $letters === '' ? '?' : strtoupper($letters);
        }

        /** First UTF-8 character of a word, using the lead byte to size it. */
        private static function firstChar(string $word): string
        {
            if ($word === '') {
                return '';
            }
            $ord = ord($word[0]);
            $width = match (true) {
                $ord >= 0xF0 => 4,
                $ord >= 0xE0 => 3,
                $ord >= 0xC0 => 2,
                default => 1,
            };

            return substr($word, 0, $width);
        }

        /** @param array<string, mixed> $vars */
        public function render(string $template, array $vars = [], ?string $layout = 'layout'): string
        {
            $content = $this->renderPartial($template, $vars);
            if ($layout === null) {
                return $content;
            }

            return $this->renderPartial($layout, $vars + ['content' => $content]);
        }

        /** @param array<string, mixed> $vars */
        public function renderPartial(string $template, array $vars = []): string
        {
            $file = $this->templatesDir . '/' . str_replace(['..', '\\'], '', $template) . '.phtml';
            if (!is_file($file)) {
                throw new RuntimeException('Template not found: ' . $template);
            }

            ob_start();
            try {
                (static function (string $__file, array $__vars): void {
                    extract($__vars, EXTR_SKIP);
                    require $__file;
                })($file, $vars);
            } catch (\Throwable $error) {
                ob_end_clean();
                throw $error;
            }

            return (string) ob_get_clean();
        }
    }
}

namespace {

    if (!function_exists('e')) {
        /** htmlspecialchars shortcut used by every template. */
        function e(mixed $value): string
        {
            return \AccoFinder\Core\View::e($value);
        }
    }

    if (!function_exists('ej')) {
        /** JSON literal safe to inline in a <script> block. */
        function ej(mixed $value): string
        {
            return \AccoFinder\Core\View::json($value);
        }
    }
}
