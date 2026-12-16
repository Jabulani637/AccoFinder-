<?php

declare(strict_types=1);

namespace AccoFinder\Models;

use AccoFinder\Core\Text;

/**
 * One row that is both the application and the grant for a desk (brief §3).
 *
 * The shape is copied from `ops.mandate`, which already carries proposed → active → declined → revoked in a
 * single record: a desk a person applies for and then loses is one relationship, not two, and splitting it
 * across an applications table and a grants table is how a platform ends up with an approved application
 * nobody ever granted.
 *
 * `answers` holds the form verbatim because the audit trail has to be the form. Two things are deliberately
 * not held in the clear inside it: `id_number_enc`, which is the national ID sealed with the applicant's own
 * key (Core/Crypto, context `user:<id>` — the same treatment account.tenant_profiles gives the number a
 * landlord sees when deciding a rental application), and the document itself, which lives on disk under
 * `document_path` and is only ever served back through a session check. A reviewer sees the kind of ID, its
 * length and its last digits; that is enough to compare a title deed against, and it is not an identity
 * number in a queue screen.
 */
final class RoleApplication
{
    public const KINDS = ['host', 'provider'];

    public const STATUSES = [
        'draft', 'pending', 'action_required', 'approved', 'declined', 'withdrawn', 'suspended',
    ];

    /** A live application: the member has something outstanding with us, or we with them. */
    public const OPEN = ['draft', 'pending', 'action_required'];

    public const CAPACITIES = ['owner', 'family', 'agent'];

    public const PROPERTY_KINDS = [
        'students_residence', 'back_room', 'whole_flat', 'guest_house', 'estate_unit', 'multiple',
    ];

    public const ID_TYPES = ['sa_id', 'passport', 'refugee_permit'];

    /** Which proof establishes the right to let, per who is asking (brief §5). */
    public const DOCUMENT_TYPES = ['title_deed', 'offer_to_purchase', 'rates_account', 'let_mandate'];

    public const DOCUMENT_KIND_BY_CAPACITY = [
        'owner' => ['title_deed', 'offer_to_purchase', 'rates_account'],
        'family' => ['title_deed', 'rates_account', 'let_mandate'],
        'agent' => ['let_mandate', 'title_deed'],
    ];

    /** Plain-text answers and the ceiling each one carries. */
    private const HOST_STRINGS = [
        'legal_name' => 120, 'nationality' => 60, 'city' => 80, 'suburb' => 80, 'province' => 60,
        'management_note' => 500, 'whatsapp_name' => 80,
    ];

    private const PROVIDER_STRINGS = [
        'business_name' => 140, 'contact_name' => 120, 'company_registration' => 60, 'tax_reference' => 40,
        'description' => 800, 'whatsapp_name' => 80,
    ];

    private const PHONE_PATTERN = '/^\+?[0-9][0-9\s\-()]{5,19}$/';

    /** The age window an ID's birth digits have to fall inside (see birthDateLooksReal). */
    private const MINIMUM_AGE = 18;
    private const MAXIMUM_AGE = 100;

    /**
     * @param array<string, mixed> $answers
     */
    public function __construct(
        public readonly int $id,
        public readonly int $userId,
        public readonly string $kind,
        public readonly string $status,
        public readonly array $answers = [],
        public readonly ?string $documentPath = null,
        public readonly ?string $documentMime = null,
        public readonly int $documentBytes = 0,
        public readonly ?string $documentName = null,
        public readonly ?string $submittedAt = null,
        public readonly ?int $decidedBy = null,
        public readonly ?string $decidedAt = null,
        public readonly ?string $reason = null,
        public readonly ?string $requestedItem = null,
        public readonly ?string $createdAt = null,
        public readonly ?string $updatedAt = null,
    ) {
    }

