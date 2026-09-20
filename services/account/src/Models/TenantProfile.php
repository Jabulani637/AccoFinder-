<?php

declare(strict_types=1);

namespace AccoFinder\Models;

/**
 * The tenant-side rules for account.tenant_profiles — the details a landlord
 * asks for before drawing up a lease.
 *
 * `id_number` is validated here but is never a column: the caller encrypts it
 * (Core/Crypto) and stores only the envelope plus its last four digits. A blank
 * id_number on save means "leave what is already stored", so re-saving the form
 * without retyping the number cannot erase it. `bank_account` works the same way
 * for the same reason — a deposit refund goes to that account, so it is worth
 * sealing, and it survives an accidental re-save of the rest of the form.
 */
final class TenantProfile
{
    public const ID_TYPES = ['sa_id', 'passport', 'refugee_permit', 'none'];

    public const GENDERS = ['', 'male', 'female', 'other', 'prefer_not_to_say'];

    public const EMPLOYMENT = ['', 'employed', 'self_employed', 'part_time', 'student', 'retired', 'unemployed', 'other'];

    /** @var array<string, int> plain text column => ceiling */
    private const STRINGS = [
        'first_name' => 60, 'last_name' => 60, 'nationality' => 60,
        'country' => 60, 'province' => 60, 'city' => 60, 'suburb' => 60,
        'street' => 160, 'postal_code' => 16,
        'occupation' => 80, 'employer_name' => 120, 'employer_phone' => 32,
        'bank_name' => 80, 'bank_branch_code' => 20,
        'vehicle_desc' => 80, 'pet_desc' => 120, 'likes' => 500,
        'kin_name' => 120, 'kin_relation' => 40, 'kin_phone' => 32, 'kin_email' => 160, 'kin_address' => 200,
    ];

    private const BOOLS = ['has_vehicle', 'has_pets', 'smokes'];

    private const PHONE_PATTERN = '/^\+?[0-9][0-9\s\-()]{5,19}$/';

    /** @return array<string, string> field => first message, empty when the whole set is valid */
    public static function validate(array $input): array
    {
        $errors = [];

        foreach (['first_name' => 'Enter your first name.', 'last_name' => 'Enter your surname.'] as $field => $message) {
            if (self::text($input, $field) === '') {
                $errors[$field] = $message;
            }
        }

        foreach (self::STRINGS as $field => $max) {
            if (strlen(self::text($input, $field)) > $max) {
                $errors[$field] = ucfirst(str_replace('_', ' ', $field)) . " must be {$max} characters or fewer.";
            }
        }

        $errors += self::oneOf($input, 'id_type', self::ID_TYPES, 'Choose the kind of ID you hold.')
            + self::oneOf($input, 'gender', self::GENDERS, 'Choose an option from the list.')
            + self::oneOf($input, 'employment_status', self::EMPLOYMENT, 'Choose how you earn a living.');

        $errors += self::checkIdNumber($input);
        $errors += self::checkBank($input);

        foreach (['employer_phone', 'kin_phone'] as $field) {
            $phone = self::text($input, $field);
            if ($phone !== '' && preg_match(self::PHONE_PATTERN, $phone) !== 1) {
                $errors[$field] = 'Enter a valid phone number.';
            }
        }

        $email = self::text($input, 'kin_email');
        if ($email !== '' && filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            $errors['kin_email'] = 'Enter a valid email address for your next of kin.';
        }

        $errors += self::checkBirthDate($input);
        $errors += self::checkIncome($input);
        $errors += self::checkOccupants($input);
        $errors += self::checkReferees($input);

        return $errors;
    }

    /**
     * The column map for the write, minus the encrypted pair, which the service
     * owns. Missing keys become '' so a partial form cannot leave stale text.
     *
     * @return array<string, mixed>
     */
    public static function columns(array $input): array
    {
        $columns = [];
        foreach (self::STRINGS as $field => $max) {
            $columns[$field] = self::text($input, $field);
        }

        $columns['id_type'] = self::enum($input, 'id_type', self::ID_TYPES, 'sa_id');
        $columns['gender'] = self::enum($input, 'gender', self::GENDERS, '');
        $columns['employment_status'] = self::enum($input, 'employment_status', self::EMPLOYMENT, '');

        $birth = self::text($input, 'date_of_birth');
        $columns['date_of_birth'] = $birth === '' ? null : $birth;

        $income = self::text($input, 'monthly_income');
        $columns['monthly_income'] = $income === '' ? null : number_format((float) $income, 2, '.', '');

        $columns['occupants'] = (int) (self::text($input, 'occupants') ?: '1');
        foreach (self::BOOLS as $field) {
            $columns[$field] = self::truthy($input, $field);
        }

        $columns['referees'] = json_encode(self::refereeRows($input), JSON_UNESCAPED_SLASHES) ?: '[]';

        return $columns;
    }

