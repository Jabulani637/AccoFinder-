<?php

declare(strict_types=1);

namespace AccoFinder\Models;

/**
 * Plain data class for account.users (CONVENTIONS.md: src/Models = data classes
 * with validation). Repositories hydrate these; services enforce business rules.
 */
final class User
{
    public const ROLES = ['seeker', 'landlord', 'provider', 'staff', 'admin', 'manager', 'housekeeper', 'agency'];

    /**
     * The roles that are invitation-only: created by the account service on the ops
     * portal's internal call, never by whoever fills in the sign-up form. A manager or
     * housekeeper is invited to a building; an `agency` account is the owner of an
     * agency org, invited once the platform has registered the agency.
     */
    public const INVITED_ROLES = ['manager', 'housekeeper', 'agency'];

    /**
     * What a sign-up is. Not a choice any more: `account.users.role` is NOT NULL and eight values exist for
     * the desks that were built before grants did, so registration writes the member role and the host and
     * provider desks arrive later as `can_host` / `can_provider` (docs/roles-applications-contracts-brief.md §2).
     * Deleting this constant is the eventual win; deleting `role` is not, because every legacy gate still reads
     * it and the migration that flips them all is deliberately the last phase rather than the first.
     */
    public const DEFAULT_ROLE = 'seeker';

    /**
     * The word the one platform account carries. Fixed, and fixed here rather than in a column default, so the
     * bootstrap and the guard read the same answer: `is_system` says the account *is* the company, and the only
     * role word that means "may do anything to an identity" is admin. Changing it would need a migration, a
     * trigger that names it, and every gate in nine services, which is a different kind of decision than this one.
     */
    public const SYSTEM_ROLE = 'admin';

    public function __construct(
        public readonly int $id,
        public readonly string $email,
        public readonly string $fullName,
        public readonly string $role,
        public readonly bool $isVerified,
        public readonly ?string $phone = null,
        public readonly string $passwordHash = '',
        public readonly string $avatarSeed = '',
        public readonly ?string $createdAt = null,
        public readonly ?string $lastLoginAt = null,
        public readonly bool $isSuspended = false,
        /**
         * `null` means "this projection did not read the column", which is a different fact from `false`.
         *
         * Every repository read names `can_host` / `can_provider` (UserRepository::COLUMNS, SessionRepository's
         * session projection), so in practice this is always a bool. It is nullable because of what §3 forbids: a
         * role word must not open a desk the register has closed, so `capabilities()` has to be able to tell "the
         * grant says no" apart from "nobody asked the grant".
         */
        public readonly ?bool $canHost = null,
        public readonly ?bool $canProvider = null,
        public readonly string $lastDesk = 'web',
        /**
         * The platform base account (db/migrations/2026-12-20-base-account.sql §1). Appended rather than inserted
         * because every caller above passes positionally.
         *
         * Not nullable, and the default is load-bearing: a projection that did not read the column produces an
         * ordinary account, which is the safe direction for the two things this flag is used for — showing a
         * "cannot be removed" badge and turning a database error into a friendly 403. The guarantee itself is not
         * here to keep: account.users carries a trigger that refuses the same writes whoever asks, so a caller
         * that forgets to select this column can be rude about the base account but cannot unmake it.
         */
        public readonly bool $isSystem = false,
    ) {
    }

    /** @param array<string, mixed> $row */
    public static function fromRow(array $row): self
    {
        return new self(
            (int) ($row['id'] ?? 0),
            (string) ($row['email'] ?? ''),
            (string) ($row['full_name'] ?? ''),
            (string) ($row['role'] ?? self::DEFAULT_ROLE),
            (bool) ($row['is_verified'] ?? false),
            $row['phone'] ?? null,
            (string) ($row['password_hash'] ?? ''),
            (string) ($row['avatar_seed'] ?? ''),
            self::stringify($row['created_at'] ?? null),
            self::stringify($row['last_login_at'] ?? null),
            (bool) ($row['is_suspended'] ?? false),
            self::tribool($row, 'can_host'),
            self::tribool($row, 'can_provider'),
            (string) ($row['last_desk'] ?? 'web'),
            // `?? false` rather than tribool(): an unread column must not claim platform status it cannot prove.
            self::tribool($row, 'is_system') ?? false,
        );
    }