    /** @param array<string, mixed> $row */
    public static function fromRow(array $row): self
    {
        $answers = $row['answers'] ?? [];
        if (is_string($answers)) {
            $answers = json_decode($answers, true) ?: [];
        }

        return new self(
            (int) ($row['id'] ?? 0),
            (int) ($row['user_id'] ?? 0),
            (string) ($row['kind'] ?? 'host'),
            (string) ($row['status'] ?? 'draft'),
            is_array($answers) ? $answers : [],
            self::textOrNull($row['document_path'] ?? null),
            self::textOrNull($row['document_mime'] ?? null),
            (int) ($row['document_bytes'] ?? 0),
            self::textOrNull($row['document_name'] ?? null),
            self::textOrNull($row['submitted_at'] ?? null),
            isset($row['decided_by']) ? (int) $row['decided_by'] : null,
            self::textOrNull($row['decided_at'] ?? null),
            self::textOrNull($row['reason'] ?? null),
            self::textOrNull($row['requested_item'] ?? null),
            self::textOrNull($row['created_at'] ?? null),
            self::textOrNull($row['updated_at'] ?? null),
        );
    }

    private static function textOrNull(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if ($value instanceof \DateTimeInterface) {
            return $value->format('c');
        }

        return (string) $value;
    }

    public function isOpen(): bool
    {
        return in_array($this->status, self::OPEN, true);
    }

    public function isApproved(): bool
    {
        return $this->status === 'approved';
    }

    /**
     * May this person start again?
     *
     * A decline is not permanent, and treating it as one would turn a missing document into a lost customer.
     * Thirty days is the pause that makes reapplying a real second attempt rather than an attempt to wear the
     * queue down; a suspension is different in kind — it follows conduct, and only staff can end it.
     */
    public function mayReapply(?int $cooldownDays = 30): bool
    {
        // A draft is a form somebody started, so they may come back and finish it. `action_required` is a
        // question we asked them, and refusing the answer would strand the one round-trip the status exists for.
        if ($this->status === 'draft' || $this->status === 'action_required') {
            return true;
        }
        // Pending is in front of a reviewer. Editing it there is how an application changes underneath the
        // person reading it, so the member is pointed at their status page instead of the form.
        if ($this->status === 'pending') {
            return false;
        }
        // A suspension follows conduct, and only staff end it.
        if ($this->status === 'suspended') {
            return false;
        }
        if ($this->status === 'approved' || $this->status === 'withdrawn') {
            return true;
        }
        if ($cooldownDays === null) {
            return true;
        }
        if ($this->decidedAt === null) {
            return true;
        }

        $decided = strtotime($this->decidedAt);

        return $decided === false || $decided <= (time() - $cooldownDays * 86400);
    }

    /**
     * What the applicant sees. `answers` comes back because the form has to reopen where it was left, but the
     * sealed ID envelope does not: the applicant proved the number once, and a screen that re-echoes it is a
     * screen that keeps sending it.
     *
     * @return array<string, mixed>
     */
    public function toMemberArray(): array
    {
        $answers = $this->answers;
        unset($answers['id_number_enc']);

        return [
            'id' => $this->id,
            'kind' => $this->kind,
            'status' => $this->status,
            'answers' => $answers,
            'submitted_at' => $this->submittedAt,
            'decided_at' => $this->decidedAt,
            'reason' => $this->reason,
            'requested_item' => $this->requestedItem,
            'document' => $this->documentName === null ? null : [
                'name' => $this->documentName,
                'mime' => $this->documentMime,
                'bytes' => $this->documentBytes,
                // The applicant's own upload, returned to them by path on their own host.
                'url' => '/api/applications/' . $this->kind . '/document',
            ],
            'may_reapply' => $this->mayReapply(),
        ];
    }

    /**
     * What the reviewer sees: the form, the applicant's name, and an ID reduced to what a document can be
     * checked against. The envelope and the full number are absent because the queue is read many times by
     * people whose job is one comparison, and POPIA is a purpose-limitation rule rather than a formatting one.
     *
     * @return array<string, mixed>
     */
    public function toQueueRow(): array
    {
        $answers = $this->answers;
        $idType = (string) ($answers['id_type'] ?? '');
        unset($answers['id_number_enc']);

        return [
            'id' => $this->id,
            'user_id' => $this->userId,
            'kind' => $this->kind,
            'status' => $this->status,
            'answers' => $answers,
            'id_summary' => [
                'type' => $idType,
                'last4' => (string) ($answers['id_last4'] ?? ''),
                'masked' => self::maskId($idType, (string) ($answers['id_length'] ?? '0'), (string) ($answers['id_last4'] ?? '')),
            ],
            'document' => $this->documentName === null ? null : [
                'name' => $this->documentName,
                'mime' => $this->documentMime,
                'bytes' => $this->documentBytes,
                'kind' => (string) ($answers['document_kind'] ?? ''),
            ],
            'submitted_at' => $this->submittedAt,
            'decided_at' => $this->decidedAt,
            'decided_by' => $this->decidedBy,
            'reason' => $this->reason,
            'requested_item' => $this->requestedItem,
            'created_at' => $this->createdAt,
        ];
    }

