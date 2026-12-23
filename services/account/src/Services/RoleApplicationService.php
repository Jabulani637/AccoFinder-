<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\ApplicationStorage;
use AccoFinder\Core\Config;
use AccoFinder\Core\Crypto;
use AccoFinder\Core\Database;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Logger;
use AccoFinder\Core\ServiceUrls;
use AccoFinder\Core\ValidationException;
use AccoFinder\Models\RoleApplication;
use AccoFinder\Models\User;
use AccoFinder\Repositories\RoleApplicationRepository;
use AccoFinder\Repositories\UserRepository;

/**
 * Applying for a desk, and deciding about it.
 *
 * This is the class the redesign turns on. Before it, "who are you on AccoFinder" was answered at sign-up by a
 * radio button, which meant the platform's most consequential facts — does this person control the property
 * they are advertising, do they actually fix boilers — were collected at the worst possible moment (the first
 * ten seconds, when nobody has a document to hand) and never checked.
 *
 * Two rules hold the whole thing together:
 *
 * 1. **A grant is only ever written here.** `account.users.can_host` / `can_provider` have exactly one writer,
 *    so an approval can be explained by one row in `account.role_application` and nothing else. That is also
 *    why the decision and the grant share a transaction: a member who was told "approved" and then bounced by
 *    a gate is worse than a member kept waiting.
 * 2. **The legacy `role` mirror never contradicts a grant.** Approving a host moves a plain member's role to
 *    `landlord`, because services still gate on that column. Nothing here sets a role back for the sake of
 *    tidiness — but every word this class minted follows the grants it was minted from: a suspension clears it,
 *    and a revocation that leaves the member holding the *other* desk repoints the word to that desk rather than
 *    abandoning it. The reason is `capabilities()`, which answers `host` from `can_host` and only falls back to
 *    `role = 'landlord'` when the read never selected the column: a landlord row predating the grant columns must
 *    still read as a host, and a landlord row whose grant was withdrawn must not. An uncleared word makes that
 *    fallback outrank a reviewer's "stop": the member who lost their provider grant keeps reading as a provider to
 *    every gate in brief §3 (that was §11.4). The mirror is deleted in the last phase, once every gate reads
 *    capabilities.
 */