    /**
     * A column that is absent stays null; a column that is present is read as the boolean the driver returned.
     *
     * pdo_pgsql with native prepares hands back real PHP booleans, so `(bool) 'f'` is not a hazard here — but a
     * peer or a fixture that sends 't'/'f'/'1'/'0' strings would hit exactly that trap, and `false` and `null`
     * have to stay distinguishable for `capabilities()` to mean anything.
     *
     * @param array<string, mixed> $row
     */
    private static function tribool(array $row, string $key): ?bool
    {
        if (!array_key_exists($key, $row) || $row[$key] === null) {
            return null;
        }
        $value = $row[$key];

        return is_bool($value) ? $value : in_array(strtolower(trim((string) $value)), ['1', 't', 'true', 'yes'], true);
    }

    private static function stringify(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if ($value instanceof \DateTimeInterface) {
            return $value->format('c');
        }

        return (string) $value;
    }

    public function hasRole(string ...$roles): bool
    {
        return in_array($this->role, $roles, true);
    }

    /**
     * Which desks this account may open, as every desk reads them: a list of tokens, never a single value.
     * `role` answers "what is this person" and only ever holds one of eight strings, which is why a member who
     * hosts a flat and also fixes boilers could not have both portals until now.
     *
     * staff/admin stay a role rather than a grant because the back office hands them out to named people;
     * they are folded in here so a desk has one question to ask instead of two.
     *
     * `admin` is published beside `staff`, never instead of it. The console §8 moved onto ops is two tiers — an
     * ordinary staff member reads the queues, only an administrator changes an identity — and with one token for
     * both words a desk could only ask "are you back office", which is why the strength of the old
     * `requireAdminApi` lived in a raw `role === 'admin'` comparison. A desk that only ever asks for `staff` sees
     * the same answer as before, so the extra token cannot widen anything.
     *
     * @return list<string>
     */
    public function capabilities(): array
    {
        $caps = [];
        if ($this->hosts()) {
            $caps[] = 'host';
        }
        if ($this->provides()) {
            $caps[] = 'provider';
        }
        if ($this->hasRole('staff')) {
            $caps[] = 'staff';
        }
        if ($this->hasRole('admin')) {
            $caps[] = 'staff';
            $caps[] = 'admin';
        }
        if ($this->hasRole('manager', 'housekeeper', 'agency')) {
            $caps[] = 'ops';
        }

        return $caps;
    }

    /**
     * The host desk, read from the grant the applications service wrote.
     *
     * Brief §3: the legacy word "may remain temporarily for compatibility, but it must not override or contradict
     * the actual capability grants". So the word is consulted only when this object was hydrated from a projection
     * that never selected the column — the case that matters is a read written before 2026-12-15-role-grants.sql,
     * where treating an absent column as `false` would silently close the Host Portal on every landlord on the
     * platform. Where the column was read and says no, it says no: that is a revocation, and §3 forbids a label
     * from undoing one.
     */
    public function hosts(): bool
    {
        return $this->canHost ?? $this->hasRole('landlord');
    }

    /** The provider desk, under the same rule as `hosts()`. */
    public function provides(): bool
    {
        return $this->canProvider ?? $this->hasRole('provider');
    }

    /**
     * The account state the spec names explicitly, read off the two flags rather than
     * the generated account.users.status column: hydration paths differ in which
     * columns they select (the session projection has no status), and one suspension
     * outranks any verification.
     */
    public function status(): string
    {
        if ($this->isSuspended) {
            return 'SUSPENDED';
        }

        return $this->isVerified ? 'ACTIVE' : 'PENDING_VERIFICATION';
    }

    /**
     * Shape used by /api/me + /api/login (CONTRACTS §1 column list).
     *
     * `capabilities` and `last_desk` are additive, so a desk built before grants existed ignores them and
     * keeps reading `role`; a desk built for them no longer has to guess. This is the payload /api/session/validate
     * hands every other service, so adding the two keys here is what makes the grant visible platform-wide
     * without a single new request (docs/roles-applications-contracts-brief.md §3).
     *
     * @return array<string, mixed>
     */
    public function toSessionArray(): array
    {
        return [
            'id' => $this->id,
            'full_name' => $this->fullName,
            'email' => $this->email,
            'role' => $this->role,
            'is_verified' => $this->isVerified,
            'is_suspended' => $this->isSuspended,
            'status' => $this->status(),
            // Resolved rather than raw: a desk must never receive `null` here and decide for itself what an
            // unread column meant. `capabilities` is the same answer in token form, for a desk that asks that.
            'can_host' => $this->hosts(),
            'can_provider' => $this->provides(),
            'capabilities' => $this->capabilities(),
            'last_desk' => $this->lastDesk,
            // Published beside the desk tokens rather than folded into them, because it is not a desk: it is the
            // fact that this account *is* the company. `capabilities()` deliberately does not carry it — a token
            // is something an operator can grant, and this is the one thing nobody can (see ops.staff_account,
            // which has no 'owner' role_bundle for exactly that reason). Every desk that renders a remove or
            // demote control reads this key instead of comparing role words.
            'is_system' => $this->isSystem,
        ];
    }