    private static function maskId(string $type, string $length, string $last4): string
    {
        if ($type === '' || $length === '') {
            return '';
        }
        $digits = max(0, (int) $length - strlen($last4));

        return str_repeat('•', min(12, max(4, $digits))) . $last4;
    }

    /**
     * The host form (brief §5). Every rule here exists because the reviewer would otherwise have to ask: a
     * Luhn failure means the number cannot be a South African ID, and a capacity with no matching document
     * type means the applicant has not proven the right to let the place.
     *
     * @param array<string, mixed> $input
     * @return array<string, string> field => first message
     */
    public static function validateHost(array $input, bool $alreadySealed = false): array
    {
        $errors = [];

        $legalName = trim((string) ($input['legal_name'] ?? ''));
        if ($legalName === '') {
            $errors['legal_name'] = 'Enter your name exactly as it appears on your ID.';
        } elseif (strlen($legalName) > self::HOST_STRINGS['legal_name']) {
            $errors['legal_name'] = 'That name is too long.';
        }

        // A member whose number is already sealed is not asked to name the kind of it again on every edit: the
        // envelope carries the type with it, and re-asking is how a status page ends up blocking a save that
        // changed nothing but a suburb.
        if (!($alreadySealed && trim((string) ($input['id_type'] ?? '')) === '')) {
            $errors += self::oneOf($input, 'id_type', self::ID_TYPES, 'Choose the kind of identification you hold.');
        }

        $errors += self::oneOf($input, 'capacity', self::CAPACITIES, 'Say whether you own the place or are authorised to let it.')
            + self::oneOf($input, 'property_kind', self::PROPERTY_KINDS, 'Choose the kind of place.')
            + self::oneOf($input, 'document_kind', self::DOCUMENT_TYPES, 'Choose which document you are attaching.');

        $errors += self::checkIdNumber($input, $alreadySealed);

        $capacity = (string) ($input['capacity'] ?? '');
        $documentKind = (string) ($input['document_kind'] ?? '');
        if ($capacity !== '' && $documentKind !== ''
            && !in_array($documentKind, self::DOCUMENT_KIND_BY_CAPACITY[$capacity] ?? [], true)) {
            $errors['document_kind'] = 'A ' . str_replace('_', ' ', $documentKind)
                . ' does not prove the right to let as a ' . $capacity . '. '
                . 'Attach one of: ' . implode(', ', self::DOCUMENT_KIND_BY_CAPACITY[$capacity] ?? []) . '.';
        }

        $mobile = trim((string) ($input['mobile'] ?? ''));
        if ($mobile === '') {
            $errors['mobile'] = 'A number that reaches you is how a provider and a tenant find you.';
        } elseif (preg_match(self::PHONE_PATTERN, $mobile) !== 1) {
            $errors['mobile'] = 'Enter a valid mobile number.';
        }

        foreach (['city' => 'Name the city.', 'suburb' => 'Name the suburb.'] as $field => $message) {
            if (trim((string) ($input[$field] ?? '')) === '') {
                $errors[$field] = $message;
            }
        }

        foreach (self::HOST_STRINGS as $field => $max) {
            if (strlen(trim((string) ($input[$field] ?? ''))) > $max) {
                $errors[$field] = ucfirst(str_replace('_', ' ', $field)) . " must be {$max} characters or fewer.";
            }
        }

        $units = (int) ($input['units'] ?? 0);
        if ($units < 1 || $units > 500) {
            $errors['units'] = 'Say roughly how many units you intend to let — between 1 and 500.';
        }

        // The same `maintenance.service_category` ids the provider form lists as `trades`, so the same shape.
        $services = self::intList($input['services'] ?? []);
        if (count($services) > 14) {
            $errors['services'] = 'Choose at most 14 services.';
        }

        $errors += self::checkConsents($input, ['host_terms', 'popia_notice', 'document_genuine']);

        return $errors;
    }

