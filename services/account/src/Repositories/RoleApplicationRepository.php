<?php

declare(strict_types=1);

namespace AccoFinder\Repositories;

use AccoFinder\Core\Database;
use AccoFinder\Models\RoleApplication;

/**
 * SQL-only access to account.role_application (CONVENTIONS.md: a repository owns its statements, nothing else).
 *
 * The one-row-per-member-per-kind rule is the database's, not this class's: `UNIQUE (user_id, kind)` is what
 * stops a second host application existing alongside the first, which is why `save()` is an upsert keyed on
 * that pair rather than an insert with a check in front of it. Two members clicking submit twice would
 * otherwise race the check.
 */
final class RoleApplicationRepository
{
    private const COLUMNS = 'id, user_id, kind, status, answers, document_path, document_mime, document_bytes, '
        . 'document_name, submitted_at, decided_by, decided_at, reason, requested_item, created_at, updated_at';

    public function __construct(private readonly Database $db)
    {
    }

    public function find(int $id): ?RoleApplication
    {
        $row = $this->db->fetchOne(
            'SELECT ' . self::COLUMNS . ' FROM account.role_application WHERE id = :id',
            ['id' => $id],
        );

        return $row === null ? null : RoleApplication::fromRow($row);
    }

    public function forUser(int $userId, string $kind): ?RoleApplication
    {
        $row = $this->db->fetchOne(
            'SELECT ' . self::COLUMNS . ' FROM account.role_application WHERE user_id = :u AND kind = :k',
            ['u' => $userId, 'k' => $kind],
        );

        return $row === null ? null : RoleApplication::fromRow($row);
    }

    /** @return list<RoleApplication> */
    public function forUserAll(int $userId): array
    {
        $rows = $this->db->fetchAll(
            'SELECT ' . self::COLUMNS . ' FROM account.role_application WHERE user_id = :u ORDER BY kind',
            ['u' => $userId],
        );

        return array_map(static fn (array $row): RoleApplication => RoleApplication::fromRow($row), $rows);
    }

    /**
     * Stores the form. A document is only ever attached by the applicant, and an applicant who saves the form
     * again without a new file keeps the one they already sent — `document_*` is therefore written only when
     * the caller supplies a path, so a re-submit cannot quietly unlink the proof a reviewer is about to read.
     *
     * @param array<string, mixed> $answers
     * @param array{name: string, mime: string, bytes: int, path: string}|null $document
     */
    public function save(
        int $userId,
        string $kind,
        string $status,
        array $answers,
        ?array $document,
        ?string $reason = null,
        ?string $requestedItem = null,
    ): RoleApplication {
        // A save that puts the application in front of a reviewer stamps the clock. A draft does not, and
        // neither does an edit of an approved application — that row's date is the day the member first asked,
        // which is the honest thing for a queue that sorts by age.
        $submittedSql = $status === 'pending' ? 'now()' : 'NULL';

        $params = [
            'u' => $userId,
            'k' => $kind,
            's' => $status,
            'a' => json_encode($answers, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
            // Both columns are NOT NULL DEFAULT '': an explicit NULL is not "no reason", it is a constraint
            // violation, so the blank is written here rather than left to the default.
            'r' => (string) ($reason ?? ''),
            'q' => (string) ($requestedItem ?? ''),
            'name' => $document['name'] ?? null,
            'mime' => $document['mime'] ?? null,
            'bytes' => $document['bytes'] ?? null,
            'path' => $document['path'] ?? null,
        ];

        // A NULL `path` in the update list means "keep the old document", which is why the four columns are
        // wrapped in COALESCE rather than assigned straight. `submitted_at` follows EXCLUDED, so a member who
        // fixes an `action_required` application and sends it again is queued by the date they sent it again.
        $row = $this->db->fetchOne(
            'INSERT INTO account.role_application (user_id, kind, status, answers, reason, requested_item,
                                                   document_name, document_mime, document_bytes, document_path,
                                                   submitted_at, created_at, updated_at)
             VALUES (:u, :k, :s, CAST(:a AS jsonb), :r, :q, :name, :mime, :bytes, :path,
                     ' . $submittedSql . ', now(), now())
             ON CONFLICT (user_id, kind) DO UPDATE
                SET status = EXCLUDED.status,
                    answers = EXCLUDED.answers,
                    reason = EXCLUDED.reason,
                    requested_item = EXCLUDED.requested_item,
                    document_name = COALESCE(EXCLUDED.document_name, account.role_application.document_name),
                    document_mime = COALESCE(EXCLUDED.document_mime, account.role_application.document_mime),
                    document_bytes = COALESCE(EXCLUDED.document_bytes, account.role_application.document_bytes),
                    document_path = COALESCE(EXCLUDED.document_path, account.role_application.document_path),
                    submitted_at = COALESCE(EXCLUDED.submitted_at, account.role_application.submitted_at),
                    updated_at = now()
             RETURNING ' . self::COLUMNS,
            $params,
        );

        return RoleApplication::fromRow($row ?? []);
    }

