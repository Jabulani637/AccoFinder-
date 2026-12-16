<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Character counting and cutting for text this service measures, without ext/mbstring.
 *
 * Three rules in this codebase are about characters rather than bytes: a name has to be 2–120 of them,
 * a provider's description has to say at least 20, and an upload's filename is kept to 200 for the
 * queue's label. Written with strlen() all three are wrong in the same unhelpful direction — an
 * accented or isiXhosa orthography counts double, so the member with the longest name is the one who
 * gets refused. mb_strlen() fixes that and costs an extension: the dev launch on this PC starts PHP
 * with pdo_pgsql, pgsql and openssl only (`class_exists('finfo')` is 0 there, and mbstring is absent
 * too), the Dockerfile installs exactly one extension, and an absent extension is a fatal
 * `Call to undefined function` in the middle of a form somebody filled in. View.php already lives by
 * that rule ("No ext/mbstring here", self::firstChar).
 *
 * So the counting is done with the PCRE that is compiled into every PHP: the /u modifier reads the
 * subject as UTF-8 and `.` then matches one character. When a subject is not valid UTF-8 — a filename
 * typed on a machine in another code page — preg reports failure rather than guessing, and the byte
 * length is the honest answer to give.
 */
final class Text
{
    private function __construct()
    {
        // static-only façade
    }

    /** UTF-8 characters in `$value`, falling back to bytes when the subject is not UTF-8 at all. */
    public static function characters(string $value): int
    {
        if ($value === '') {
            return 0;
        }

        $count = preg_match_all('/./su', $value);

        return $count === false ? strlen($value) : $count;
    }

    /**
     * `$value` cut to at most `$max` characters, never mid-character.
     *
     * A short ASCII string returns untouched, so the common case costs nothing.
     */
    public static function limit(string $value, int $max): string
    {
        if ($max <= 0 || strlen($value) <= $max) {
            return $value;
        }

        if (preg_match('/\A(.{0,' . $max . '})/su', $value, $matches) === 1) {
            return $matches[1];
        }

        $bytes = substr($value, 0, $max);

        // Not UTF-8: drop the trailing sequence the byte cut may have landed inside. On a complete tail that
        // costs one character, which is a better label than one that ends in a partial character.
        return preg_replace('/(?:[\xC0-\xFF][\x80-\xBF]*)\z/', '', $bytes) ?? $bytes;
    }
}