    /** Shape of GET /api/users/:id — the public card, no PII beyond name/role. @return array<string, mixed> */
    public function toPublicCard(): array
    {
        return [
            'id' => $this->id,
            'full_name' => $this->fullName,
            'role' => $this->role,
            'created_at' => $this->createdAt,
            'avatar_seed' => $this->avatarSeed,
        ];
    }

    /**
     * Shape of GET /api/internal/users[/:id] (CONTRACTS §4 staff management): the
     * back-office needs email, phone and the account state to do its job, and those
     * are exactly what the public card hides. Served only behind X-Internal-Token.
     *
     * @return array<string, mixed>
     */
    public function toStaffRecord(): array
    {
        return array_merge($this->toSessionArray(), [
            'phone' => $this->phone,
            'avatar_seed' => $this->avatarSeed,
            'created_at' => $this->createdAt,
            'last_login_at' => $this->lastLoginAt,
        ]);
    }

    /**
     * Registration rules: an email, a name and a password. Nothing else.
     *
     * There used to be a fourth rule here — `role` had to be one of seeker|landlord|provider — and it was
     * the reason a person who signed up as a renter could never find the host side of the platform. Role is
     * no longer something a sign-up declares (see DEFAULT_ROLE); a host or provider desk is applied for and
     * approved afterwards, so there is nothing on this form to validate.
     *
     * @param array<string, mixed> $input
     * @return array<string, string> field => first error message (empty = valid)
     */
    public static function validateRegistration(array $input): array
    {
        $errors = [];

        $fullName = trim((string) ($input['full_name'] ?? ''));
        if ($fullName === '') {
            $errors['full_name'] = 'Please enter your full name.';
        } elseif (strlen($fullName) < 2) {
            $errors['full_name'] = 'Full name is too short.';
        } elseif (strlen($fullName) > 120) {
            $errors['full_name'] = 'Full name must be 120 characters or fewer.';
        }

        $email = strtolower(trim((string) ($input['email'] ?? '')));
        if ($email === '') {
            $errors['email'] = 'Please enter an email address.';
        } elseif (filter_var($email, FILTER_VALIDATE_EMAIL) === false || strlen($email) > 254) {
            $errors['email'] = 'That email address does not look valid.';
        }

        $password = (string) ($input['password'] ?? '');
        if (strlen($password) < 8) {
            $errors['password'] = 'Your password must be at least 8 characters.';
        } elseif (strlen($password) > 200) {
            $errors['password'] = 'Your password must be 200 characters or fewer.';
        }

        $phone = trim((self::inputString($input, 'phone')));
        if ($phone !== '' && preg_match('/^\+?[0-9][0-9\s\-()]{5,19}$/', $phone) !== 1) {
            $errors['phone'] = 'Enter a valid phone number.';
        }

        return $errors;
    }

    /** @param array<string, mixed> $input */
    public static function inputString(array $input, string $key): string
    {
        $value = $input[$key] ?? '';

        return is_scalar($value) ? trim((string) $value) : '';
    }