    /** Digits and letters only: "800101 5009 088" and "8001015009088" are the same number. */
    public static function normaliseIdNumber(string $raw): string
    {
        return strtoupper(preg_replace('/[^0-9A-Za-z\-]/', '', $raw) ?? '');
    }

    /** Last four characters, the only part of the number safe to print on a list. */
    public static function idNumberTail(string $normalised): string
    {
        return strlen($normalised) <= 4 ? $normalised : substr($normalised, -4);
    }

    /** Spaces are formatting: "6284 551 234" and "6284551234" are the same account. */
    public static function normaliseBankAccount(string $raw): string
    {
        return preg_replace('/\D/', '', $raw) ?? '';
    }

    /** @see idNumberTail — the same rule for the account number. */
    public static function bankAccountTail(string $normalised): string
    {
        return strlen($normalised) <= 4 ? $normalised : substr($normalised, -4);
    }

    /**
     * Birth date carried by a South African ID number (YYMMDD in digits 1-6), or
     * null when the number is not a valid SA ID. The century is the usual guess:
     * a two-digit year above this year's is 19xx, otherwise 20xx.
     */
    public static function saIdBirthDate(string $normalised): ?string
    {
        if (self::saIdChecksumValid($normalised) !== true) {
            return null;
        }

        $year = (int) substr($normalised, 0, 2);
        $month = (int) substr($normalised, 2, 2);
        $day = (int) substr($normalised, 4, 2);
        $full = ($year > (int) date('y') ? '19' : '20') . str_pad((string) $year, 2, '0', STR_PAD_LEFT);

        return checkdate($month, $day, (int) $full) ? sprintf('%s-%02d-%02d', $full, $month, $day) : null;
    }

    /** Luhn over the first 12 digits; the 13th is the check digit. */
    public static function saIdChecksumValid(string $normalised): bool
    {
        if (preg_match('/^\d{13}$/', $normalised) !== 1) {
            return false;
        }

        $digits = str_split($normalised);
        $check = (int) array_pop($digits);
        $sum = 0;
        foreach (array_reverse($digits) as $index => $digit) {
            if ($index % 2 === 0) {
                $digit *= 2;
                if ($digit > 9) {
                    $digit -= 9;
                }
            }
            $sum += (int) $digit;
        }

        return (10 - ($sum % 10)) % 10 === $check;
    }

    // ---- internals

