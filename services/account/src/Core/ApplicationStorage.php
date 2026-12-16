<?php

declare(strict_types=1);

namespace AccoFinder\Core;

/**
 * Where an applicant's proof document is kept, and what may be kept.
 *
 * The other desks store uploads as a path resolved against `CF_MEDIA_BASE` — a public origin — which is the
 * right thing for a listing photograph and the wrong thing for a title deed. A deed is not a marketing image:
 * it names the owner, describes the property and is exactly what a burglar or a fraudulent agent would like.
 * So the account service keeps these files in a directory that is not a document root, and the only way to one
 * is `/api/applications/{kind}/document`, behind the applicant's own session, or the internal queue endpoint,
 * behind `X-Internal-Token` and a reviewer's session.
 *
 * What is written is deliberately not what was uploaded: the stored name is generated, so the original
 * filename — which on this market is usually `Scan 2024-11-08 (1).jpg`, and sometimes a person's full name —
 * never becomes a path. The filename the member chose is kept as a column for the queue's label only.
 */
final class ApplicationStorage
{
    /** The three shapes a reviewer can actually read, and the extension each is stored under. */
    private const ALLOWED = [
        'application/pdf' => 'pdf',
        'image/jpeg' => 'jpg',
        'image/png' => 'png',
    ];

    public const MAX_BYTES_DEFAULT = 10485760;

    public function __construct(
        private readonly Config $config,
        private readonly Logger $logger,
    ) {
    }

    public function root(): string
    {
        $root = trim($this->config->string('CF_APPLICATION_STORAGE', ''));
        if ($root === '') {
            $root = 'var/applications';
        }
        // A relative setting is resolved against this service's own directory, not the process's working
        // directory, because `php -S ... -t public` and the container's ENTRYPOINT do not agree on what "." is.
        if (preg_match('#^([a-z]:[\\\\/]|[\\\\/])#i', $root) === 1) {
            return rtrim($root, '/\\');
        }

        return Config::serviceRoot() . DIRECTORY_SEPARATOR . str_replace(['/', '\\'], DIRECTORY_SEPARATOR, $root);
    }

    public function maxBytes(): int
    {
        return max(10240, $this->config->int('CF_APPLICATION_MAX_BYTES', self::MAX_BYTES_DEFAULT));
    }

    /**
     * Accepts one upload and returns the columns that describe it.
     *
     * @param array{name?: string, type?: string, tmp_name?: string, size?: int, error?: int} $file
     * @return array{name: string, mime: string, bytes: int, path: string}
     * @throws HttpException 422 when the file is not a document we may hold
     */
    public function store(int $userId, string $kind, array $file): array
    {
        $error = (int) ($file['error'] ?? UPLOAD_ERR_NO_FILE);
        if ($error === UPLOAD_ERR_NO_FILE) {
            throw new HttpException(422, 'document_required', 'Attach the document — a title deed, an offer to purchase, a rates account, or a signed let mandate.');
        }
        if ($error !== UPLOAD_ERR_OK) {
            // UPLOAD_ERR_INI_SIZE/FORM_SIZE means the file was rejected by php.ini before we ever saw it, and
            // the member deserves to be told the size ceiling rather than "upload failed".
            $ceiling = $this->maxBytes();
            throw new HttpException(413, 'document_too_large', 'That file is too large. The limit is ' . $this->humanSize($ceiling) . '.');
        }

        $tmp = (string) ($file['tmp_name'] ?? '');
        $size = (int) ($file['size'] ?? 0);
        if ($tmp === '' || !is_uploaded_file($tmp)) {
            throw new HttpException(400, 'document_unreadable', 'The upload could not be read. Try sending it again.');
        }
        if ($size <= 0) {
            throw new HttpException(422, 'document_empty', 'That file is empty.');
        }
        if ($size > $this->maxBytes()) {
            throw new HttpException(413, 'document_too_large', 'That file is ' . $this->humanSize($size)
                . '. The limit is ' . $this->humanSize($this->maxBytes()) . '.');
        }

        // Detected, never declared: a `type` from the browser is a claim about the file, and this is the
        // directory that holds title deeds. The signature of the first bytes is the only evidence worth
        // gating on, so the declared type plays no part in what is accepted — see self::detect().
        $detected = $this->detect($tmp);
        if ($detected === '') {
            throw new HttpException(422, 'document_unreadable',
                'We could not read that file as a document. Send the PDF, JPG or PNG itself.');
        }
        if (!isset(self::ALLOWED[$detected])) {
            throw new HttpException(422, 'document_type', 'Send a PDF, JPG or PNG. A ' . $detected . ' cannot be reviewed.');
        }
        $mime = $detected;

        $directory = $this->root() . '/' . $userId . '/' . $kind;
        if (!is_dir($directory) && !@mkdir($directory, 0770, true) && !is_dir($directory)) {
            $this->logger->error('application storage is not writable: ' . $directory);
            throw new HttpException(500, 'storage_unwritable', 'We could not store your document. Try again in a moment.');
        }

        $stored = bin2hex(random_bytes(12)) . '.' . self::ALLOWED[$mime];
        if (!move_uploaded_file($tmp, $directory . '/' . $stored)) {
            $this->logger->error('application document move failed into ' . $directory);
            throw new HttpException(500, 'storage_unwritable', 'We could not store your document. Try again in a moment.');
        }

        // The path in the row is relative to root(): an absolute one would survive a restore onto a machine
        // that keeps the directory somewhere else, and would then be read as a path on that machine.
        return [
            'name' => Text::limit((string) ($file['name'] ?? $stored), 200),
            'mime' => $mime,
            'bytes' => $size,
            'path' => $userId . '/' . $kind . '/' . $stored,
        ];
    }