final class RoleApplicationService
{
    /** What each reviewer action writes into `role_application.status`. */
    private const ACTIONS = [
        'approve' => 'approved',
        'request' => 'action_required',
        'decline' => 'declined',
        'suspend' => 'suspended',
    ];

    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly RoleApplicationRepository $applications,
        private readonly UserRepository $users,
        private readonly Crypto $crypto,
        private readonly ApplicationStorage $storage,
        private readonly MailerInterface $mailer,
        private readonly ServiceUrls $urls,
        private readonly Logger $logger,
    ) {
    }

    /**
     * Everything this member has applied for, in the shape the account pages and the mart's profile cards read.
     *
     * @return array<string, mixed>
     */
    public function mine(User $user): array
    {
        $rows = $this->applications->forUserAll($user->id);
        $out = [];
        foreach (RoleApplication::KINDS as $kind) {
            $found = null;
            foreach ($rows as $row) {
                if ($row->kind === $kind) {
                    $found = $row;
                    break;
                }
            }
            $out[$kind] = $this->describe($kind, $found);
        }

        return $out;
    }

    /**
     * The state of one desk, including the state of never having asked — which is its own answer, because it
     * is the one a "Become a host" card has to render.
     *
     * @return array<string, mixed>
     */
    public function describe(string $kind, ?RoleApplication $application): array
    {
        return [
            'kind' => $kind,
            'state' => $application === null ? 'not_started' : $application->status,
            'application' => $application?->toMemberArray(),
            'may_submit' => $application === null || $application->mayReapply($this->reapplyCooldownDays()),
        ];
    }

    public function view(User $user, string $kind): RoleApplication
    {
        $this->requireKind($kind);
        $application = $this->applications->forUser($user->id, $kind);
        if ($application === null) {
            throw HttpException::notFound('You have not started a ' . $kind . ' application yet.');
        }

        return $application;
    }

    /**
     * POST /api/applications/{kind}.
     *
     * A submission is a *pending* application by default. `draft` exists so a long form with a document
     * attached can be saved on a phone that loses signal, but a draft grants nothing and never reaches the
     * queue, which is why the button that produces one says "Save for later" and not "Submit".
     *
     * @param array<string, mixed> $input
     * @param array<string, mixed> $files
     * @return array<string, mixed>
     */
    public function submit(User $user, string $kind, array $input, array $files, bool $asDraft = false): array
    {
        $this->requireKind($kind);
        if (!$user->isVerified) {
            throw new HttpException(
                403,
                'account_unverified',
                'Confirm your account first — we only review an application from a member who proved their address.',
            );
        }

        $existing = $this->applications->forUser($user->id, $kind);
        if ($existing !== null && !$existing->mayReapply($this->reapplyCooldownDays())) {
            throw new HttpException(
                409,
                'application_open',
                $existing->status === 'suspended'
                    ? 'This desk was suspended. Speak to AccoFinder staff before applying again.'
                    : 'Your application is already with us — the status is "' . $existing->status . '".',
            );
        }

        $sealed = $existing !== null && isset($existing->answers['id_number_enc']);
        $errors = $kind === 'host'
            ? RoleApplication::validateHost($input, $sealed)
            : RoleApplication::validateProvider($input, $sealed);
        if ($asDraft) {
            // A draft is a half-filled form, so the only rule it has to satisfy is that it is not empty.
            $errors = [];
        }
        // Asked before the file is written, and the reason is POPIA rather than tidiness: a form that fails its
        // own rules must not leave a deed on this disk, because no row would point at it and nothing would ever
        // read it or remove it. The member who types the wrong ID number should not cost us their document.
        $hasUpload = self::uploaded($files);
        if (!$asDraft && $kind === 'host' && !$hasUpload && ($existing === null || $existing->documentPath === null)) {
            $errors['document'] = 'Attach the document that proves the right to let this place.';
        }
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $document = $hasUpload ? $this->storeUpload($user, $kind, $files, $existing) : null;

        $answers = RoleApplication::answersFor($kind, $input);
        $number = preg_replace('/\s/', '', (string) ($input['id_number'] ?? '')) ?? '';
        if ($number !== '' && $this->crypto->configured()) {
            $answers['id_number_enc'] = $this->crypto->encrypt($number, 'user:' . $user->id);
        } elseif ($existing !== null && isset($existing->answers['id_number_enc'])) {
            // Re-saving without retyping the number keeps the sealed one, exactly as account.tenant_profiles
            // does: an empty field means "unchanged", never "erase what the person proved months ago". The
            // two display columns come with it, because a queue row that says "ID on file" but shows nothing
            // is worse than one that admits the number was never given.
            $answers['id_number_enc'] = $existing->answers['id_number_enc'];
            foreach (['id_type', 'id_length', 'id_last4'] as $carried) {
                if (trim((string) ($answers[$carried] ?? '')) === '' && isset($existing->answers[$carried])) {
                    $answers[$carried] = $existing->answers[$carried];
                }
            }
        }

        $status = $asDraft ? 'draft' : 'pending';
        if ($existing !== null && $existing->isApproved()) {
            // The desk is already granted, and editing the answers that earned it does not take it away. Putting
            // the row back to 'pending' would show a member a queue status while their portal is wide open, and
            // would ask a reviewer to approve somebody they already approved — the account-level decision is
            // once per account (brief §1); it is the listings that are reviewed again.
            $status = 'approved';
        }
        $saved = $this->applications->save(
            $user->id,
            $kind,
            $status,
            $answers,
            $document,
            // A resubmission answers its own outstanding question, so the old one goes with the old reason.
            null,
            null,
        );

        $this->logger->info('role application ' . ($existing === null ? 'created' : 'resubmitted')
            . ' id=' . $saved->id . ' user=' . $user->id . ' kind=' . $kind . ' status=' . $status);

        if ($status === 'pending') {
            $this->notifyApplicant($user, $saved, 'submitted');
        }

        return ['application' => $saved->toMemberArray()];
    }

    /**
     * POST /api/applications/{kind}/withdraw.
     *
     * Withdrawal is the member's own decision, and it is the one case where holding the document has no
     * purpose left in it: nobody is going to review it. It is therefore deleted rather than archived.
     *
     * @return array<string, mixed>
     */
    public function withdraw(User $user, string $kind): array
    {
        $this->requireKind($kind);
        $application = $this->applications->forUser($user->id, $kind);
        if ($application === null) {
            throw HttpException::notFound('You have not started a ' . $kind . ' application yet.');
        }
        if ($application->isApproved()) {
            throw new HttpException(409, 'grant_held', 'You already hold this desk — closing the application will not remove it. Ask AccoFinder staff if the desk should be removed.');
        }
        if (!$application->isOpen()) {
            throw new HttpException(409, 'application_closed', 'This application is already ' . $application->status . '.');
        }

        $this->applications->withdraw($application->id);
        $this->storage->discard($application->documentPath);
        $fresh = $this->applications->forUser($user->id, $kind);

        $this->logger->info('role application withdrawn id=' . $application->id . ' user=' . $user->id
            . ' kind=' . $kind);

        return ['application' => $fresh?->toMemberArray()];
    }

    /**
     * GET /api/applications/{kind}/document — the applicant's own proof, and only theirs.
     *
     * @return array{path: string, name: string, mime: string}
     */
    public function memberDocument(User $user, string $kind): array
    {
        $application = $this->view($user, $kind);
        if ($application->documentPath === null) {
            throw HttpException::notFound('No document is attached to this application.');
        }
        $found = $this->storage->read($application->documentPath);
        if ($found === null) {
            throw HttpException::notFound('That document is no longer on file.');
        }

        return ['path' => $found['path'], 'name' => (string) $application->documentName, 'mime' => (string) $application->documentMime];
    }

    // ------------------------------------------------------------------ the queue (internal)

    /**
     * @return array{applications: list<array<string, mixed>>, counts: array<string, int>}
     */
    public function queue(string $kind = '', string $status = '', int $limit = 50, int $offset = 0): array
    {
        $rows = $this->applications->queue($kind, $status, $limit, $offset);
        $names = $this->applicantNames(array_map(static fn (RoleApplication $r): int => $r->userId, $rows));

        return [
            'applications' => array_map(static function (RoleApplication $row) use ($names): array {
                return $row->toQueueRow() + ['applicant' => $names[$row->userId] ?? null];
            }, $rows),
            'counts' => $this->applications->counts($kind),
        ];
    }

    /**
     * GET /api/internal/applications/:id — one application, as a reviewer sees it.
     *
     * @return array<string, mixed>
     */
    public function detail(int $id): array
    {
        $application = $this->applications->find($id);
        if ($application === null) {
            throw HttpException::notFound('No such application.');
        }
        $names = $this->applicantNames([$application->userId]);

        return $application->toQueueRow() + ['applicant' => $names[$application->userId] ?? null];
    }

    /**
     * @return array{path: string, name: string, mime: string}
     */
    public function reviewDocument(int $id): array
    {
        $application = $this->applications->find($id);
        if ($application === null || $application->documentPath === null) {
            throw HttpException::notFound('No document is attached to this application.');
        }
        $found = $this->storage->read($application->documentPath);
        if ($found === null) {
            throw HttpException::notFound('That document is no longer on file.');
        }

        return ['path' => $found['path'], 'name' => (string) $application->documentName, 'mime' => (string) $application->documentMime];
    }

    /**
     * POST /api/internal/applications/:id/decide — the only door from "applied" to "allowed".
     *
     * @return array<string, mixed>
     */
    public function decide(int $id, string $action, int $reviewerId, ?string $reason, ?string $requestedItem): array
    {
        $application = $this->applications->find($id);
        if ($application === null) {
            throw HttpException::notFound('No such application.');
        }
        $decision = self::ACTIONS[$action] ?? null;
        if ($decision === null) {
            throw new ValidationException(['action' => 'A decision is one of: approve, request, decline, suspend.']);
        }
        $errors = [];
        if ($action === 'decline' && trim((string) $reason) === '') {
            // The rule staff already holds itself to for rejected listings: a refusal the member cannot read
            // is not a refusal, it is a closed door.
            $errors['reason'] = 'A decline needs a reason the applicant can act on.';
        }
        if ($action === 'request' && trim((string) $requestedItem) === '') {
            $errors['requested_item'] = 'Say what is missing, or the member cannot send it.';
        }
        if ($errors !== []) {
            throw new ValidationException($errors);
        }
        if (!in_array($application->status, ['pending', 'action_required', 'approved', 'draft'], true)) {
            throw new HttpException(409, 'application_closed', 'This application is ' . $application->status . ' and cannot be decided again.');
        }

        $user = $this->users->findById($application->userId);
        if ($user === null) {
            throw HttpException::notFound('The applicant this application belongs to is gone.');
        }

        // A decline that lands on a member who holds the desk takes the desk with it. The row's own status is not
        // the test: somebody approved who then sent an edited form is `pending` again while their portal is still
        // open, and a queue reading "declined" over a live desk is the one state pair a dispute about a bad
        // tenant or a botched job cannot survive.
        $held = $application->kind === 'host' ? $user->hosts() : $user->provides();
        $decided = $this->db->transaction(function () use ($application, $decision, $action, $id, $reviewerId, $reason, $requestedItem, $user, $held): ?RoleApplication {
            $row = $this->applications->decide($id, $decision, $reviewerId, $reason, $requestedItem);
            if ($row === null) {
                return null;
            }
            if ($action === 'approve') {
                $this->grant($user, $application->kind);
            } elseif ($action === 'suspend' || ($action === 'decline' && $held)) {
                $this->revoke($user, $application->kind);
            }

            return $row;
        });

        if ($decided === null) {
            throw HttpException::notFound('No such application.');
        }

        $this->logger->info('role application decided id=' . $id . ' user=' . $application->userId
            . ' kind=' . $application->kind . ' action=' . $action . ' by=' . $reviewerId);
        $this->notifyApplicant($user, $decided, $held && $action === 'decline' ? 'revoked' : $action);

        return [
            'application' => $decided->toQueueRow(),
            'user' => $this->users->findById($application->userId)?->toSessionArray(),
        ];
    }

    /**
     * Turns the desk on, and mirrors it into `role` for the gates that predate grants.
     *
     * The mirror is guarded by `role === 'seeker'` on purpose: an account that is already `agency` or
     * `manager` keeps that value, because their role carries an invitation to a building that the capability
     * list cannot express. Overwriting it would silently move an operations user into the landlord desk.
     *
     * The one word that *is* repointed is the other desk's mirror, on an account that no longer holds that desk.
     * Approving a host who is only a host should not leave the row reading `role = 'provider'`, which is what a
     * revocation made before this class repointed words left behind — and while that word stands, `capabilities()`
     * hands the member a provider desk nobody approved. Repairing it here means the stale rows from that era are
     * fixed by the next decision instead of by a data migration.
     */
    private function grant(User $user, string $kind): void
    {
        $this->users->setCapabilities($user->id, [$kind === 'host' ? 'host' : 'provider' => true]);
        $mirror = $kind === 'host' ? 'landlord' : 'provider';
        $other = $kind === 'host' ? 'provider' : 'landlord';
        $otherHeld = $kind === 'host' ? $user->provides() : $user->hosts();
        if ($user->role === 'seeker' || ($user->role === $other && !$otherHeld)) {
            $this->users->setRole($user->id, $mirror);
        }
    }

    /**
     * Turns the desk off — and turns off the door with it.
     *
     * `User::capabilities()` reads `host` from `can_host`, falling back to `role = 'landlord'` only for a row that
     * was never selected with the grant column — a landlord written before the columns exist must not read as a
     * member who lost their desk. That widening is a migration fallback, and a fallback cannot outrank a
     * reviewer's explicit "suspend". So the role has to be considered here, or a suspended host keeps publishing
     * the capability every gate in brief §3 tests and walks straight back into the portal. Even where the column
     * alone decides, an uncorrected word is a lie in the register and in every log line that prints it.
     *
     * Which role writes this class is knowable: `grant()` only ever sets a role, and only to one of these two
     * mirror words. So a role still equal to the desk being closed is either the mirror this class minted or the
     * old sign-up radio's self-declaration, and neither of those survives the reviewer closing the desk. What it
     * becomes depends on whether the member keeps the other desk: the word follows the grant that is still open,
     * because leaving it pointing at the closed one would contradict `can_host` / `can_provider` — the exact
     * state brief §11.4 documented and §3 forbids. A role that says anything else (staff, agency, manager) is
     * untouched: it vouches for an invitation, not for a desk.
     */
    private function revoke(User $user, string $kind): void
    {
        $this->users->setCapabilities($user->id, [$kind === 'host' ? 'host' : 'provider' => false]);
        $mirror = $kind === 'host' ? 'landlord' : 'provider';
        $other = $kind === 'host' ? 'provider' : 'landlord';
        $otherHeld = $kind === 'host' ? $user->provides() : $user->hosts();
        if ($user->role === $mirror) {
            $this->users->setRole($user->id, $otherHeld ? $other : 'seeker');
        }
    }

    /**
     * Was a file actually sent? A form part with no file behind it arrives as an entry with `error=4`, so the
     * upload field's presence proves nothing; this is the question the document rule needs answered before
     * anything is written to disk.
     *
     * @param array<string, mixed> $files
     */
    private static function uploaded(array $files): bool
    {
        $file = $files['document'] ?? null;

        return is_array($file) && ($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_NO_FILE;
    }

    /**
     * The upload, if there is one. A submission without a file part keeps whatever is already stored, which is
     * what makes an `action_required` round-trip possible: the member fixes the two fields that were wrong and
     * does not have to find the deed again.
     *
     * @param array<string, mixed> $files
     * @return array{name: string, mime: string, bytes: int, path: string}|null
     */
    private function storeUpload(User $user, string $kind, array $files, ?RoleApplication $existing): ?array
    {
        $file = $files['document'] ?? null;
        if (!is_array($file) || ($file['error'] ?? UPLOAD_ERR_NO_FILE) === UPLOAD_ERR_NO_FILE) {
            return null;
        }
        $stored = $this->storage->store($user->id, $kind, $file);
        // A replaced proof is a replaced file: the old one has no purpose once the new one is on the row, and
        // leaving it would mean the applicant's documents outlive the application they were sent for.
        if ($existing !== null && $existing->documentPath !== null && $existing->documentPath !== $stored['path']) {
            $this->storage->discard($existing->documentPath);
        }

        return $stored;
    }

    /**
     * The applicant block a reviewer reads alongside the answers.
     *
     * Two things are carried here that the member never typed into the form: the contact details on file, and
     * whether the account already holds this desk. The second is the one that matters — a reviewer deciding a
     * second host application from an approved landlord is not deciding whether to let them in, they are deciding
     * whether to close the portal that member is standing in. Nothing in `answers` says so, and ops may not read
     * the member table to find out (brief §8), so the queue learns it from here.
     *
     * @param list<int> $ids
     * @return array<int, array<string, mixed>>
     */
    private function applicantNames(array $ids): array
    {
        $ids = array_values(array_unique(array_filter($ids)));
        if ($ids === []) {
            return [];
        }
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $rows = $this->db->fetchAll(
            'SELECT id, full_name, email, phone, can_host, can_provider FROM account.users WHERE id IN (' . $placeholders . ')',
            array_map(static fn (int $id): int => $id, $ids),
        );

        $out = [];
        foreach ($rows as $row) {
            $out[(int) $row['id']] = [
                'full_name' => (string) $row['full_name'],
                'email' => (string) $row['email'],
                'phone' => $row['phone'] ?? null,
                'can_host' => self::held($row['can_host'] ?? null),
                'can_provider' => self::held($row['can_provider'] ?? null),
            ];
        }

        return $out;
    }

    /**
     * A pg boolean in whichever shape the driver handed it over: a real bool on a native prepare, 't' when the
     * value came through text. Anything else — including 'f' and null — means the desk is not held.
     */
    private static function held(mixed $value): bool
    {
        return in_array(strtolower(trim((string) $value)), ['1', 't', 'true'], true);
    }

    /**
     * One mail per outcome, because the outcome is the thing the member is waiting for and a screen they have
     * to remember to return to is not a notification.
     *
     * Sent from the account service rather than services/notify: this transport is already wired, already
     * authenticated (Brevo) and already carries this platform's from-address, and a decision mail is about an
     * account rather than about a listing.
     */
    private function notifyApplicant(User $user, RoleApplication $application, string $moment): void
    {
        $label = $application->kind === 'host' ? 'host' : 'service provider';
        $desk = $application->kind === 'host' ? 'portal' : 'provider';
        $link = $this->urls->url('web') . '/become-' . ($application->kind === 'host' ? 'host' : 'provider');

        [$subject, $body] = match ($moment) {
            'submitted' => [
                'We have your AccoFinder ' . $label . ' application',
                'Thanks — your application to join AccoFinder as a ' . $label . ' is with us'
                . ' (reference #' . $application->id . '). A reviewer decides it by hand, usually within '
                . $this->slaWords() . ' of it arriving. Watch it at ' . $this->urls->url('web')
                . '/desk-applications, or add anything we are missing from ' . $link
                . '. You will hear by email either way.',
            ],
            'approve' => [
                'You are approved as an AccoFinder ' . $label,
                'Good news: your application is approved and your ' . $label . ' desk is open.'
                . ' Sign in at ' . $this->urls->url('account') . ' and go to ' . $this->urls->url($desk)
                . ' to start. Your first step is to ' . ($application->kind === 'host'
                    ? 'add your first property, which is reviewed on its own.'
                    : 'confirm your trades and areas in your provider profile.'),
            ],
            'request' => [
                'One more thing for your AccoFinder application',
                'We can decide your application as soon as we have: ' . trim((string) $application->requestedItem) . '.'
                . ' Open ' . $link . ', attach or correct it, and send it again — it comes back to the same reviewer.',
            ],
            'decline' => [
                'About your AccoFinder ' . $label . ' application',
                'We could not approve this application. The reason we recorded is: '
                . trim((string) $application->reason) . '.'
                . ' You may apply again after ' . $this->reapplyCooldownDays() . ' days at ' . $link
                . ', and if you believe we got it wrong, reply to this mail.',
            ],
            'suspend' => [
                'Your AccoFinder ' . $label . ' desk is suspended',
                trim((string) $application->reason) !== ''
                    ? 'Reason: ' . trim((string) $application->reason) . '.'
                    : 'The desk has been closed following a review.'
                . ' Your AccoFinder account itself still works for renting. Speak to AccoFinder staff to discuss this.',
            ],
            // A decline that arrived on an already-approved account: the member had the desk, so this mail has
            // to say it is closing, not that an application failed.
            'revoked' => [
                'Your AccoFinder ' . $label . ' desk has been closed',
                'Following a review we have closed your ' . $label . ' desk, so it is no longer open from your'
                . ' account. The reason we recorded is: ' . trim((string) $application->reason) . '.'
                . ' Your AccoFinder account still works for renting. You may apply again after '
                . $this->reapplyCooldownDays() . ' days at ' . $link
                . ', and if you believe we got it wrong, reply to this mail.',
            ],
            default => [null, null],
        };

        if ($subject === null || $user->email === '') {
            return;
        }

        $sent = @$this->mailer->send($user->email, $subject, $body, [
            'template' => 'role_application_' . $moment,
            'user_id' => $user->id,
            'kind' => $application->kind,
        ]);
        if (!$sent) {
            // A decision that never reached the applicant is the failure mode a queue has to be able to see.
            $this->logger->warn('decision mail not delivered for application ' . $application->id . ' (' . $moment . ')');
        }
    }

    /**
     * The wait in the words a member reads, derived from the same setting the deadline is computed from, so the
     * promise in an email cannot drift from the clock the reviewer's queue is sorted by. Three hours reads as
     * "2-3 hours"; one reads as "the same hour".
     */
    private function slaWords(): string
    {
        $hours = $this->roleSlaHours();

        return $hours <= 1 ? 'the same hour' : (int) max(1, round($hours * 0.66)) . '-' . $hours . ' hours';
    }

    /** Shared key with web and ops: one window, three services, no second source of truth. */
    private function roleSlaHours(): int
    {
        return max(1, $this->config->int('CF_ROLE_SLA_HOURS', 3));
    }

    private function reapplyCooldownDays(): int
    {
        return max(0, $this->config->int('CF_ROLE_REAPPLY_DAYS', 30));
    }

    private function requireKind(string $kind): void
    {
        if (!in_array($kind, RoleApplication::KINDS, true)) {
            throw HttpException::notFound('An application is either host or provider.');
        }
    }
}