    /** @return array<string, string> */
    private static function checkIdNumber(array $input): array
    {
        $idType = self::enum($input, 'id_type', self::ID_TYPES, 'sa_id');
        $raw = self::text($input, 'id_number');

        if ($raw === '' || $idType === 'none') {
            return [];
        }

        $normalised = self::normaliseIdNumber($raw);
        if ($idType === 'sa_id') {
            if (!self::saIdChecksumValid($normalised)) {
                return ['id_number' => 'That is not a valid South African ID number — check the 13 digits.'];
            }

            return [];
        }

        if (strlen($normalised) < 5 || strlen($normalised) > 30) {
            return ['id_number' => 'Enter the number as it appears on your document (5-30 characters).'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkBank(array $input): array
    {
        // Blank means "keep the stored number", exactly like the ID number.
        $raw = self::normaliseBankAccount(self::text($input, 'bank_account'));
        if ($raw !== '' && preg_match('/^\d{3,17}$/', $raw) !== 1) {
            return ['bank_account' => 'Enter the bank account number as digits (3 to 17 of them).'];
        }

        $branch = self::text($input, 'bank_branch_code');
        if ($branch !== '' && preg_match('/^\d{6}$/', self::normaliseBankAccount($branch)) !== 1) {
            return ['bank_branch_code' => 'A South African branch code is 6 digits.'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkBirthDate(array $input): array
    {
        $raw = self::text($input, 'date_of_birth');
        if ($raw === '') {
            return [];
        }

        $date = \DateTimeImmutable::createFromFormat('!Y-m-d', $raw);
        if ($date === false) {
            return ['date_of_birth' => 'Enter your date of birth as YYYY-MM-DD.'];
        }

        $age = (int) $date->diff(new \DateTimeImmutable('today'))->format('%r%y');
        if ($age < 0) {
            return ['date_of_birth' => 'A date of birth cannot be in the future.'];
        }
        if ($age < 16 || $age > 100) {
            return ['date_of_birth' => 'Tenants must be between 16 and 100 years old.'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkIncome(array $input): array
    {
        $raw = self::text($input, 'monthly_income');
        if ($raw === '') {
            return [];
        }

        if (preg_match('/^\d{1,3}(,\d{3})*(\.\d{1,2})?$|^\d+(\.\d{1,2})?$/', $raw) !== 1) {
            return ['monthly_income' => 'Enter your monthly income as a number, like 12500.'];
        }
        $value = (float) str_replace(',', '', $raw);
        if ($value < 0 || $value > 100000000) {
            return ['monthly_income' => 'That income figure looks wrong — check the amount.'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkOccupants(array $input): array
    {
        $raw = self::text($input, 'occupants');
        if ($raw === '') {
            return [];
        }
        if (preg_match('/^\d+$/', $raw) !== 1 || (int) $raw < 0 || (int) $raw > 20) {
            return ['occupants' => 'Number of people must be between 0 and 20.'];
        }

        return [];
    }

    /** @return array<string, string> */
    private static function checkReferees(array $input): array
    {
        $rows = self::refereeRows($input);
        if (count($rows) > 6) {
            return ['referees' => 'Six referees is the most we keep.'];
        }

        $errors = [];
        foreach ($rows as $index => $row) {
            if ($row['name'] === '' && $row['phone'] === '') {
                continue;
            }
            if ($row['name'] === '') {
                $errors['referees'] ??= 'Referee ' . ($index + 1) . ' needs a name.';
            } elseif (strlen($row['name']) > 120) {
                $errors['referees'] ??= 'Referee names must be 120 characters or fewer.';
            } elseif ($row['phone'] !== '' && preg_match(self::PHONE_PATTERN, $row['phone']) !== 1) {
                $errors['referees'] ??= 'Referee ' . ($index + 1) . ': enter a valid phone number.';
            }
        }

        return $errors;
    }

    /** @return list<array{name: string, relation: string, phone: string, years: string}> */
    private static function refereeRows(array $input): array
    {
        $raw = $input['referees'] ?? [];
        if (is_string($raw)) {
            $decoded = json_decode($raw, true);
            $raw = is_array($decoded) ? $decoded : [];
        }
        if (!is_array($raw)) {
            return [];
        }

        $rows = [];
        foreach (array_slice(array_values($raw), 0, 8) as $row) {
            if (!is_array($row)) {
                continue;
            }
            $years = self::text($row, 'years');
            $rows[] = [
                'name' => self::text($row, 'name'),
                'relation' => self::text($row, 'relation'),
                'phone' => self::text($row, 'phone'),
                'years' => preg_match('/^\d{1,2}$/', $years) === 1 ? $years : '',
            ];
        }

        return $rows;
    }

    /** @param list<string> $allowed @return array<string, string> */
    private static function oneOf(array $input, string $field, array $allowed, string $message): array
    {
        $value = self::text($input, $field);

        return in_array($value, $allowed, true) ? [] : [$field => $message];
    }

    /** @param list<string> $allowed */
    private static function enum(array $input, string $field, array $allowed, string $default): string
    {
        $value = self::text($input, $field);

        return in_array($value, $allowed, true) ? $value : $default;
    }

    private static function text(array $input, string $key): string
    {
        $value = $input[$key] ?? '';

        return is_scalar($value) ? trim((string) $value) : '';
    }

    private static function truthy(array $input, string $key): bool
    {
        $value = $input[$key] ?? false;

        return is_bool($value) ? $value : in_array(strtolower(self::text($input, $key)), ['1', 'true', 'yes', 'on'], true);
    }
}
