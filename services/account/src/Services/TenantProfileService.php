<?php

declare(strict_types=1);

namespace AccoFinder\Services;

use AccoFinder\Core\Crypto;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\ValidationException;
use AccoFinder\Models\TenantProfile;
use AccoFinder\Models\User;
use AccoFinder\Repositories\ProfileRepository;
use AccoFinder\Repositories\TenantProfileRepository;
use AccoFinder\Repositories\UserRepository;

/**
 * The tenant's rental application details, and the only way another service can
 * ever get hold of them.
 *
 * Two rules shape everything below:
 *
 *  1. The ID number never leaves this class in the clear. It is sealed with
 *     Crypto (AES-256-GCM, bound to the owner's user id) and the browser is
 *     shown a mask plus the last four digits. Re-saving with a blank field keeps
 *     the stored number, so the mask is all the form ever needs to echo back.
 *
 *  2. A landlord sees the profile only through a share the tenant created by
 *     applying. share() freezes a snapshot; consume() hands it back to exactly
 *     the landlord named on that row and nobody else — including after the
 *     tenant edits their profile the next week.
 */
final class TenantProfileService
{
    /**
     * What a landlord cannot assess without. This list is the rule, not a hint: it
     * drives the readiness meter *and* services/web's apply gate, so a field named
     * here genuinely stops an application until the member fills it in.
     *
     * Deliberately absent: `suburb` (street + city + postal code is what a landlord
     * checks against a utilities bill), `referees` (the landlord who wants one asks
     * for them), and `occupants` (the column defaults to 1, so it could never read
     * as missing — the figure a landlord sees comes from the application itself).
     * `bank_branch_code` is optional for the same reason: a bank finds it from the
     * account number. `about` is the biography on the member's public card, and it
     * is the one thing here that is not in tenant_profiles: show() reads it from
     * account.profiles.
     *
     * @var list<string>
     */
    private const REQUIRED = [
        'first_name', 'last_name', 'id_number', 'nationality', 'date_of_birth',
        'country', 'city', 'street', 'postal_code',
        'employment_status', 'monthly_income', 'bank_name', 'bank_account',
        'kin_name', 'kin_relation', 'kin_phone',
        'about',
    ];

    public function __construct(
        private readonly TenantProfileRepository $profiles,
        private readonly UserRepository $users,
        private readonly ProfileRepository $card,
        private readonly Crypto $crypto,
        private readonly \AccoFinder\Core\Logger $logger,
    ) {
    }