    /**
     * The provider form (brief §6). Trades are the seeded `maintenance.service_category` ids: the directory
     * matches on them and a free-text trade list would silently never match anything.
     *
     * @param array<string, mixed> $input
     * @return array<string, string>
     */
    public static function validateProvider(array $input, bool $alreadySealed = false): array
    {
        $errors = [];

        $business = trim((string) ($input['business_name'] ?? ''));
        $contact = trim((string) ($input['contact_name'] ?? ''));
        if ($business === '' && $contact === '') {
            $errors['business_name'] = 'Give the business name, or your own name if you work alone.';
        }
        if ($contact === '') {
            $errors['contact_name'] = 'Who do we speak to? Give the name of the person responsible.';
        }

        if (!($alreadySealed && trim((string) ($input['id_type'] ?? '')) === '')) {
            $errors += self::oneOf($input, 'id_type', self::ID_TYPES, 'Choose the kind of identification you hold.');
        }
        $errors += self::checkIdNumber($input, $alreadySealed);

        $mobile = trim((string) ($input['mobile'] ?? ''));
        if (preg_match(self::PHONE_PATTERN, $mobile) !== 1) {
            $errors['mobile'] = 'Enter a mobile number a job can be arranged on.';
        }

        $trades = self::intList($input['trades'] ?? []);
        if ($trades === []) {
            $errors['trades'] = 'Choose at least one trade you actually do.';
        } elseif (count($trades) > 14) {
            $errors['trades'] = 'Choose at most 14 trades.';
        }

        $areas = self::stringList($input['service_areas'] ?? []);
        if ($areas === []) {
            $errors['service_areas'] = 'Name the areas you travel to — a suburb or a city, one per line.';
        } elseif (count($areas) > 20) {
            $errors['service_areas'] = 'Twenty areas is plenty. Trim the list.';
        }

        $description = trim((string) ($input['description'] ?? ''));
        if (Text::characters($description) < 20) {
            $errors['description'] = 'Say in a line or two what you actually do. Hosts read this before they invite you.';
        }

        foreach (self::PROVIDER_STRINGS as $field => $max) {
            if (strlen(trim((string) ($input[$field] ?? ''))) > $max) {
                $errors[$field] = ucfirst(str_replace('_', ' ', $field)) . " must be {$max} characters or fewer.";
            }
        }

        $references = is_array($input['references'] ?? null) ? array_values($input['references']) : [];
        if (count($references) > 2) {
            $errors['references'] = 'Two references is the rule.';
        }
        foreach ($references as $index => $reference) {
            $name = trim((string) (is_array($reference) ? ($reference['name'] ?? '') : ''));
            $phone = trim((string) (is_array($reference) ? ($reference['phone'] ?? '') : ''));
            if ($name === '' || $phone === '') {
                $errors['references'] = 'Each reference needs a name and a number we can call.';
                break;
            }
            if (preg_match(self::PHONE_PATTERN, $phone) !== 1) {
                $errors['references'] = 'Reference ' . ((int) $index + 1) . ' has an unusable number.';
                break;
            }
        }

        if (self::truthy($input['insurance'] ?? null) && trim((string) ($input['insurance_ref'] ?? '')) === '') {
            $errors['insurance_ref'] = 'You said you carry public-liability cover — give the policy number or insurer.';
        }

        $errors += self::checkConsents($input, ['popia_notice', 'information_genuine']);

        return $errors;
    }