    /**
     * What the file's own first bytes say it is, or '' when they do not say.
     *
     * This is a signature test rather than a call to finfo for two reasons, and only one of them is about
     * the environment. ext/fileinfo is not promised by anything that runs this service — the PHP on the
     * machine it was written against starts with pdo_pgsql, pgsql and openssl (`class_exists('finfo')` is
     * 0 there), the Dockerfile installs one extension, and a missing one is a fatal thrown out of the
     * middle of somebody's application form. The reason that matters more is what a deed is: files here are
     * opened by reviewers and kept out of the document root precisely because they are sensitive, so the
     * test that decides what gets stored should be the one that cannot be talked into believing a
     * renamed binary by a browser-supplied `type`.
     *
     * Three formats have three signatures, so nothing a member can legitimately send is left out. Where
     * fileinfo does exist it still gets the second look, because it is what recognises the odd PDF whose
     * first bytes are junk rather than `%PDF`.
     */
    private function detect(string $path): string
    {
        if (!is_readable($path)) {
            return '';
        }

        $head = (string) @file_get_contents($path, false, null, 0, 8);
        if ($head === '') {
            return '';
        }

        // Longest signature first: a PNG's eight bytes contain bytes a JPEG lead with.
        if (str_starts_with($head, "\x89PNG\r\n\x1a\n")) {
            return 'image/png';
        }
        if (str_starts_with($head, "%PDF")) {
            return 'application/pdf';
        }
        if (str_starts_with($head, "\xFF\xD8")) {
            return 'image/jpeg';
        }

        if (!class_exists(\finfo::class)) {
            return '';
        }

        // @ because a finfo failure is a warning, and the answer we want from one is '' rather than noise.
        return strtolower(trim((string) @(new \finfo(FILEINFO_MIME_TYPE))->file($path)));
    }

    /**
     * Opens a stored document. Nothing about `$relative` came from a request — callers pass the column value
     * that this class wrote — but the containment test stays, because it is the only thing between a bad row
     * and a read of /etc/passwd.
     *
     * @return array{path: string, mime: string}|null
     */
    public function read(string $relative): ?array
    {
        if ($relative === '' || str_contains($relative, "\0") || preg_match('#(^/|^\.{1,2}/|^[a-z]:|[\\\\])#i', $relative) === 1) {
            return null;
        }
        $root = realpath($this->root());
        $full = realpath($root . '/' . $relative);
        if ($root === false || $full === false || !is_file($full) || !str_starts_with($full, $root . DIRECTORY_SEPARATOR)) {
            return null;
        }

        return ['path' => $full, 'mime' => $this->mimeFor($full)];
    }

    /**
     * The reverse of ALLOWED. A stored file's extension is the only thing about it that survives a restore
     * onto another disk, and a response with the wrong Content-Type is a file the browser will not open.
     */
    private function mimeFor(string $path): string
    {
        $extension = strtolower((string) pathinfo($path, PATHINFO_EXTENSION));
        $mime = (string) array_search($extension, self::ALLOWED, true);

        return $mime !== '' ? $mime : 'application/octet-stream';
    }

    /**
     * Moves a document off the draft area once a decision has gone the other way.
     *
     * POPIA's retention rule is a purpose rule: proof of ownership is held to decide whether this person may
     * let a property. A declined application has been decided, and the file that carried the name and address
     * of somebody who will never hold a portal is a liability with no remaining purpose.
     */
    public function discard(?string $relative): void
    {
        $found = $this->read((string) $relative);
        if ($found === null) {
            return;
        }
        if (!@unlink($found['path'])) {
            $this->logger->warn('could not discard application document ' . $relative);
        }
    }

    private function humanSize(int $bytes): string
    {
        if ($bytes >= 1048576) {
            return round($bytes / 1048576, $bytes % 1048576 === 0 ? 0 : 1) . ' MB';
        }

        return max(1, (int) round($bytes / 1024)) . ' KB';
    }
}