    /**
     * A decision. `reason` and `requested_item` are replaced wholesale rather than merged: the last thing the
     * reviewer said is the thing the member has to act on, and a stale request from an earlier round would
     * send them back for a document that is already on the file.
     */
    public function decide(
        int $id,
        string $status,
        int $decidedBy,
        ?string $reason,
        ?string $requestedItem,
    ): ?RoleApplication {
        $row = $this->db->fetchOne(
            'UPDATE account.role_application
                SET status = :s, decided_by = :b, decided_at = now(), reason = :r, requested_item = :q,
                    updated_at = now()
              WHERE id = :id
              RETURNING ' . self::COLUMNS,
            ['s' => $status, 'b' => $decidedBy, 'r' => (string) ($reason ?? ''), 'q' => (string) ($requestedItem ?? ''), 'id' => $id],
        );

        return $row === null ? null : RoleApplication::fromRow($row);
    }

    /**
     * Closing an application the member sent themselves: the status moves and the document columns go with the
     * file. Leaving the four columns behind would advertise a download that answers 404, and on a resubmission
     * COALESCE would quietly re-attach a proof the member had withdrawn.
     */
    public function withdraw(int $id): void
    {
        $this->db->execute(
            'UPDATE account.role_application
                SET status = :s, document_path = NULL, document_mime = NULL, document_bytes = NULL,
                    document_name = NULL, updated_at = now()
              WHERE id = :id',
            ['s' => 'withdrawn', 'id' => $id],
        );
    }

    /**
     * The queue. `kind` and `status` are both optional because the ops desk opens on one tab — pending host
     * applications — and every filter on that tab has to be expressible in a single call.
     *
     * @return list<RoleApplication>
     */
    public function queue(string $kind = '', string $status = '', int $limit = 50, int $offset = 0): array
    {
        $clauses = [];
        $params = ['limit' => max(1, min($limit, 200)), 'offset' => max(0, $offset)];
        if ($kind !== '' && in_array($kind, RoleApplication::KINDS, true)) {
            $clauses[] = 'kind = :kind';
            $params['kind'] = $kind;
        }
        if ($status !== '' && in_array($status, RoleApplication::STATUSES, true)) {
            $clauses[] = 'status = :status';
            $params['status'] = $status;
        }
        // The default view is the work list, not the archive: nobody opens a queue to read decisions. It applies
        // beside a `kind` filter as well, or the ops tab that reads "Service provider · needs a decision" would
        // answer with every provider application that has ever existed — the opposite of what it names.
        if ($status === '') {
            $clauses[] = "status IN ('pending','action_required')";
        }

        $where = $clauses === [] ? '' : ' WHERE ' . implode(' AND ', $clauses);
        $rows = $this->db->fetchAll(
            'SELECT ' . self::COLUMNS . ' FROM account.role_application' . $where
            . ' ORDER BY created_at ASC LIMIT :limit OFFSET :offset',
            $params,
        );

        return array_map(static fn (array $row): RoleApplication => RoleApplication::fromRow($row), $rows);
    }

    /** @return array<string, int> status => count, for the queue's tab badges */
    public function counts(string $kind = ''): array
    {
        $params = [];
        $where = '';
        if ($kind !== '' && in_array($kind, RoleApplication::KINDS, true)) {
            $where = ' WHERE kind = :kind';
            $params['kind'] = $kind;
        }
        $rows = $this->db->fetchAll(
            'SELECT status, count(*)::int AS n FROM account.role_application' . $where . ' GROUP BY status',
            $params,
        );

        $counts = array_fill_keys(RoleApplication::STATUSES, 0);
        foreach ($rows as $row) {
            $counts[(string) $row['status']] = (int) $row['n'];
        }

        return $counts;
    }
}