    /**
     * The ID number, checked then thrown away.
     *
     * Nothing here returns the number: it is validated for shape, reduced to length + last four for the
     * queue, and the caller seals the original. A South African ID is 13 digits and Luhn-checked, and its
     * first six digits are a birth date — which is the cheapest way to catch a transposition before it costs
     * somebody a week in the queue.
     *
     * @param array<string, mixed> $input
     * @param bool $alreadySealed true when this member's number is already on the row, so a blank field means
     *                            "unchanged" rather than "missing" — see the note in checkIdNumber below.
     * @return array<string, string>
     */
    private static function checkIdNumber(array $input, bool $alreadySealed = false): array
    {
        $type = (string) ($input['id_type'] ?? '');
        $number = preg_replace('/\s/', '', (string) ($input['id_number'] ?? '')) ?? '';

        if ($number === '' && $alreadySealed) {
            // An approved host who edits their suburb is not asked to retype their national ID, and a reviewer
            // who asked for one more document is not handed a form that demands the number all over again.
            // The sealed envelope stays; `account.tenant_profiles` makes the same promise for the same reason.
            return [];
        }

        if ($type === '' || $number === '') {
            return ['id_number' => 'Your ID number is what we compare the document against.'];
        }

        if ($type === 'sa_id') {
            if (preg_match('/^[0-9]{13}$/', $number) !== 1) {
                return ['id_number' => 'A South African ID is 13 digits.'];
            }
            if (!self::luhnOk($number)) {
                return ['id_number' => 'That number is not a valid South African ID — check you have not swapped two digits.'];
            }
            if (!self::birthDateLooksReal(substr($number, 0, 6), $message)) {
                return ['id_number' => $message];
            }

            return [];
        }

        if (preg_match('/^[A-Za-z0-9]{6,20}$/', $number) !== 1) {
            return ['id_number' => 'A passport or permit number is 6 to 20 letters and digits.'];
        }
        if ($type === 'passport' && trim((string) ($input['nationality'] ?? '')) === '') {
            return ['nationality' => 'Name the country that issued the passport.'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkConsents(array $input, array $keys): array
    {
        $errors = [];
        foreach ($keys as $key) {
            if (!self::truthy($input[$key] ?? null)) {
                $errors[$key] = 'Please tick the box to continue.';
            }
        }

        return $errors;
    }

    /**
     * The six leading digits of an SA ID are YYMMDD.
     *
     * The century is not encoded, which is the trap here: reading 90 as "the year 2090" rejects the majority
     * of real applicants, so instead the number is resolved to the most recent past year that carries it and
     * judged on the age that implies. An applicant must be an adult — a minor cannot sign a lease or an
     * admission agreement in this country — and the upper bound is not politeness, it catches the transposition
     * that turns 90 into 09 and would otherwise put a newborn in the host queue.
     *
     * The reason is handed back rather than returned as a boolean because an applicant who is 17 needs to be
     * told that, not pointed at a sentence about dates that would send them back over the number twice.
     */
    private static function birthDateLooksReal(string $yyMMDD, ?string &$message = null): bool
    {
        $fail = static function (string $why) use (&$message): bool {
            $message = $why;

            return false;
        };

        if (strlen($yyMMDD) !== 6 || preg_match('/^\d{6}$/', $yyMMDD) !== 1) {
            return $fail('The first six digits of an ID are a birth date, and this is not one.');
        }
        $yy = (int) substr($yyMMDD, 0, 2);
        $month = (int) substr($yyMMDD, 2, 2);
        $day = (int) substr($yyMMDD, 4, 2);
        // 2000 is a leap year, so a 29 February ID passes the only check that is genuinely about the calendar.
        if (!checkdate($month, $day, 2000)) {
            return $fail('The month and day in the first six digits do not make a real date — check for two swapped digits.');
        }

        $thisYear = (int) date('Y');
        $year = 2000 + $yy;
        if ($year > $thisYear) {
            $year -= 100;
        }
        if ($year > $thisYear - self::MINIMUM_AGE) {
            return $fail('An AccoFinder host or provider must be 18 or older, and this ID reads as born in ' . $year . '.');
        }
        if ($year < $thisYear - self::MAXIMUM_AGE) {
            return $fail('This ID reads as born in ' . $year . ', which is more than a hundred years ago. Check the digits.');
        }

        return true;
    }

    private static function luhnOk(string $digits): bool
    {
        $sum = 0;
        $double = false;
        for ($index = strlen($digits) - 1; $index >= 0; $index -= 1) {
            $value = (int) $digits[$index];
            if ($double) {
                $value *= 2;
                if ($value > 9) {
                    $value -= 9;
                }
            }
            $sum += $value;
            $double = !$double;
        }

        return $sum % 10 === 0;
    }

    /**
     * The answers as they are stored, with the ID reduced to what a queue may show.
     *
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public static function answersFor(string $kind, array $input): array
    {
        $number = preg_replace('/\s/', '', (string) ($input['id_number'] ?? '')) ?? '';
        $fields = $kind === 'host'
            ? ['legal_name', 'id_type', 'nationality', 'capacity', 'document_kind', 'mobile', 'whatsapp',
               'whatsapp_name', 'city', 'suburb', 'province', 'property_kind', 'units', 'services',
               'management_note', 'host_terms', 'popia_notice', 'document_genuine']
            : ['business_name', 'contact_name', 'id_type', 'nationality', 'mobile', 'whatsapp', 'whatsapp_name',
               'trades', 'service_areas', 'availability', 'company_registration', 'tax_reference',
               'insurance', 'insurance_ref', 'references', 'description', 'popia_notice', 'information_genuine'];

        $answers = [];
        foreach ($fields as $field) {
            if (!array_key_exists($field, $input)) {
                continue;
            }
            $value = $input[$field];
            $answers[$field] = match (true) {
                // Always stored as a list, whatever the browser sent. A form may post `services[]` as three
                // fields or one comma-separated box, and the queue plus the provider-profile sync both read an
                // array; storing whichever shape arrived is how one of them silently shows nothing.
                //
                // `services` and `trades` are both lists of category ids, so both take the int shape: one
                // vocabulary for the two id lists is what lets §6's queue and the profile sync read them with
                // the same query. `service_areas` stays strings because a suburb is not a key.
                $field === 'services' => self::intList($value),
                $field === 'service_areas' => self::stringList($value),
                $field === 'trades' => self::intList($value),
                $field === 'references' => self::referenceList($value),
                is_bool($value) => $value,
                is_array($value) => $value,
                $field === 'units' => (int) $value,
                default => trim((string) $value),
            };
        }

        if ($number !== '') {
            $answers['id_type'] = (string) ($input['id_type'] ?? '');
            $answers['id_length'] = strlen($number);
            $answers['id_last4'] = substr($number, -4);
        }

        return $answers;
    }

    /** @param list<string> $allowed @return array<string, string> */
    private static function oneOf(array $input, string $field, array $allowed, string $message): array
    {
        $value = (string) ($input[$field] ?? '');
        if ($value === '') {
            return [$field => $message];
        }
        if (!in_array($value, $allowed, true)) {
            return [$field => $message];
        }

        return [];
    }

    /** @return list<string> */
    private static function stringList(mixed $value): array
    {
        if (is_string($value)) {
            $value = preg_split('/[,\n]/', $value) ?: [];
        }
        if (!is_array($value)) {
            return [];
        }
        $out = [];
        foreach ($value as $item) {
            $item = trim((string) $item);
            if ($item !== '') {
                $out[] = $item;
            }
        }

        return $out;
    }

    /** @return list<int> */
    private static function intList(mixed $value): array
    {
        $out = [];
        foreach (self::stringList($value) as $item) {
            if (is_numeric($item)) {
                $out[] = (int) $item;
            }
        }

        return array_values(array_unique($out));
    }

    /**
     * The references as stored: at most two, each a name and a number, with the empty rows a form always
     * posts thrown away so a reviewer is not shown "Reference 2: —".
     *
     * @return list<array{name: string, phone: string}>
     */
    private static function referenceList(mixed $value): array
    {
        if (!is_array($value)) {
            return [];
        }

        $out = [];
        foreach ($value as $item) {
            if (!is_array($item)) {
                continue;
            }
            $name = trim((string) ($item['name'] ?? ''));
            $phone = trim((string) ($item['phone'] ?? ''));
            if ($name === '' && $phone === '') {
                continue;
            }
            $out[] = ['name' => $name, 'phone' => $phone];
            if (count($out) === 2) {
                break;
            }
        }

        return $out;
    }

    private static function truthy(mixed $value): bool
    {
        if (is_bool($value)) {
            return $value;
        }
        $text = strtolower(trim((string) $value));

        return in_array($text, ['1', 'true', 'yes', 'on', 'checked'], true);
    }
}