    /** @return array<string, mixed> the owner's view: everything, ID masked */
    public function show(User $user): array
    {
        $row = $this->profiles->findByUser($user->id) ?? [];
        $secrets = $this->openSecrets($row, $user->id);
        $about = $this->bio($user->id);

        return [
            'tenant' => $this->present($row, $secrets, $about),
            'readiness' => $this->readiness($row, $secrets, $about),
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function save(User $user, array $input): array
    {
        $errors = TenantProfile::validate($input);
        if ($errors !== []) {
            throw new ValidationException($errors);
        }

        $columns = TenantProfile::columns($input);
        $existing = $this->profiles->findByUser($user->id) ?? [];
        $existingSecrets = $this->openSecrets($existing, $user->id);
        $existingNumber = $existingSecrets['id_number'];

        $raw = TenantProfile::normaliseIdNumber(User::inputString($input, 'id_number'));
        if ($raw !== '') {
            $columns['id_number_enc'] = $this->crypto->encrypt($raw, 'user:' . $user->id);
            $columns['id_number_tail'] = TenantProfile::idNumberTail($raw);
        } elseif ($existingNumber !== '') {
            // blank means "unchanged", never "erased" — re-seal so the stored copy
            // always matches the key this request can prove access to.
            $columns['id_number_enc'] = $this->crypto->encrypt($existingNumber, 'user:' . $user->id);
            $columns['id_number_tail'] = TenantProfile::idNumberTail($existingNumber);
        }

        // The account number is a deposit refund waiting to happen, so it gets the
        // same envelope and the same blank-means-unchanged rule.
        $existingAccount = $existingSecrets['bank_account'];
        $account = TenantProfile::normaliseBankAccount(User::inputString($input, 'bank_account'));
        if ($account !== '') {
            $columns['bank_account_enc'] = $this->crypto->encrypt($account, 'user:' . $user->id);
            $columns['bank_account_tail'] = TenantProfile::bankAccountTail($account);
        } elseif ($existingAccount !== '') {
            $columns['bank_account_enc'] = $this->crypto->encrypt($existingAccount, 'user:' . $user->id);
            $columns['bank_account_tail'] = TenantProfile::bankAccountTail($existingAccount);
        }

        // The number carries a birth date; fill it in when the member did not type one.
        if (($columns['date_of_birth'] ?? null) === null && $raw !== '') {
            $columns['date_of_birth'] = TenantProfile::saIdBirthDate($raw) ?? TenantProfile::saIdBirthDate($existingNumber);
        }

        $this->profiles->save($user->id, $columns);

        $fullName = trim($columns['first_name'] . ' ' . $columns['last_name']);
        if ($fullName !== '' && $fullName !== $user->fullName) {
            $this->users->setFullName($user->id, $fullName);
        }

        // One town, not two: the address above is the one the public card shows.
        if ($columns['city'] !== '') {
            $this->card->ensure($user->id);
            $this->card->setCity($user->id, $columns['city']);
        }

        $this->logger->info('tenant profile updated user_id=' . $user->id);

        return $this->show($this->users->findById($user->id) ?? $user);
    }

    /**
     * Freeze a copy for one landlord, one listing. Called by www at the moment the
     * tenant applies — the tenant's own cookie is what authorises it.
     *
     * @return array{token: string, shared_at: string}
     */
    public function share(User $user, int $listingId, int $landlordUserId): array
    {
        if ($listingId <= 0 || $landlordUserId <= 0) {
            throw new HttpException(400, 'bad_share_target', 'A share names the listing and the landlord it is for.');
        }

        $row = $this->profiles->findByUser($user->id) ?? [];
        $secrets = $this->openSecrets($row, $user->id);
        if ($secrets['id_number'] === '' && ($row['id_number_enc'] ?? '') !== '') {
            throw new HttpException(500, 'identity_crypto_failed', 'Your ID number could not be read back. Re-enter it once and save.');
        }
        if ($secrets['bank_account'] === '' && ($row['bank_account_enc'] ?? '') !== '') {
            throw new HttpException(500, 'identity_crypto_failed', 'Your bank account could not be read back. Re-enter it once and save.');
        }

        $snapshot = $this->present($row, [], $this->bio($user->id));
        $snapshot['id_number_tail'] = (string) ($row['id_number_tail'] ?? '');
        $snapshot['bank_account_tail'] = (string) ($row['bank_account_tail'] ?? '');
        unset($snapshot['id_number_masked'], $snapshot['bank_account_masked']);

        $token = $this->profiles->saveShare(
            $user->id,
            $listingId,
            $landlordUserId,
            $snapshot,
            (string) ($row['id_number_enc'] ?? ''),
            (string) ($row['bank_account_enc'] ?? ''),
        );

        $this->profiles->save($user->id, ['share_consent_at' => gmdate('Y-m-d H:i:s')]);
        $this->logger->info("tenant profile shared user_id={$user->id} listing={$listingId} landlord={$landlordUserId}");

        return ['token' => $token, 'shared_at' => gmdate('Y-m-d H:i:s') . '+00'];
    }

    /**
     * The landlord's read. The token is the grant: it names one landlord, and a
     * mismatch is answered exactly like a token that does not exist.
     *
     * @return array<string, mixed>
     */
    public function consume(string $token, User $landlord): array
    {
        $share = $token === '' ? null : $this->profiles->findShare($token);
        if ($share === null || $share['landlord_user_id'] !== $landlord->id) {
            throw HttpException::notFound('That applicant detail set does not exist.');
        }

        $snapshot = $share['snapshot'];
        $snapshot['id_number'] = $this->crypto->decrypt((string) $share['id_number_enc'], 'user:' . $share['user_id']) ?? '';
        $snapshot['id_number_masked'] = self::mask($snapshot['id_number'], (string) ($snapshot['id_number_tail'] ?? ''));
        $snapshot['bank_account'] = $this->crypto->decrypt((string) ($share['bank_account_enc'] ?? ''), 'user:' . $share['user_id']) ?? '';
        $snapshot['bank_account_masked'] = self::mask($snapshot['bank_account'], (string) ($snapshot['bank_account_tail'] ?? ''));

        return [
            'applicant_user_id' => $share['user_id'],
            'listing_id' => $share['listing_id'],
            'shared_at' => $share['created_at'],
            'tenant' => $snapshot,
        ];
    }

    /**
     * @param array<string, string> $secrets decrypted `id_number` and `bank_account`, '' when not opened
     * @param string $about    the biography from account.profiles, which a landlord reads
     *                         as part of the application even though it is not a tenant column
     * @return array<string, mixed>
     */
    private function present(array $row, array $secrets, string $about = ''): array
    {
        $tail = (string) ($row['id_number_tail'] ?? '');
        $idNumber = (string) ($secrets['id_number'] ?? '');
        $account = (string) ($secrets['bank_account'] ?? '');
        $accountTail = (string) ($row['bank_account_tail'] ?? '');
        $income = $row['monthly_income'] ?? null;

        return [
            'first_name' => (string) ($row['first_name'] ?? ''),
            'last_name' => (string) ($row['last_name'] ?? ''),
            'about' => $about,
            'id_type' => (string) ($row['id_type'] ?? 'sa_id'),
            'id_number' => '',
            'id_number_masked' => self::mask($idNumber, $tail),
            'id_number_tail' => $tail,
            'nationality' => (string) ($row['nationality'] ?? ''),
            'date_of_birth' => (string) ($row['date_of_birth'] ?? ''),
            'gender' => (string) ($row['gender'] ?? ''),
            'country' => (string) ($row['country'] ?? ''),
            'province' => (string) ($row['province'] ?? ''),
            'city' => (string) ($row['city'] ?? ''),
            'suburb' => (string) ($row['suburb'] ?? ''),
            'street' => (string) ($row['street'] ?? ''),
            'postal_code' => (string) ($row['postal_code'] ?? ''),
            'employment_status' => (string) ($row['employment_status'] ?? ''),
            'occupation' => (string) ($row['occupation'] ?? ''),
            'employer_name' => (string) ($row['employer_name'] ?? ''),
            'employer_phone' => (string) ($row['employer_phone'] ?? ''),
            'monthly_income' => $income === null || $income === '' ? null : (string) $income,
            'bank_name' => (string) ($row['bank_name'] ?? ''),
            'bank_account' => '',
            'bank_account_masked' => self::mask($account, $accountTail),
            'bank_account_tail' => $accountTail,
            'bank_branch_code' => (string) ($row['bank_branch_code'] ?? ''),
            'occupants' => (int) ($row['occupants'] ?? 1),
            'has_vehicle' => (bool) ($row['has_vehicle'] ?? false),
            'vehicle_desc' => (string) ($row['vehicle_desc'] ?? ''),
            'has_pets' => (bool) ($row['has_pets'] ?? false),
            'pet_desc' => (string) ($row['pet_desc'] ?? ''),
            'smokes' => (bool) ($row['smokes'] ?? false),
            'likes' => (string) ($row['likes'] ?? ''),
            'kin_name' => (string) ($row['kin_name'] ?? ''),
            'kin_relation' => (string) ($row['kin_relation'] ?? ''),
            'kin_phone' => (string) ($row['kin_phone'] ?? ''),
            'kin_email' => (string) ($row['kin_email'] ?? ''),
            'kin_address' => (string) ($row['kin_address'] ?? ''),
            'referees' => is_array($row['referees'] ?? null) ? array_values($row['referees']) : [],
            'sharing_allowed_at' => $row['share_consent_at'] ?? null,
            'updated_at' => $row['updated_at'] ?? null,
        ];
    }

    /** @return array{percent: int, missing: list<string>} */
    private function readiness(array $row, array $secrets, string $about = ''): array
    {
        $missing = [];
        foreach (self::REQUIRED as $field) {
            $value = match ($field) {
                'id_number' => (string) ($secrets['id_number'] ?? ''),
                'bank_account' => (string) ($secrets['bank_account'] ?? ''),
                'about' => $about,
                default => $row[$field] ?? '',
            };
            $filled = is_array($value) ? $value !== [] : (string) $value !== '';
            if (!$filled) {
                $missing[] = $field;
            }
        }

        return [
            'percent' => (int) round((count(self::REQUIRED) - count($missing)) / count(self::REQUIRED) * 100),
            'missing' => $missing,
        ];
    }

    /** The member's own biography — a card column, but a landlord reads it as application prose. */
    private function bio(int $userId): string
    {
        return (string) (($this->card->findByUser($userId) ?? [])['about'] ?? '');
    }

    /**
     * Both sealed numbers, opened with the owner's id as the crypto context.
     *
     * @return array{id_number: string, bank_account: string}
     */
    private function openSecrets(array $row, int $userId): array
    {
        return [
            'id_number' => $this->open((string) ($row['id_number_enc'] ?? ''), $userId),
            'bank_account' => $this->open((string) ($row['bank_account_enc'] ?? ''), $userId),
        ];
    }

    /** @return string '' when nothing is stored yet */
    private function open(string $envelope, int $userId): string
    {
        return $envelope === '' ? '' : (string) $this->crypto->decrypt($envelope, 'user:' . $userId);
    }

    private static function mask(string $idNumber, string $tail): string
    {
        if ($idNumber === '') {
            return '';
        }

        return str_repeat('•', max(0, strlen($idNumber) - strlen($tail))) . $tail;
    }
}