    /**
     * Rules for the one account the platform is not allowed to lose.
     *
     * Stricter than `validateRegistration()` on purpose, and the difference is one number: eight characters is
     * the floor for a member who has an email-reset path, and this account's password is the only thing between
     * the company and whoever guesses best. Twelve is not a clever figure either — it is where a human-typed
     * passphrase stops being guessable offline at argon2id's cost, and this is a credential that gets typed
     * rather than pasted.
     *
     * The ceiling is 72 bytes, not 200 like the member path. A deployment that falls back to bcrypt
     * (AuthService::passwordScheme) silently checks the first 72 bytes of anything longer, so a passphrase of
     * 200 characters would work and would be *weaker than it looks* — the digest would only ever commit to its
     * own prefix. Refusing the length is the honest answer; the member path's 200 is a bug this one declines to
     * copy.
     *
     * No phone rule: the base account's second factor is its mailbox (email OTP) and the printed kit, and a
     * number here would only make the bootstrap depend on an SMS transport.
     *
     * @param array<string, mixed> $input
     * @return array<string, string> field => first error message (empty = valid)
     */
    public static function validateSystemAccount(array $input): array
    {
        $errors = self::validateRegistration($input);
        unset($errors['phone']);

        $password = (string) ($input['password'] ?? '');
        $length = strlen($password);
        if ($length < 12) {
            $errors['password'] = 'The platform account needs a password of at least 12 characters.';
        } elseif ($length > 72) {
            $errors['password'] = 'The platform account\'s password must be 72 characters or fewer — a longer'
                . ' one would be hashed as its first 72 bytes on any build without Argon2id.';
        }

        $email = strtolower(trim((string) ($input['email'] ?? '')));
        if ($email !== '' && (preg_match('/^[^\s@]+@[a-z0-9.\-]+\.[a-z]{2,}$/i', $email) === 1)
            && (str_ends_with($email, '@accofinder.test') || str_starts_with($email, 'noreply@'))) {
            // Refusing the fixture domain here is not a style rule. Every test in the repository signs up
            // @accofinder.test, so an operator who pasted a fixture address into the bootstrap would create the
            // permanent account at a mailbox nobody can open — and it cannot be repaired by deleting the row.
            $errors['email'] = 'That looks like a test fixture address. The platform account must be registered'
                . ' to a mailbox the company controls.';
        }

        return $errors;
    }

    /**
     * A phone number the way it is stored: a leading + for the international form, digits
     * after it, and nothing else. account.users.phone is UNIQUE and UserRepository::findByPhone
     * matches on the string, so "+27 82 100 2003" and "+27821002003" would otherwise be two
     * numbers to the guard and one number to the person typing it — the same split the
     * normalized email column closes.
     */
    public static function normalizePhone(string $raw): string
    {
        $digits = preg_replace('/\D/', '', $raw) ?? '';
        $international = str_starts_with(trim($raw), '+');

        return $international && $digits !== '' ? '+' . $digits : $digits;
    }

    /** Login form rules (shape only — credential checking happens in AuthService). */
    public static function validateLogin(array $input): array
    {
        $errors = [];
        $email = strtolower(trim(self::inputString($input, 'email')));
        if ($email === '' || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            $errors['email'] = 'Enter the email you signed up with.';
        }
        if (trim(self::inputString($input, 'password')) === '') {
            $errors['password'] = 'Enter your password.';
        }

        return $errors;
    }

    /**
     * Rules for a NEW password (reset form). Deliberately the same length limits
     * registration uses, so the two paths can never drift apart.
     *
     * @param array<string, mixed> $input
     * @return array<string, string>
     */
    public static function validateNewPassword(array $input): array
    {
        $errors = [];
        $password = (string) ($input['password'] ?? '');
        if (strlen($password) < 8) {
            $errors['password'] = 'Your password must be at least 8 characters.';
        } elseif (strlen($password) > 200) {
            $errors['password'] = 'Your password must be 200 characters or fewer.';
        }

        $confirm = (string) ($input['password_confirm'] ?? '');
        if ($confirm !== '' && $confirm !== $password) {
            $errors['password_confirm'] = 'The two passwords do not match.';
        }

        return $errors;
    }

    /**
     * Rules for the fields a member may edit on their own profile.
     *
     * The full-name limits are the registration ones verbatim so the two paths
     * cannot drift. Email and phone are absent on purpose: neither is editable
     * here because changing an address or a number needs an ownership-proof flow
     * (a code sent to the NEW value) that the platform does not have yet — a
     * free-text edit would otherwise let anyone claim any phone number.
     *
     * @param array<string, mixed> $input
     * @return array<string, string>
     */
    public static function validateProfile(array $input): array
    {
        $errors = [];

        $fullName = self::inputString($input, 'full_name');
        if ($fullName === '') {
            $errors['full_name'] = 'Please enter your full name.';
        } elseif (strlen($fullName) < 2) {
            $errors['full_name'] = 'Full name is too short.';
        } elseif (strlen($fullName) > 120) {
            $errors['full_name'] = 'Full name must be 120 characters or fewer.';
        }

        if (strlen(self::inputString($input, 'city')) > 80) {
            $errors['city'] = 'City must be 80 characters or fewer.';
        }

        if (strlen(self::inputString($input, 'about')) > 1000) {
            $errors['about'] = 'Tell landlords about yourself in 1000 characters or fewer.';
        }

        return $errors;
    }
}
