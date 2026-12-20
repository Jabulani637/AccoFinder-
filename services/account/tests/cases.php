<?php

declare(strict_types=1);

namespace AccoFinder\Tests;

use AccoFinder\Core\ClientAddress;
use AccoFinder\Core\HttpException;
use AccoFinder\Core\Logger;
use AccoFinder\Core\Request;
use AccoFinder\Core\Response;
use AccoFinder\Core\SessionToken;
use AccoFinder\Repositories\AuthThrottleRepository;
use AccoFinder\Repositories\RecoveryCodeRepository;
use AccoFinder\Repositories\UserMfaRepository;
use AccoFinder\Repositories\UserRepository;
use AccoFinder\Services\AuthService;
use Closure;
use PDOException;
use ReflectionProperty;
use Throwable;

/**
 * The twenty-two cases §13 of the secure-authentication specification names, plus the two things
 * the approval conditions asked for that §13 does not spell out: the Argon2id upgrade with its
 * rehash-on-login, and the phone recovery path.
 *
 * Each entry is ['spec' => the line it answers, 'name' => what a reader sees, 'body' => the case].
 * The runner truncates the identity schema before every case, so a case may assume it starts with an
 * empty database, an untouched mailer, and sequences at 1.
 *
 * Nothing here sends mail or SMS, and nothing reads a code out of a return value: the digits come
 * back out of the recorded transport body, which is how the member receives them. That is also the
 * reason CF_DEV_REVEAL_OTP stays off — a case that could see the code in a payload would never
 * have to prove the delivery works.
 *
 * @return list<array{spec: string, name: string, body: Closure(Harness): void}>
 */

/** The token inside a reset link, exactly as the email a member opens carries it. */
function resetToken(string $body): string
{
    if (preg_match('#/reset\?token=([0-9a-f]{64})#', $body, $match) !== 1) {
        throw new TestFailure('no reset token in the mail body: ' . $body);
    }

    return $match[1];
}

/** @return array{spec: string, name: string, body: Closure(Harness): void} */
function caseFor(string $spec, string $name, Closure $body): array
{
    return ['spec' => $spec, 'name' => $name, 'body' => $body];
}

/**
 * The second secret, as the Stage 1 cases present it. Pinned rather than generated, because a case that minted a
 * random token would be asserting only that two copies of the same random string matched — which is true of any
 * comparison and proves nothing about which side of the door the check is on.
 */
const BASE_TOKEN = 'stage1-bootstrap-token-0123456789abcdef';

/**
 * The mailbox the Stage 1 cases bootstrap into. `.invalid` is RFC 2606's reserved, never-deliverable domain, and
 * that is the whole reason it is used here rather than a plausible address: §4 of the approval leaves the real
 * company mailbox to be confirmed, so nothing in this file may read as though the platform's address had been
 * decided. The code takes the address from the request and from CF_OPS_BASE_EMAIL, never from a constant.
 */
function baseEmail(string $tag = 'ops'): string
{
    return $tag . '-base@accofinder.invalid';
}

/** @return array<string, mixed> a payload that satisfies User::validateSystemAccount */
function baseInput(string $tag = 'ops', string $password = 'Platform-Base-2026-key'): array
{
    return [
        'email' => baseEmail($tag),
        'full_name' => 'AccoFinder Platform Account',
        'password' => $password,
    ];
}

/**
 * Bootstraps through the service and returns the payload, so the shape of one successful call is written once
 * and the seventeen cases below are about what the door does rather than about how to open it.
 *
 * @param array<string, string> $overrides
 * @return array<string, mixed>
 */
function bootstrapBase(Harness $h, array $overrides = [], string $tag = 'ops'): array
{
    return $h->service(array_merge(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN], $overrides))
        ->createSystemAccount(baseInput($tag), BASE_TOKEN);
}

/**
 * Reads the platform row straight out of the table, bypassing every model default. The Stage 1 cases assert
 * against the column rather than against `User::$isSystem` because the point of the exercise is what a
 * `psql` session would see — a model that filled in a default would hide a migration that failed to add it.
 *
 * @return array<string, mixed>|null
 */
function systemRow(Harness $h): ?array
{
    return $h->fetchOne(
        'SELECT id, email, role, is_verified, is_suspended, is_system, password_hash, status,
                email_verified_at, last_login_at
           FROM account.users WHERE is_system LIMIT 1',
    );
}

/**
 * Runs one statement the way an operator at a psql prompt would, and returns the SQLSTATE it failed with, or ''
 * when it succeeded. The protection cases need exactly this: the guarantee is a trigger firing on a write that
 * no application code performed, so it cannot be exercised through a repository. A statement that succeeds is
 * reported as '' rather than as an error so that the case asserts the refusal instead of dying on the exception.
 */
function sqlState(Harness $h, string $statement, array $bindings = []): string
{
    return sqlFailure($h, $statement, $bindings)['state'];
}

/**
 * The same run, with the driver's words as well as the SQLSTATE. Needed wherever several constraints can
 * answer with the same code — `23505` is what a duplicate user_id and a duplicate work mailbox both raise, and
 * only the constraint name in the message says which one the case actually exercised.
 *
 * @param array<string, mixed> $bindings
 * @return array{state: string, message: string}
 */
function sqlFailure(Harness $h, string $statement, array $bindings = []): array
{
    try {
        $h->sql($statement, $bindings);
    } catch (PDOException $error) {
        return [
            'state' => (string) ($error->errorInfo[0] ?? ''),
            'message' => (string) $error->getMessage(),
        ];
    }

    return ['state' => '', 'message' => ''];
}

/**
 * A platform account that is usable: bootstrapped, then taken through its own confirmation code, which is also
 * the moment the sign-in challenge is issued. Returns the service, the row and the challenge handle, because
 * every case that needs to reach the MFA door needs all three and none of them may be assumed.
 *
 * @param array<string, string> $overrides
 * @return array{service: AuthService, user_id: int, challenge: string}
 */
function bootstrappedAndConfirmed(Harness $h, array $overrides = []): array
{
    $service = $h->service(array_merge(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN], $overrides));
    $out = $service->createSystemAccount(baseInput(), BASE_TOKEN);
    $userId = (int) $out['user']['id'];

    $confirmed = $service->confirmVerification(baseEmail(), $h->mailer->lastCode(), 'stage1-agent', 'account.accofinder.test');
    assertSame(true, (bool) ($confirmed['challenge_required'] ?? false),
        'Stage 1 fixture: the enrolled factor is already holding the door');

    return [
        'service' => $service,
        'user_id' => $userId,
        'challenge' => (string) $confirmed['mfa']['challenge'],
    ];
}

return [
    caseFor('§13.1', 'a new member registers and waits for a code', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case01'));

        assertKeys($out, ['user_id', 'user', 'verification'], 'register payload');
        assertSame('PENDING_VERIFICATION', $out['user']['status'], 'the account is born pending');
        assertSame(true, $out['verification']['required'], 'verification is required');
        assertSame(['email'], $out['verification']['channels'], 'channels offered');
        assertSame(60, $out['verification']['cooldown_seconds'], 'resend cooldown');
        assertTruthy(!isset($out['verification']['dev_codes']), 'CF_DEV_REVEAL_OTP off, so the payload leaks no digits');

        $row = $h->userRow((int) $out['user_id']);
        assertTruthy($row !== null, 'the account row exists');
        assertSame(false, $row['is_verified'], 'is_verified stays false until a code is spent');
        assertSame('case01@accofinder.test', $row['email_normalized'], 'the normalised column matches the lookup');
        assertSame(null, $row['email_verified_at'], 'no timestamp for a mailbox nobody proved');

        $mail = $h->mailer->last();
        assertSame('case01@accofinder.test', $mail['to'], 'the code went to the address that was typed');
        assertContains($mail['subject'], 'Confirm your AccoFinder account', 'mail subject');
        assertContains($mail['body'], '/verify', 'the mail carries the page the code is entered on');
        assertContains($mail['body'], '10 min', 'the mail quotes the TTL the server issued');
    }),

    caseFor('§13.2', 'invalid input is refused before anything is written', static function (Harness $h): void {
        $service = $h->service();
        $error = $h->expectHttp(static fn (): array => $service->register([
            'full_name' => '',
            'email' => 'not-a-mailbox',
            'password' => 'short',
            'role' => 'wizard',
            'phone' => 'abc',
        ]), 422, 'validation_failed');

        $fields = $error->fields();
        // `role` is gone from this list on purpose. The form used to validate the word and refuse the clever
        // ones, which is a rule about a label; brief §3 retired the shape, because an account is not a role
        // any more and one member may hold three desks. There is nothing left to reject: the field is not
        // read, so a declared `wizard` cannot make a registration fail — and cannot make one succeed either,
        // which is the claim "§13 · privilege and factor gates" makes below.
        foreach (['full_name', 'email', 'password', 'phone'] as $field) {
            assertTruthy(isset($fields[$field]), 'the ' . $field . ' error is named for the form');
        }
        assertTruthy(!isset($fields['role']), 'a declared role is no longer a field the form can get wrong');
        assertSame(0, $h->count('users'), 'nothing reached the table');
        assertSame(0, $h->mailer->count(), 'and nobody was mailed');

        $short = $h->expectHttp(static fn (): array => $service->register([
            'full_name' => 'Short Name',
            'email' => $h->email('case02'),
            'password' => '1234567',
            'role' => 'seeker',
        ]), 422, 'validation_failed');
        assertContains($short->fields()['password'], 'at least 8 characters', 'the length rule is said in words');
        assertSame(0, $h->count('users'), 'a rejected register writes no row');
    }),

    caseFor('§13.3', 'a mailbox registers once, whatever the caps look like', static function (Harness $h): void {
        $service = $h->service();
        $first = $service->register(array_merge($h->seekerPayload('case03'), ['phone' => '+27 82 100 2003']));
        assertTruthy((int) $first['user_id'] > 0, 'the first account is created');

        foreach (['Case03@accofinder.test', 'CASE03@ACCOFINDER.TEST', ' case03@accofinder.test '] as $variant) {
            $error = $h->expectHttp(static fn (): array => $service->register([
                'full_name' => 'Another Name',
                'email' => $variant,
                'password' => 'Sunfl0wer-9',
                'role' => 'seeker',
            ]), 409, 'email_taken');
            assertSame('email', $error->field, 'the conflict names the field the form owns');
        }
        assertSame(1, $h->count('users'), 'one row after three attempts');

        // The duplicate-registration recovery condition 3 asks for, on the other identity field the
        // form collects: the number is claimed, and the answer says so on the field a screen can put
        // under the phone input. Written with spaces by the first member and typed without them by
        // the second, which is the same number twice — UserRepository::findByPhone matches the stored
        // string and AuthService::register puts every number through User::normalizePhone() first, so
        // the guard and the UNIQUE column see what the person dialling means rather than the keys
        // they happened to hit.
        $error = $h->expectHttp(static fn (): array => $service->register([
            'full_name' => 'Other Person',
            'email' => $h->email('case03b'),
            'password' => 'Sunfl0wer-9',
            'role' => 'seeker',
            'phone' => '+27821002003',
        ]), 409, 'phone_taken');
        assertSame('phone', $error->field, 'the phone conflict names the phone');
        assertSame(1, $h->count('users'), 'and it wrote nothing either');
        assertSame('+27821002003', $h->userRow((int) $first['user_id'])['phone'],
            'the first member is stored in the one form the guard matches on');
    }),

    caseFor('§13.4', 'a failed delivery leaves a working pending account', static function (Harness $h): void {
        $service = $h->service();
        $h->mailer->failNext = true;

        $out = $service->register($h->seekerPayload('case04'));
        $userId = (int) $out['user_id'];

        assertSame(true, $out['verification']['required'], 'the account is pending, not rolled back');
        assertSame(1, $h->mailer->count(), 'the delivery was attempted once');
        assertSame(1, $h->count('otp_codes'), 'the code row survives its undelivered mail');
        assertContains($h->log->text(), 'code delivery failed channel=email purpose=verify_email user_id=' . $userId,
            'the failure is said out loud');
        assertContains($h->log->text(), 'the account stays pending', 'and says what the member can still do');

        // The condition's other half: a pending account can safely ask for another message.
        $resend = $service->requestVerification($h->email('case04'));
        assertSame(true, $resend['ok'], 'the resend was accepted');
        assertSame(2, $h->mailer->count(), 'the second message was attempted');

        $confirmed = $service->confirmVerification($h->email('case04'), $h->mailer->lastCode());
        assertSame('ACTIVE', $confirmed['user']['status'], 'so one provider outage does not strand anybody');
        assertTruthy(!str_contains($h->log->text(), $h->mailer->lastCode()), 'no log line carries the digits');
    }),

    caseFor('§13.5', 'the right code verifies and opens a session', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case05'));
        $userId = (int) $out['user_id'];
        $code = $h->mailer->lastCode();

        $result = $service->confirmVerification($h->email('case05'), $code, 'php-tests', 'account.accofinder.test');

        assertKeys($result, ['ok', 'user', 'verified_via', 'cookie'], 'confirm payload');
        assertSame(true, $result['ok'], 'ok');
        assertSame('verify_email', $result['verified_via'], 'the purpose that was spent');
        assertSame('ACTIVE', $result['user']['status'], 'the account is active');
        assertTruthy(!isset($result['token']), 'the raw token never leaves the HttpOnly cookie');
        $token = (string) $result['cookie']['value'];
        assertSame(64, strlen($token), 'the cookie token is 256 bits');
        assertSame('cf_session', $result['cookie']['name'], 'cookie name');
        assertSame(true, $result['cookie']['httpOnly'], 'HttpOnly');
        assertSame('Lax', $result['cookie']['sameSite'], 'SameSite');
        assertSame('.accofinder.test', $result['cookie']['domain'], 'Domain, so platform and portal share it');
        assertSame(false, $result['cookie']['secure'], 'not Secure in a dev-shaped environment');
        assertSame(1209600, $result['cookie']['maxAge'], 'maxAge is the session TTL');

        $row = $h->userRow($userId);
        assertSame(true, $row['is_verified'], 'is_verified');
        assertTruthy($row['email_verified_at'] !== null, 'email_verified_at is stamped with the proof');
        assertSame('ACTIVE', $row['status'], 'the generated status column agrees with the flags');

        $preference = $h->fetchOne(
            "SELECT preferences->>'verify_email_verified_at' AS at FROM account.profiles WHERE user_id = :id",
            ['id' => $userId],
        );
        assertTruthy($preference !== null && $preference['at'] !== null, 'the profile records when the address was proved');

        // Stored as a keyed digest, never as digits, and the session is reachable with the cookie.
        $otp = $h->otpRow($userId, 'verify_email');
        assertSame(64, strlen((string) $otp['code_hash']), 'the stored code is a 64-character HMAC');
        assertMissing((string) $otp['code_hash'], $code, 'the digest is not the code');
        $sessions = $h->fetchOne('SELECT token_hash FROM account.sessions');
        assertSame(hash('sha256', $token), $sessions['token_hash'], 'the session is stored as sha256');
        assertMissing((string) $sessions['token_hash'], $token, 'the raw token is nowhere in the table');
        assertTruthy($service->authenticate($token)?->id === $userId, 'the session resolves');
        assertSame(1, $h->count('sessions'), 'exactly one session row was minted');
    }),

    caseFor('deployment · a cookie the browser is allowed to keep',
        'Domain= rides only on a host inside it; anywhere else the session is host-only',
        static function (Harness $h): void {
            $service = $h->service();
            $service->register($h->seekerPayload('case05domain'));
            $inside = $service->confirmVerification($h->email('case05domain'), $h->mailer->lastCode(),
                'php-tests', 'account.accofinder.test');

            // The shape development was built for: this host sits inside the configured domain, so
            // one cookie serves every subdomain of it.
            $renderedInside = Response::json(['ok' => true])->withCookie($inside['cookie'])->cookieHeaders();
            assertContains($renderedInside[0], 'Domain=.accofinder.test', 'an inside host keeps the shared domain');

            // The deployed shape that made every sign-in look broken. *.azurewebsites.net is a public
            // suffix, so a cookie naming .accofinder.test is discarded on arrival (RFC 6265
            // §5.2.3) and the member lands back on /login having done nothing wrong. Host-only is the
            // only cookie this browser will keep, so that is what gets written.
            $outside = $service->sessionCookie((string) $inside['cookie']['value'], 'acco-account.azurewebsites.net');
            assertSame('', $outside['domain'], 'a host outside the domain is given no Domain= at all');
            $renderedOutside = Response::json(['ok' => true])->withCookie($outside)->cookieHeaders();
            assertMissing($renderedOutside[0], 'Domain=', 'and the Set-Cookie line really carries no domain');
            assertContains($renderedOutside[0], 'cf_session=', 'while the cookie itself is still there');

            // The bare host of the configured domain counts as inside it.
            assertSame('.accofinder.test', $service->cookieDomainFor('accofinder.test'),
                'the domain itself may store a cookie for itself');
            assertSame('', $service->cookieDomainFor('acco-account.azurewebsites.net'),
                'an unrelated host may not');
        }),

    caseFor('§13.6', 'a wrong code is refused and charged', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case06'));
        $userId = (int) $out['user_id'];
        $code = $h->mailer->lastCode();

        $error = $h->expectHttp(
            static fn (): array => $service->confirmVerification($h->email('case06'), $h->wrongCode($code)),
            400,
            'invalid_code',
        );
        // The sentence an expired code gets too (§13.7), with the budget the member is spending added:
        // there is a live code here to charge, which is exactly what a caller with an expired row has
        // not got. Same 400, same error code, so nothing about the account is revealed by the suffix.
        assertContains($error->getMessage(), 'That code is wrong or has expired.', 'a wrong code shares the expired code\'s sentence');
        assertContains($error->getMessage(), '4 attempts left', 'and is told what is left of this code');

        assertSame(false, $h->userRow($userId)['is_verified'], 'a guess does not verify anything');
        assertSame(0, $h->count('sessions'), 'and mints no session');

        $otp = $h->otpRow($userId, 'verify_email');
        assertSame(1, (int) $otp['attempts'], 'the try was charged to the open code');
        assertSame(5, (int) $otp['max_attempts'], 'the cap was recorded on the row, not read from config later');

        // The real code still works: one wrong guess does not cost the member their verification.
        assertSame('verify_email', $service->confirmVerification($h->email('case06'), $code)['verified_via'],
            'the genuine code still verifies afterwards');
    }),

    caseFor('§13.7', 'an expired code is refused', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case07'));
        $userId = (int) $out['user_id'];
        $code = $h->mailer->lastCode();

        $h->sql("UPDATE account.otp_codes SET expires_at = now() - interval '2 minutes' WHERE user_id = :id", ['id' => $userId]);

        $error = $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case07'), $code), 400, 'invalid_code');
        assertSame('That code is wrong or has expired.', $error->getMessage(), 'expiry and a wrong guess are indistinguishable');
        assertSame(false, $h->userRow($userId)['is_verified'], 'the account is still pending');
        assertTruthy($h->otpRow($userId, 'verify_email')['consumed_at'] === null, 'an expired row is left alone, not spent');

        $service->requestVerification($h->email('case07'));
        assertSame('ACTIVE', $service->confirmVerification($h->email('case07'), $h->mailer->lastCode())['user']['status'],
            'a fresh code finishes the job');
    }),

    caseFor('§13.8', 'the attempt limit takes a code out of play', static function (Harness $h): void {
        // The gap the rollout list carried ("no attempt cap"), closed at cap 3. The counter lives on
        // the row, so lowering the setting later cannot unlock a code that is already half-spent.
        $service = $h->service(['CF_OTP_MAX_ATTEMPTS' => '3']);
        $out = $service->register($h->seekerPayload('case08'));
        $userId = (int) $out['user_id'];
        $code = $h->mailer->lastCode();
        $wrong = $h->wrongCode($code);

        $first = $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case08'), $wrong), 400, 'invalid_code');
        assertContains($first->getMessage(), '2 attempts left', 'the member is told how much room is left');

        $second = $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case08'), $wrong), 400, 'invalid_code');
        assertContains($second->getMessage(), '1 attempt left', 'and it counts down singularly');

        $third = $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case08'), $wrong), 429, 'too_many_attempts');
        assertContains($third->getMessage(), 'Request a new one', 'the answer is a new code, not another guess');

        // The digits became unguessable because the code is gone, not because the door is warm.
        $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case08'), $code), 400, 'invalid_code');

        assertSame(false, $h->userRow($userId)['is_verified'], 'still pending after the lock');
        $open = $h->fetchOne('SELECT count(*)::int AS n FROM account.otp_codes WHERE user_id = :id AND consumed_at IS NULL', ['id' => $userId]);
        assertSame(0, (int) $open['n'], 'no open code is left to guess against');

        $service->requestVerification($h->email('case08'));
        assertSame('ACTIVE', $service->confirmVerification($h->email('case08'), $h->mailer->lastCode())['user']['status'],
            'a new code after the lock verifies normally');
    }),

    caseFor('§13.9', 'a resend retires the code it replaces', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case09'));
        $userId = (int) $out['user_id'];
        $first = $h->mailer->lastCode();

        $service->requestVerification($h->email('case09'));
        $second = $h->mailer->lastCode();
        assertTruthy($first !== $second, 'the two messages carry different digits');

        $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case09'), $first), 400, 'invalid_code');
        assertSame(0, $h->count('sessions'), 'the rejected old code minted nothing');

        $retired = $h->fetchOne(
            'SELECT consumed_at FROM account.otp_codes WHERE user_id = :id ORDER BY id ASC LIMIT 1',
            ['id' => $userId],
        );
        assertTruthy($retired !== null && $retired['consumed_at'] !== null, 'the replaced code was retired, not left open');

        assertSame('ACTIVE', $service->confirmVerification($h->email('case09'), $second)['user']['status'],
            'only the newest code can be entered');
    }),

    caseFor('§13.10', 'a spent code cannot be spent again', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case10'));
        $userId = (int) $out['user_id'];
        $code = $h->mailer->lastCode();

        assertTruthy((string) $service->confirmVerification($h->email('case10'), $code)['cookie']['value'] !== '',
            'the first entry signs the member in');
        assertSame(1, $h->count('sessions'), 'with one session');

        $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case10'), $code), 400, 'invalid_code');
        assertSame(1, $h->count('sessions'), 'the replay minted no second session');

        $spent = $h->fetchOne('SELECT count(*)::int AS n FROM account.otp_codes WHERE user_id = :id AND consumed_at IS NOT NULL', ['id' => $userId]);
        assertSame(1, (int) $spent['n'], 'the one code that existed is spent');
        assertSame(true, $h->userRow($userId)['is_verified'], 'and the account state is untouched by the replay');
    }),

    caseFor('§13.11', 'a verified member signs in with their password', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case11'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case11'), $h->mailer->lastCode());

        $login = $service->login($h->email('case11'), 'Sunfl0wer-9', 'php-tests', 'account.accofinder.test', '127.0.0.1');

        assertKeys($login, ['user', 'token', 'cookie'], 'login payload');
        assertSame('ACTIVE', $login['user']['status'], 'active');
        assertTruthy(!isset($login['challenge_required']), 'a seeker is not sent a 2FA challenge');
        assertTruthy($service->authenticate((string) $login['token'])?->id === $userId, 'the session works');
        assertTruthy($h->userRow($userId)['last_login_at'] !== null, 'last_login_at is stamped');
        assertSame(2, $h->count('sessions'), 'the verify session plus this one');
    }),

    caseFor('§13.12', 'an unverified member is told what to do next', static function (Harness $h): void {
        $service = $h->service();
        $service->register(array_merge($h->seekerPayload('case12'), ['phone' => '+27 82 100 2012']));

        $error = $h->expectHttp(
            static fn (): array => $service->login($h->email('case12'), 'Sunfl0wer-9', 'php-tests', 'account.accofinder.test', '127.0.0.1'),
            403,
            'account_unverified',
        );
        $step = $error->details()['next_step'] ?? null;
        assertTruthy(is_array($step), 'the 403 carries a next step');
        assertSame('verify', $step['action'], 'the action is verify');
        assertSame('PENDING_VERIFICATION', $step['status'], 'the state is named explicitly');
        assertSame(['email', 'sms'], $step['channels'], 'both channels they gave us are offered');
        assertSame('/api/verify/resend', $step['routes']['resend'], 'the route that resends');
        assertSame('/api/verify', $step['routes']['confirm'], 'the route that confirms');
        assertContains((string) $step['page'], 'account.accofinder.test/verify', 'the page to send them to');

        assertSame(0, $h->count('sessions'), 'the right password alone mints nothing');
        assertSame(2, $h->count('otp_codes'), 'and the refused login issued no extra code');
    }),

    caseFor('§13.13', 'a wrong password and an unknown mailbox answer the same', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case13'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case13'), $h->mailer->lastCode());
        // Confirming the code hands out the session that carries the browser past the gate, so it is
        // recorded as the member's first signed-in moment (AuthService::confirmVerification calls the
        // same touchLastLogin a password login does). Baseline taken after that, so what this case
        // measures is the two rejected guesses below and nothing else.
        $atSignIn = $h->userRow($userId)['last_login_at'];
        assertTruthy($atSignIn !== null, 'the verification session is what last_login_at remembers');

        $wrong = $h->expectHttp(
            static fn (): array => $service->login($h->email('case13'), 'Sunfl0wer-WRONG', '', '', '127.0.0.1'),
            401,
            'invalid_credentials',
        );
        $unknown = $h->expectHttp(
            static fn (): array => $service->login($h->email('nobody-here'), 'Sunfl0wer-9', '', '', '127.0.0.1'),
            401,
            'invalid_credentials',
        );
        assertSame($wrong->getMessage(), $unknown->getMessage(), 'the two answers are indistinguishable');
        assertSame([], $unknown->details(), 'and neither says anything more');
        assertSame(1, $h->count('sessions'), 'neither mints a session beyond the verification one');

        // A missing account is still verified, against a real digest of the current scheme, so the
        // route does not answer "is this mailbox registered?" by returning early. Measured, not assumed.
        $started = microtime(true);
        try {
            $service->login($h->email('nobody-here'), 'Sunfl0wer-9', '', '', '127.0.0.1');
        } catch (\AccoFinder\Core\HttpException) {
        }
        $padding = (int) round((microtime(true) - $started) * 1000);
        assertTruthy($padding >= 5, 'the unknown-mailbox path paid for a hash anyway (' . $padding . ' ms)');

        $recorded = $h->fetchOne("SELECT attempts FROM account.auth_throttle WHERE bucket = 'login|account|nobody-here@accofinder.test'");
        assertTruthy($recorded !== null, 'a missing account is still charged to the throttle');
        assertSame(2, (int) $recorded['attempts'], 'twice, for the two guesses above');

        assertSame($atSignIn, $h->userRow($userId)['last_login_at'], 'a rejected password is not a login');
    }),

    caseFor('§13.14', 'a suspended account is refused and signed out everywhere', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case14'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case14'), $h->mailer->lastCode());

        $login = $service->login($h->email('case14'), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
        assertSame(2, $h->count('sessions'), 'the member was signed in');

        $suspended = $service->adminSetSuspended($userId, true, 1);
        assertSame('SUSPENDED', $suspended->status(), 'status names the suspension');
        assertSame(0, $h->count('sessions'), 'suspending drops every live session now');

        $error = $h->expectHttp(
            static fn (): array => $service->login($h->email('case14'), 'Sunfl0wer-9', '', '', '127.0.0.1'),
            403,
            'account_suspended',
        );
        assertContains($error->getMessage(), 'suspended', 'the reason is stated');
        assertTruthy($service->authenticate((string) $login['token']) === null, 'the old cookie is dead');

        $service->adminSetSuspended($userId, false, 1);
        assertSame('ACTIVE', $service->login($h->email('case14'), 'Sunfl0wer-9', '', '', '127.0.0.1')['user']['status'],
            'lifting the suspension restores the sign-in');
    }),

    caseFor('§13.15', 'a known address gets a link that is stored as a hash', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case15'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case15'), $h->mailer->lastCode());
        $h->mailer->reset();

        $result = $service->forgotPassword($h->email('case15'), '127.0.0.1');
        assertSame(true, $result['ok'], 'ok');
        assertTruthy(!isset($result['dev_link']), 'CF_DEV_REVEAL_OTP off, so the answer carries no token');

        $mail = $h->mailer->last();
        assertSame('Reset your AccoFinder password', $mail['subject'], 'subject');
        assertContains($mail['body'], '/reset?token=', 'the link is a token, not a password');
        assertContains($mail['body'], 'works once and expires in 20 minutes', 'the TTL is the one the server enforces');

        $token = resetToken($mail['body']);
        $stored = $h->fetchOne('SELECT token_hash, user_id, created_ip, attempts, used_at FROM account.password_resets');
        assertTruthy($stored !== null, 'the link exists as one row');
        assertSame(hash('sha256', $token), $stored['token_hash'], 'the row holds sha256 of the token');
        assertMissing((string) $stored['token_hash'], $token, 'the raw token is not what is stored');
        assertSame($userId, (int) $stored['user_id'], 'the link belongs to that account');
        assertSame('127.0.0.1', $stored['created_ip'], 'the requesting address is recorded');
        assertSame(0, (int) $stored['attempts'], 'the attempt counter starts at zero');
        assertSame(null, $stored['used_at'], 'and it is not yet burned');
    }),

    caseFor('§13.16', 'an unknown address is answered identically and mailed nothing', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case16'));
        $service->confirmVerification($h->email('case16'), $h->mailer->lastCode());
        $h->mailer->reset();

        $known = $service->forgotPassword($h->email('case16'), '127.0.0.1');
        $knownMail = $h->mailer->count();
        $h->mailer->reset();

        $unknown = $service->forgotPassword($h->email('case16-nope'), '127.0.0.1');

        assertSame(['ok'], array_keys($unknown), 'the unknown address gets one key: ok');
        assertSame($known, $unknown, 'and it is the same answer a known address got');
        assertSame(0, $h->mailer->count(), 'nothing was mailed for it');
        assertSame(1, $h->count('password_resets'), 'and no link was created for it');
        assertSame(1, $h->count('users'), 'nothing was registered, suspended or deleted on the way');
        assertSame(1, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.password_resets WHERE user_id = :id', [
            'id' => (int) $out['user_id'],
        ])['n'], 'and the one link that exists belongs to the address that asked');
        assertSame(1, $knownMail, 'the known address was mailed once, which is the answer it is compared against');
    }),

    caseFor('§13.17', 'a valid link changes the password and clears the account', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case17'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case17'), $h->mailer->lastCode());
        $login = $service->login($h->email('case17'), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
        $h->mailer->reset();

        $service->forgotPassword($h->email('case17'), '127.0.0.1');
        $token = resetToken($h->mailer->last()['body']);

        $before = $h->userRow($userId);
        // Two live credentials at this point, not one: confirming the code minted the session that
        // carried the browser past the gate (§13.5) and the password login above minted a second.
        // A reset that revoked only the one it was handed would leave the verification cookie valid.
        assertSame(2, $h->count('sessions'), 'the verification session and the password session are both standing');

        $result = $service->resetPassword(['token' => $token, 'password' => 'Newdoor-42', 'password_confirm' => 'Newdoor-42']);

        assertKeys($result, ['ok', 'sessions_revoked'], 'reset payload');
        assertSame(true, $result['ok'], 'ok');
        assertSame(2, (int) $result['sessions_revoked'], 'the reset took both');
        assertSame(0, $h->count('sessions'), 'and left neither');
        assertTruthy($service->authenticate((string) $login['token']) === null, 'the old cookie is dead');

        $after = $h->userRow($userId);
        assertTruthy($after['password_hash'] !== $before['password_hash'], 'the digest changed');
        assertTruthy(password_verify('Newdoor-42', (string) $after['password_hash']), 'the new password is the one stored');
        assertTruthy((string) $after['password_changed_at'] > (string) $before['password_changed_at'],
            'password_changed_at moved with the digest, in the same statement');
        assertSame(true, $after['is_verified'], 'a reset does not un-verify a proved address');

        $link = $h->fetchOne('SELECT used_at FROM account.password_resets WHERE user_id = :id', ['id' => $userId]);
        assertTruthy($link !== null && $link['used_at'] !== null, 'the spent link is marked used');
        $open = $h->fetchOne('SELECT count(*)::int AS n FROM account.otp_codes WHERE user_id = :id AND consumed_at IS NULL', ['id' => $userId]);
        assertSame(0, (int) $open['n'], 'and no verification code is left standing');

        // §8's last bullet — "notify the user that their password was changed" — is a requirement,
        // so it is read from the message the mailer actually received rather than from a flag.
        $notice = $h->mailer->last();
        assertSame('Your AccoFinder password was changed', $notice['subject'], 'the change notice subject');
        assertSame($h->email('case17'), $notice['to'], 'sent to the address that was reset');
        assertContains($notice['body'], '2 signed-in devices were signed out', 'and it says what the reset did');
        assertTruthy(!preg_match('#token=[0-9a-f]#', $notice['body']),
            'a change notice carries no link to click: telling somebody their account changed is not a way back in');
    }),

    caseFor('§13.18', 'unknown, exhausted, reused and expired links all get one answer', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case18'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case18'), $h->mailer->lastCode());
        $h->mailer->reset();

        $service->forgotPassword($h->email('case18'), '127.0.0.1');
        $token = resetToken($h->mailer->last()['body']);

        $unknown = $h->expectHttp(static fn (): array => $service->resetPassword([
            'token' => str_repeat('0f', 32), 'password' => 'Newdoor-42', 'password_confirm' => 'Newdoor-42',
        ]), 400, 'invalid_reset_link');
        $blank = $h->expectHttp(static fn (): array => $service->resetPassword([
            'token' => '', 'password' => 'Newdoor-42', 'password_confirm' => 'Newdoor-42',
        ]), 400, 'invalid_reset_link');
        assertSame($unknown->getMessage(), $blank->getMessage(), 'a blank and an invented token answer alike');

        // A real link with a weak new password is charged, not silently forgiven, and the account's
        // password stays where it was while that happens.
        for ($try = 1; $try <= 5; $try++) {
            $rejected = $h->expectHttp(static fn (): array => $service->resetPassword([
                'token' => $token, 'password' => 'short', 'password_confirm' => 'short',
            ]), 422, 'validation_failed');
            assertTruthy(isset($rejected->fields()['password']), 'the form still gets its field error');
        }
        assertSame(5, (int) $h->fetchOne('SELECT attempts FROM account.password_resets WHERE user_id = :id', ['id' => $userId])['attempts'],
            'five rejected submissions, counted on the link');
        assertTruthy(password_verify('Sunfl0wer-9', (string) $h->userRow($userId)['password_hash']),
            'and the password is untouched by the attempts');

        $exhausted = $h->expectHttp(static fn (): array => $service->resetPassword([
            'token' => $token, 'password' => 'Newdoor-42', 'password_confirm' => 'Newdoor-42',
        ]), 400, 'invalid_reset_link');
        assertSame($unknown->getMessage(), $exhausted->getMessage(), 'an exhausted link says the same words as a forgery');

        $service->forgotPassword($h->email('case18'), '127.0.0.1');
        $fresh = resetToken($h->mailer->last()['body']);
        assertSame(true, $service->resetPassword(['token' => $fresh, 'password' => 'Newdoor-42', 'password_confirm' => 'Newdoor-42'])['ok'],
            'a new link works, and the exhausted one is out of play for good');

        $replay = $h->expectHttp(static fn (): array => $service->resetPassword([
            'token' => $fresh, 'password' => 'Another-77', 'password_confirm' => 'Another-77',
        ]), 400, 'invalid_reset_link');
        assertSame($unknown->getMessage(), $replay->getMessage(), 'a reused link says nothing new');

        $service->forgotPassword($h->email('case18'), '127.0.0.1');
        $aged = resetToken($h->mailer->last()['body']);
        $h->sql("UPDATE account.password_resets SET expires_at = now() - interval '5 minutes' WHERE user_id = :id", ['id' => $userId]);
        $timeout = $h->expectHttp(static fn (): array => $service->resetPassword([
            'token' => $aged, 'password' => 'Another-77', 'password_confirm' => 'Another-77',
        ]), 400, 'invalid_reset_link');
        assertSame($unknown->getMessage(), $timeout->getMessage(), 'and so does an expired one');
        assertTruthy(password_verify('Newdoor-42', (string) $h->userRow($userId)['password_hash']),
            'the last good reset is what still stands');
    }),

    caseFor('§13.19', 'the new password signs the member in', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case19'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case19'), $h->mailer->lastCode());
        $h->mailer->reset();

        $service->forgotPassword($h->email('case19'), '127.0.0.1');
        $reset = $service->resetPassword([
            'token' => resetToken($h->mailer->last()['body']),
            'password' => 'Newdoor-42',
            'password_confirm' => 'Newdoor-42',
        ]);

        // The account was already proved, so the reset answer carries no verification step.
        assertTruthy(!isset($reset['verification_required']), 'a verified account is not sent back through verification');

        $login = $service->login($h->email('case19'), 'Newdoor-42', 'php-tests', 'account.accofinder.test', '127.0.0.1');
        assertSame('ACTIVE', $login['user']['status'], 'a reset never costs the member their verified state');
        assertTruthy($service->authenticate((string) $login['token'])?->id === $userId, 'and the new session works');
    }),

    caseFor('§13.20', 'the old password stops working at the moment of the reset', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case20'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case20'), $h->mailer->lastCode());
        $h->mailer->reset();

        $service->forgotPassword($h->email('case20'), '127.0.0.1');
        $reset = $service->resetPassword([
            'token' => resetToken($h->mailer->last()['body']),
            'password' => 'Newdoor-42',
            'password_confirm' => 'Newdoor-42',
        ]);

        // The reset answer does carry the verification step for an unproved account, which is the
        // path §13.12's next_step exists for: a pending member can still recover their password.
        assertTruthy(!isset($reset['verification_required']), 'this account had already proved its mailbox');

        $error = $h->expectHttp(
            static fn (): array => $service->login($h->email('case20'), 'Sunfl0wer-9', '', '', '127.0.0.1'),
            401,
            'invalid_credentials',
        );
        assertSame('Email or password is incorrect.', $error->getMessage(), 'no hint that a reset happened');
        assertSame([], $error->details(), 'and nothing extra is said at all');
        assertTruthy(password_verify('Newdoor-42', (string) $h->userRow($userId)['password_hash']), 'the new one is the only one');
    }),

    caseFor('§13.21', 'logout revokes one session and a reset revokes every one', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register($h->seekerPayload('case21'));
        $userId = (int) $out['user_id'];
        $service->confirmVerification($h->email('case21'), $h->mailer->lastCode());
        $h->mailer->reset();

        $phone = $service->login($h->email('case21'), 'Sunfl0wer-9', 'phone', 'account.accofinder.test', '127.0.0.1');
        $laptop = $service->login($h->email('case21'), 'Sunfl0wer-9', 'laptop', 'account.accofinder.test', '127.0.0.1');
        assertSame(3, $h->count('sessions'), 'the verify session plus two devices');

        $logout = $service->logout((string) $phone['token'], 'account.accofinder.test');
        assertSame(true, $logout['revoked'], 'logout reports the row it removed');
        assertSame(0, (int) $logout['cookie']['maxAge'], 'and hands back an expired cookie');
        assertTruthy($service->authenticate((string) $phone['token']) === null, 'the signed-out token is dead');
        assertTruthy($service->authenticate((string) $laptop['token'])?->id === $userId, 'the other device survives');

        $service->forgotPassword($h->email('case21'), '127.0.0.1');
        $reset = $service->resetPassword([
            'token' => resetToken($h->mailer->last()['body']),
            'password' => 'Newdoor-42',
            'password_confirm' => 'Newdoor-42',
        ]);
        // Two were left standing when the link was spent — the verification session and the laptop —
        // and a reset that revoked only the newest one would leave a cookie that still opens the
        // account. §8 asks for every session, so that is what the count says.
        assertSame(2, (int) $reset['sessions_revoked'], 'the reset revoked every session that was left');
        assertSame(0, $h->count('sessions'), 'nothing is signed in anywhere');
        assertTruthy($service->authenticate((string) $laptop['token']) === null, 'including the token that was valid a moment ago');

        // Logging out a token nobody holds is a no-op, not an error, and not a way to probe.
        assertSame(false, $service->logout(SessionToken::generate())['revoked'], 'an unknown token revokes nothing');
        assertSame(0, $h->count('sessions'), 'and changes nothing');
    }),

    caseFor('§13.22', 'rate limits bite and two requests cannot spend one credential', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register(array_merge($h->seekerPayload('case22'), ['phone' => '+27 82 100 2022']));
        $userId = (int) $out['user_id'];

        // (a) three codes per window, and the wait is measured rather than assumed.
        $service->requestVerification($h->email('case22'));
        $service->requestVerification($h->email('case22'));
        $blocked = $h->expectHttp(static fn (): array => $service->requestVerification($h->email('case22')), 429, 'too_many_codes');
        $retryAfter = (int) $blocked->details()['retry_after'];
        assertTruthy($retryAfter > 0 && $retryAfter <= 60, 'the 429 quotes a wait inside the window (' . $retryAfter . 's)');
        assertSame('wait', $blocked->details()['next_step']['action'], 'and the screen knows to count it down');
        // The cap is per purpose, which is what makes it a resend limit rather than a limit on the
        // account: registration issued a verify_phone code as well, and that row is not this window's
        // business. Four rows exist, three of them are the mailbox's.
        assertSame(3, (int) $h->fetchOne(
            'SELECT count(*)::int AS n FROM account.otp_codes WHERE user_id = :id AND purpose = :purpose',
            ['id' => $userId, 'purpose' => 'verify_email'],
        )['n'], 'the fourth request issued nothing');
        assertSame(1, (int) $h->fetchOne(
            'SELECT count(*)::int AS n FROM account.otp_codes WHERE user_id = :id AND purpose = :purpose',
            ['id' => $userId, 'purpose' => 'verify_phone'],
        )['n'], 'while the one SMS code registration sent is untouched');

        // (b) the login lockout runs before the password is looked at, so the guesses stop costing work.
        $locked = $h->service(['CF_LOGIN_MAX_ATTEMPTS' => '3', 'CF_LOGIN_BLOCK_MINUTES' => '5']);
        for ($try = 1; $try <= 3; $try++) {
            $h->expectHttp(static fn (): array => $locked->login($h->email('case22'), 'wrong-' . $try, '', '', '127.0.0.1'), 401, 'invalid_credentials');
        }
        $hot = $h->expectHttp(
            static fn (): array => $locked->login($h->email('case22'), 'Sunfl0wer-9', '', '', '127.0.0.1'),
            429,
            'too_many_login_attempts',
        );
        $lockWait = (int) $hot->details()['retry_after'];
        assertTruthy($lockWait > 240 && $lockWait <= 300, 'the right password is refused for the configured five minutes (' . $lockWait . 's)');
        assertSame('wait', $hot->details()['next_step']['action'], 'with the same wait shape as the code door');
        assertSame(0, $h->count('sessions'), 'a locked account mints nothing');

        // (c) one code, two requests. A second connection holds the spend while the service reaches
        // for the same row, so this is mutual exclusion at the database, not a mock of it.
        $code = $h->mailer->lastCode();
        $otp = $h->otpRow($userId, 'verify_email');
        assertTruthy($otp !== null, 'the pending code is there to race over');

        $other = $h->rawPdo();
        $observed = '';
        try {
            $other->beginTransaction();
            $spend = $other->prepare('UPDATE account.otp_codes SET consumed_at = now() WHERE id = :id AND consumed_at IS NULL');
            $spend->execute(['id' => (int) $otp['id']]);
            assertSame(1, $spend->rowCount(), 'the other connection spent the row first, inside its open transaction');
            $h->sql("SET lock_timeout = 500");
            try {
                $race = $service->confirmVerification($h->email('case22'), $code);
                $observed = 'returned a session for ' . (string) $race['user']['email'];
            } catch (PDOException $error) {
                $observed = (str_contains($error->getMessage(), 'lock timeout') || str_contains($error->getMessage(), '55P03'))
                    ? 'blocked on the row'
                    : $error->getMessage();
            } catch (\AccoFinder\Core\HttpException $error) {
                $observed = $error->errorCode();
            } finally {
                $h->sql('SET lock_timeout = 0');
            }

            assertSame('blocked on the row', $observed, 'the second spend waited for the first');
            assertSame(0, $h->count('sessions'), 'while it waited it minted nothing');

            $other->commit();
            $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case22'), $code), 400, 'invalid_code');
            assertSame(0, $h->count('sessions'), 'and once the first spend is real, the same code cannot sign in');
        } finally {
            if ($other->inTransaction()) {
                $other->rollBack();
            }
        }

        // (d) the same for a reset link: a second tab waits instead of writing a second password.
        $service->forgotPassword($h->email('case22'), '127.0.0.1');
        $token = resetToken($h->mailer->last()['body']);
        $tokenHash = hash('sha256', $token);
        $before = (string) $h->userRow($userId)['password_hash'];

        $other = $h->rawPdo();
        $started = microtime(true);
        try {
            $other->beginTransaction();
            $held = $other->prepare('SELECT token_hash FROM account.password_resets WHERE token_hash = :h FOR UPDATE');
            $held->execute(['h' => $tokenHash]);
            $held->fetch();

            $h->sql("SET lock_timeout = 500");
            $second = '';
            try {
                $service->resetPassword(['token' => $token, 'password' => 'Raced-4433', 'password_confirm' => 'Raced-4433']);
                $second = 'reset succeeded while the link was locked';
            } catch (PDOException $error) {
                $second = (str_contains($error->getMessage(), 'lock timeout') || str_contains($error->getMessage(), '55P03'))
                    ? 'blocked on the link'
                    : $error->getMessage();
            } finally {
                $h->sql('SET lock_timeout = 0');
            }

            assertSame('blocked on the link', $second, 'openForSpend held the row against a second tab');
            assertTruthy(microtime(true) - $started >= 0.4, 'and it really waited for the timeout');
            assertSame($before, (string) $h->userRow($userId)['password_hash'], 'no password was written by the blocked request');

            $other->commit();
            assertSame(true, $service->resetPassword(['token' => $token, 'password' => 'Raced-4433', 'password_confirm' => 'Raced-4433'])['ok'],
                'the same link still works once it is free — one reset, not two');

            $h->expectHttp(static fn (): array => $service->resetPassword([
                'token' => $token, 'password' => 'Thirdtime-9', 'password_confirm' => 'Thirdtime-9',
            ]), 400, 'invalid_reset_link');
        } finally {
            if ($other->inTransaction()) {
                $other->rollBack();
            }
        }
    }),

    caseFor('condition 1', 'Argon2id hashes new accounts and upgrades old ones silently', static function (Harness $h): void {
        // Production shape: the shipped Argon2 parameters, so the digest is the one a real account gets.
        $service = $h->service(['CF_ARGON2_MEMORY_KIB' => '19456', 'CF_ARGON2_TIME_COST' => '2', 'CF_ARGON2_THREADS' => '1']);
        assertTruthy(defined('PASSWORD_ARGON2ID'), 'this PHP build can do Argon2id');

        $out = $service->register($h->seekerPayload('case23'));
        $userId = (int) $out['user_id'];
        // Taken now, not at the bottom of the case: the legacy account registered below sends its own
        // code through the same stub, and lastCode() would answer for that member instead.
        $code = $h->mailer->lastCode();
        $digest = (string) $h->userRow($userId)['password_hash'];
        assertTruthy(str_starts_with($digest, '$argon2id$v=19$m=19456,t=2,p=1$'), 'new digests are Argon2id at the OWASP floor, got ' . $digest);
        assertTruthy(password_verify('Sunfl0wer-9', $digest), 'and the password verifies against it');

        // The fallback a build without Argon2id has to have, and the account it writes.
        $bcryptService = $h->service(['CF_PASSWORD_ALGORITHM' => 'bcrypt', 'CF_PASSWORD_COST' => '6']);
        $legacy = $bcryptService->register($h->seekerPayload('case23-legacy'));
        $legacyId = (int) $legacy['user_id'];
        $bcryptDigest = (string) $h->userRow($legacyId)['password_hash'];
        assertTruthy(str_starts_with($bcryptDigest, '$2y$06$'), 'the bcrypt fallback writes a bcrypt digest, got ' . $bcryptDigest);
        assertTruthy(password_verify('Sunfl0wer-9', $bcryptDigest), 'which the member can sign in with');
        $bcryptService->confirmVerification($h->email('case23-legacy'), $h->mailer->lastCode());

        // Rehash-on-login: that bcrypt row is now in a deployment that has Argon2id. The same
        // production-parameter service that made the first account, because a rehash is only "not
        // needed" when the digest already carries the parameters the deployment hashes with today —
        // a cheaper service would legitimately rewrite it and the case would prove nothing.
        $changedBefore = (string) $h->userRow($legacyId)['password_changed_at'];
        $login = $service->login($h->email('case23-legacy'), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
        assertTruthy(isset($login['token']), 'the legacy bcrypt account signs in');

        $upgraded = (string) $h->userRow($legacyId)['password_hash'];
        assertTruthy(str_starts_with($upgraded, '$argon2id$'), 'and its digest was upgraded on the way through, got ' . $upgraded);
        assertContains($upgraded, 'm=19456,t=2,p=1', 'to the shipped OWASP parameters, not to a cheaper test setting');
        assertTruthy(password_verify('Sunfl0wer-9', $upgraded), 'with the same password still working');
        assertSame($changedBefore, (string) $h->userRow($legacyId)['password_changed_at'],
            'and because nobody changed a password, password_changed_at did not move');
        assertContains($h->log->text(), 'password digest upgraded to the current scheme for user id=' . $legacyId, 'the upgrade is logged');

        // An account already at the current scheme is rewritten no further.
        $steady = (string) $h->userRow($userId)['password_hash'];
        $service->confirmVerification($h->email('case23'), $code);
        assertSame($steady, (string) $h->userRow($userId)['password_hash'], 'verifying is not a rehash');

        $again = $service->login($h->email('case23'), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
        assertTruthy(isset($again['token']), 'the Argon2id account signs in');
        assertSame($steady, (string) $h->userRow($userId)['password_hash'], 'a current digest is not rewritten on every login');

        // A rejected password upgrades nothing: the login route is not a way to churn rows.
        $h->expectHttp(static fn (): array => $service->login($h->email('case23'), 'nope-nope', '', '', '127.0.0.1'), 401, 'invalid_credentials');
        assertSame($steady, (string) $h->userRow($userId)['password_hash'], 'a failed login leaves the digest alone');

        // And a deployment that has fallen back to bcrypt does not use it to downgrade a strong row.
        $downgrade = $bcryptService->login($h->email('case23'), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
        assertTruthy(isset($downgrade['token']), 'the member still gets in on the fallback build');
        assertTruthy(str_starts_with((string) $h->userRow($userId)['password_hash'], '$argon2id$'),
            'the fallback scheme does not replace an Argon2id digest with a weaker one');
    }),

    caseFor('§13.12 + condition 3', 'a member whose mailbox is unreachable recovers over SMS', static function (Harness $h): void {
        $service = $h->service();
        $out = $service->register(array_merge($h->seekerPayload('case24'), ['phone' => '+27 82 100 2024']));
        $userId = (int) $out['user_id'];

        assertSame(['email', 'sms'], $out['verification']['channels'], 'both channels were offered at registration');
        assertSame(1, $h->sms->count(), 'the phone got its own message');
        assertSame(2, $h->count('otp_codes'), 'as two separate purpose rows');

        $error = $h->expectHttp(
            static fn (): array => $service->login($h->email('case24'), 'Sunfl0wer-9', '', '', '127.0.0.1'),
            403,
            'account_unverified',
        );
        assertSame(['email', 'sms'], $error->details()['next_step']['channels'], 'the recovery path offers the phone too');

        $service->requestVerification($h->email('case24'), 'sms');
        $smsCode = $h->sms->lastCode();
        assertContains($h->sms->sent[1]['body'], 'phone verification code', 'the SMS says what it is for');

        $h->expectHttp(static fn (): array => $service->confirmVerification($h->email('case24'), $h->wrongCode($smsCode)), 400, 'invalid_code');

        $confirmed = $service->confirmVerification($h->email('case24'), $smsCode);
        assertSame('verify_phone', $confirmed['verified_via'], 'the SMS code was the one spent');
        assertSame('ACTIVE', $confirmed['user']['status'], 'and it is enough to activate the account');

        $row = $h->userRow($userId);
        assertSame(true, $row['is_verified'], 'is_verified');
        assertSame(null, $row['email_verified_at'], 'but the mailbox was never proved, so its timestamp stays NULL');

        $preference = $h->fetchOne(
            "SELECT preferences->>'verify_phone_verified_at' AS at FROM account.profiles WHERE user_id = :id",
            ['id' => $userId],
        );
        assertTruthy($preference !== null && $preference['at'] !== null, 'the phone proof is recorded on the profile');

        // A signed-in member verifies a phone through their own session: the call takes the User, and
        // there is no route that accepts a user_id and hands back somebody else's challenge.
        $issued = $service->requestPhoneOtp($service->userById($userId));
        assertSame(true, $issued['ok'], 'the session-scoped phone OTP was issued');
        assertSame('sms', $issued['channel'], 'on SMS');
        assertTruthy(!isset($issued['dev_code']), 'CF_DEV_REVEAL_OTP off means the response carries no digits');

        $h->expectHttp(static fn (): array => $service->verifyPhoneOtp($service->userById($userId), '12'), 422, 'validation_failed');
        assertSame(true, $service->verifyPhoneOtp($service->userById($userId), $h->sms->lastCode())['ok'],
            'the session-scoped code verified');
        assertTruthy($service->userById($userId)->phone === '+27821002024',
            'and the number on the account is the one proved, in the one stored form: the member typed '
            . 'it with spaces and AuthService::register() put it through User::normalizePhone() first');
    }),

    caseFor('§15 "Do not disable security controls to make the flow work"',
        'CF_DEV_REVEAL_OTP answers only on a dev box', static function (Harness $h): void {
        // The flag's whole use is also its whole danger: it puts a live six-digit code, or a working
        // reset link, into an HTTP response body — which answers "does this address exist" and hands
        // whoever reads it a credential. One switch should not be enough to open that.
        //
        // The control that matters is `staging`. Config::isDev() calls anything that is not the
        // literal string `prod` a development box, so a deployment that names its environment
        // `production` or `staging` is, by that reading, not dev — and the flag alone would have
        // been the only thing between a caller and somebody else's code.
        $closed = ['production', 'staging', 'prod', 'test'];

        foreach ($closed as $i => $env) {
            $service = $h->service(['CF_DEV_REVEAL_OTP' => 'true', 'CF_APP_ENV' => $env]);
            $tag = 'case25' . $i;
            $phone = '+27 82 100 250' . $i;

            $out = $service->register(array_merge($h->seekerPayload($tag), ['phone' => $phone]));
            assertTruthy(!isset($out['verification']['dev_codes']),
                $env . ': the registration payload carries no codes');
            assertTruthy(preg_match('/^\d{6}$/', $h->mailer->lastCode()) === 1,
                $env . ': the mailbox still received a real six-digit code, so this is concealment, not a shut-off');

            $resent = $service->requestVerification($h->email($tag), 'email');
            assertTruthy(!isset($resent['dev_codes']), $env . ': a resend carries no code');
            assertTruthy(preg_match('/^\d{6}$/', $h->mailer->lastCode()) === 1,
                $env . ': and the resent code was delivered');

            $issued = $service->requestPhoneOtp($service->userById((int) $out['user_id']));
            assertTruthy(!isset($issued['dev_code']), $env . ': the phone challenge carries no code');
            assertTruthy(preg_match('/^\d{6}$/', $h->sms->lastCode()) === 1,
                $env . ': while the SMS still carried one');

            $forgot = $service->forgotPassword($h->email($tag), '127.0.0.1');
            assertTruthy(!isset($forgot['dev_link']), $env . ': the forgot payload carries no link');
            assertTruthy(linkInMail($h->mailer->last()['body']) !== '',
                $env . ': while the reset mail still carries a usable link');
        }

        // And the gate is a gate, not a permanently-shut valve: on the box the flag names, the
        // same settings put the digits back, so every case that reads a code out of a response
        // still measures real behaviour rather than an always-empty payload.
        $dev = $h->service(['CF_DEV_REVEAL_OTP' => 'true', 'CF_APP_ENV' => 'dev']);
        $tag = 'case25dev';
        $out = $dev->register(array_merge($h->seekerPayload($tag), ['phone' => '+27 82 100 2599']));

        assertTruthy(isset($out['verification']['dev_codes']['email']), 'dev: the email code is revealed');
        assertTruthy(preg_match('/^\d{6}$/', (string) $out['verification']['dev_codes']['email']) === 1,
            'and it is the code that was mailed');
        assertSame($out['verification']['dev_codes']['email'], $h->mailer->lastCode(),
            'the revealed digits are the delivered ones, not a second read of the table');

        $forgot = $dev->forgotPassword($h->email($tag), '127.0.0.1');
        assertTruthy(isset($forgot['dev_link'])
            && str_contains((string) $forgot['dev_link'], '/reset?token='), 'dev: the reset link is revealed');

        // The flag is still the other half of the pair — a dev box with it off reveals nothing,
        // which is what the rest of this suite runs on.
        $quiet = $h->service(['CF_APP_ENV' => 'dev']);
        assertTruthy(!isset($quiet->register($h->seekerPayload('case25quiet'))['verification']['dev_codes']),
            'dev with the flag off still reveals nothing');
    }),

    caseFor('condition 3 · a sign-in the browser refused says so',
        '/session-check redirects a kept session and reports a refused one',
        static function (Harness $h): void {
            $service = $h->service();
            $tag = 'case26check';
            $service->register($h->seekerPayload($tag));
            $service->confirmVerification($h->email($tag), $h->mailer->lastCode(), 'php-tests', 'account.accofinder.test');
            $token = $service->login($h->email($tag), 'Sunfl0wer-9', 'php-tests',
                'account.accofinder.test', '127.0.0.1')['token'];

            /* One controller per request, exactly as the kernel does it. PageController reads the signed-in
               account at most once per instance (PageController.php:24-33), which is safe in the shipped
               service because PHP hands that object one request per process — and it is a trap here: one
               instance asked about five different cookie jars would answer with the first one for all of them. */
            $portal = 'http://portal.accofinder.test/dashboard';

            // The good half: a session that arrives is a silent handoff, not a page.
            $kept = $h->pages()->sessionCheck(getPage('/session-check', ['next' => $portal], ['cf_session' => $token]));
            assertSame(302, $kept->status(), 'a cookie that came back is a redirect');
            assertSame([$portal], $kept->headers()['location'] ?? [], 'and the target is the ?next= the whitelist accepted');
            assertSame('', $kept->body(), 'with nothing rendered in between');

            // The half that used to be invisible: this host cannot carry the cookie the session was
            // written for, which is exactly the deployed shape that turned a landlord login into a loop.
            $refused = $h->pages()->sessionCheck(getPage('/session-check', ['next' => $portal], [],
                'acco-account.azurewebsites.net'));
            assertSame(200, $refused->status(), 'a session nobody sent answers with a screen, not a redirect');
            assertTruthy(!isset($refused->headers()['location']), 'and no Location header to bounce the browser on');
            assertContains($refused->body(), 'did not keep the session', 'the screen names what happened');
            assertContains($refused->body(), 'acco-account.azurewebsites.net', 'with the measured host');
            assertContains($refused->body(), '.accofinder.test', 'and the domain the cookie asks for');
            assertMissing($refused->body(), 'http-equiv="refresh"', 'nothing on it moves the browser by itself');

            // The other cause, drawn only when the addresses rule this one out: a browser that kept
            // nothing although it could have. Same host family as the cookie domain, no cookie sent.
            $blocked = $h->pages()->sessionCheck(getPage('/session-check', ['next' => '/listings'], [],
                'account.accofinder.test'));
            assertContains($blocked->body(), 'The address is not the reason',
                'an inside-the-domain host with no cookie is a browser problem, and the screen says so');
            assertMissing($blocked->body(), 'not your password',
                'while the deployment blame only appears when the deployment is the blame');

            // Two doors this route must not open: itself (the check would restart) and an off-whitelist
            // host (the same ?next= whitelist the login page enforces, on a route that answers 302).
            $loop = $h->pages()->sessionCheck(getPage('/session-check', ['next' => '/session-check'],
                ['cf_session' => $token]));
            assertSame(['http://accofinder.test'], $loop->headers()['location'] ?? [],
                'a ?next= naming this route lands on the platform instead of re-running the check');

            $wide = $h->pages()->sessionCheck(getPage('/session-check', ['next' => 'https://evil.example/x'],
                ['cf_session' => $token]));
            assertSame(['http://accofinder.test'], $wide->headers()['location'] ?? [],
                'and an off-whitelist ?next= never reaches the Location header');
        }),

    caseFor('deployment · a domain the browser will not share',
        'a single-label cookie domain is treated as host-only and the handoff hands over instead',
        static function (Harness $h): void {
            // `*.localhost` is the shape this project used before `.test`: every engine narrows
            // Domain=.accofinder.localhost to the issuing host, so a service that reports it as a
            // shared domain answers "the browser will carry this" and skips the ticket.
            $service = $h->service(['CF_COOKIE_DOMAIN' => '.accofinder.localhost']);
            $tag = 'case26single';
            $service->register($h->seekerPayload($tag));
            $token = (string) $service->confirmVerification($h->email($tag), $h->mailer->lastCode(),
                'php-tests', 'account.accofinder.localhost')['cookie']['value'];

            assertSame('', $service->cookieDomainFor('account.accofinder.localhost'),
                'a host inside a single-label domain still gets no shared Domain=');

            $pages = $h->pages(['CF_COOKIE_DOMAIN' => '.accofinder.localhost']);
            $kept = $pages->sessionCheck(getPage('/session-check', ['next' => 'http://accofinder.localhost/'],
                ['cf_session' => $token], 'account.accofinder.localhost'));
            assertSame(302, $kept->status(), 'a session that is present is still redirected');
            $location = (string) ($kept->headers()['location'][0] ?? '');
            assertContains($location, 'signin=', 'and the target that cannot see the cookie is given a ticket');
        }),

    caseFor('deployment · the sign-in handoff',
        'a session the browser cannot carry across hosts is handed over by a one-time ticket',
        static function (Harness $h): void {
            // The deployed shape: the account app and the platform are two hosts under a public
            // suffix, so no Domain= could ever make one browser cookie serve both.
            $azure = ['CF_PLATFORM_URL' => 'http://acco-web.azurewebsites.net'];
            $service = $h->service();
            $tag = 'case27hand';
            $service->register($h->seekerPayload($tag));
            $token = (string) $service->confirmVerification($h->email($tag), $h->mailer->lastCode(),
                'php-tests', 'acco-account.azurewebsites.net')['cookie']['value'];

            $kept = $h->pages($azure)->sessionCheck(getPage('/session-check', [],
                ['cf_session' => $token], 'acco-account.azurewebsites.net'));
            assertSame(302, $kept->status(), 'a member with a session is redirected, not lectured');
            $location = (string) ($kept->headers()['location'][0] ?? '');
            assertContains($location, 'http://acco-web.azurewebsites.net', 'to the platform, the host that cannot see the cookie');
            $tail = substr($location, strlen('http://acco-web.azurewebsites.net'));
            if (preg_match('#^[?]signin=([0-9a-f]{64})$#', $tail, $match) !== 1) {
                throw new TestFailure('the redirect should carry one 64-hex handoff ticket, got: ' . $location);
            }
            $ticket = $match[1];
            assertTruthy(!str_contains($location, $token), 'and no session credential in the URL');

            $row = $h->fetchOne('SELECT ticket_hash, audience, consumed_at FROM account.signin_tickets
                                 ORDER BY created_at DESC LIMIT 1');
            assertTruthy(is_array($row), 'the ticket left a row');
            assertSame(hash('sha256', $ticket), $row['ticket_hash'], 'as sha256 of the ticket, never the ticket itself');
            assertSame('acco-web.azurewebsites.net', $row['audience'], 'minted for one named host');
            assertSame(null, $row['consumed_at'], 'and still unspent until somebody redeems it');

            $internal = $h->internals($azure);
            // Read from the harness rather than written here: InternalController::guard() has no
            // committed fallback any more, so the credential a case presents has to be the one the
            // config under test carries, and a mismatch has to fail as a 403 in this file.
            $internalSecret = $h->config()->string('CF_INTERNAL_SECRET', '');
            $redeem = static fn (string $value, string $audience): Response => $internal->exchangeSession(
                postRequest('/api/internal/session/exchange',
                    ['ticket' => $value, 'audience' => $audience, 'user_agent' => 'php-tests'],
                    ['x-internal-token' => $internalSecret],
                    'acco-account.azurewebsites.net'),
            );

            $answer = $redeem($ticket, 'acco-web.azurewebsites.net');
            assertSame(200, $answer->status(), 'the target host redeems it over the internal channel');
            $body = json_decode($answer->body(), true);
            assertSame($h->email($tag), $body['user']['email'], 'with the member who signed in');
            $second = (string) $body['token'];
            assertTruthy(SessionToken::isWellFormed($second) && $second !== $token,
                'and a session credential of its own, not the one the account host holds');
            assertTruthy($h->service($azure)->authenticate($second) !== null, 'which validates as a live session');

            $spent = $redeem($ticket, 'acco-web.azurewebsites.net');
            assertSame(401, $spent->status(), 'a second exchange of the same ticket mints nothing');
            assertSame('invalid_handoff_ticket', json_decode($spent->body(), true)['error']['code'],
                'and says which kind of refusal it was');

            $crossed = $redeem($ticket, 'acco-portal.azurewebsites.net');
            assertSame(401, $crossed->status(), 'a spent ticket is not redeemable by a different host either');

            $forPortal = $h->service($azure)->issueHandoffTicket($token, 'acco-portal.azurewebsites.net');
            assertTruthy(is_string($forPortal) && SessionToken::isWellFormed($forPortal),
                'a second handoff can be minted for a different host');
            assertSame(401, $redeem($forPortal, 'acco-web.azurewebsites.net')->status(),
                'and it is refused when another host tries to spend it');
            assertSame(200, $redeem($forPortal, 'acco-portal.azurewebsites.net')->status(),
                'while the host it was minted for gets its session');

            // The gap a family closes: one sign-in now has three live sessions on three hosts, so
            // "logged out" has to end all of them, whichever one the browser still holds.
            assertSame(3, $h->count('sessions'), 'the sign-in, the web session and the portal session are all live');
            $h->service($azure)->logout($second, 'acco-web.azurewebsites.net');
            assertSame(0, $h->count('sessions'), 'logging out at either host ends every session that sign-in made');
            assertTruthy($h->service($azure)->authenticate($token) === null, 'including the account host cookie');

            $h->expectHttp(
                static fn (): Response => $internal->exchangeSession(postRequest(
                    '/api/internal/session/exchange',
                    ['ticket' => $ticket],
                    ['x-internal-token' => $internalSecret],
                )),
                422,
                'validation_failed',
            );

            $h->expectHttp(
                static fn (): Response => $internal->exchangeSession(postRequest(
                    '/api/internal/session/exchange',
                    ['ticket' => $ticket, 'audience' => 'acco-web.azurewebsites.net'],
                )),
                403,
                'bad_internal_token',
            );
        }),

    caseFor('brief §4 · the sign-in door',
        'an approved host signs in with a password, and only the member\'s own 2FA asks a code there',
        static function (Harness $h): void {
            /* This case used to measure the circular door: /api/login refused to mint a session for any account
               the legacy column named, and the call that finished the challenge demanded a session to
               authenticate with, so nothing a browser holds could walk the gap. The handle was built to close
               that gap and the door has since moved (AuthService::requiresMfa no longer reads a role word, and
               CF_MFA_REQUIRED_ROLES is read by nothing in the service). Both halves belong here now, because
               they are the same question asked of the same line of code: what stops a sign-in?

               The register carries role=landlord on purpose. Brief §3 keeps the column as a compatibility
               mirror, so the case has to show the mirror no longer opens the door. */
            $service = $h->service();
            $tag = 'case27host';
            $out = $service->register(array_merge($h->seekerPayload($tag), ['role' => 'landlord']));
            $userId = (int) $out['user_id'];
            $service->confirmVerification($h->email($tag), $h->mailer->lastCode(), 'php-tests',
                'account.accofinder.test');

            (new UserRepository($h->db))->setCapabilities($userId, ['host' => true]);
            $mailed = $h->mailer->count();

            $plain = $service->login($h->email($tag), 'Sunfl0wer-9', 'php-tests',
                'account.accofinder.test', '127.0.0.1');

            assertTruthy(!isset($plain['challenge_required']), 'the grant alone does not ask for a second factor');
            assertTruthy((string) ($plain['token'] ?? '') !== '', 'a password signs an approved host straight in');
            assertSame($mailed, $h->mailer->count(), 'and no code was posted at anybody to do it');

            // The factor did not disappear, it moved. `required` is the answer the Host Portal reads on its
            // first guarded request, and it comes from the grant rather than the word.
            $state = $service->stepUpState((string) $plain['token']);
            assertSame(true, $state['required'], 'the portal door knows this session has a desk to prove');
            assertSame(null, $state['verified_at'], 'unanswered, which is what sends the browser to /mfa/step-up');
            assertSame(false, $state['fresh'], 'and an unanswered step is never fresh');

            // Revoking the desk closes the guarded pages without touching the member's sign-in. Nothing here
            // deletes the session: brief §4 asks that one desk's removal leave the other capabilities alone.
            (new UserRepository($h->db))->setCapabilities($userId, ['host' => false]);
            assertSame(false, $service->stepUpState((string) $plain['token'])['required'],
                'the withdrawal is visible on the very next read, cache or no cache');
            assertTruthy($service->authenticate((string) $plain['token']) !== null,
                'and the account itself is still signed in');
            (new UserRepository($h->db))->setCapabilities($userId, ['host' => true]);

            /* Now the half that must not regress: a member who switched their own second factor on is stopped
               at sign-in exactly as they were before, and everything built for that challenge — the signed
               handle, the attempt limits, the resend door — still works. It is the same code path a landlord
               used to be pushed onto by a column; here it is entered by choice. */
            $personal = 'case27self';
            $enrolled = $service->register($h->seekerPayload($personal));
            $selfId = (int) $enrolled['user_id'];
            $service->confirmVerification($h->email($personal), $h->mailer->lastCode(), 'php-tests',
                'account.accofinder.test');
            $record = (new UserRepository($h->db))->findById($selfId);
            assertTruthy($record !== null, 'the enrolling account exists');
            $service->enableMfa($record, 'email', false);

            $challenge = $service->login($h->email($personal), 'Sunfl0wer-9', 'php-tests',
                'account.accofinder.test', '127.0.0.1');

            assertSame(true, $challenge['challenge_required'], 'a member\'s own factor still stops the sign-in');
            assertTruthy(!isset($challenge['token']), 'and nothing is minted while the factor is outstanding');
            assertSame('email', $challenge['mfa']['channel'], 'the code went to the mailbox on the account');
            $handle = (string) ($challenge['mfa']['challenge'] ?? '');
            assertTruthy($handle !== '', 'the payload carries the handle that answers it');
            assertTruthy(!isset($challenge['mfa']['dev_code']), 'CF_DEV_REVEAL_OTP off, so the payload leaks no digits');
            assertSame($selfId, \AccoFinder\Core\CodeHash::fromConfig($h->config())
                ->challengeUser($handle), 'and the handle names this account and no other');

            $code = $h->mailer->lastCode();
            assertTruthy(preg_match('/^\d{6}$/', $code) === 1, 'the mailbox received a real six-digit code');
            // confirmVerification() already handed this member a session at the gate, so the number to
            // watch is whether the refused second factor adds one — not whether the table is empty.
            $atChallenge = $h->count('sessions');
            $h->expectHttp(static fn (): array => $service->verifyMfaChallengeByHandle($handle, $h->wrongCode($code)),
                400, 'invalid_mfa_code');
            assertSame($atChallenge, $h->count('sessions'), 'a wrong second factor mints nothing');

            // The channel arrives as an empty string from Request::stringInput('channel') when the
            // browser does not name one, which is the shape POST /api/mfa/verify actually receives.
            // It used to reach user_mfa.default_channel as '' and die on the check constraint — a
            // 500 on the last step of a sign-in that had already earned a session.
            $done = $service->verifyMfaChallengeByHandle($handle, $code, '');
            assertSame('seeker', $done['user']['role'], 'the finished challenge is this member\'s');
            assertTruthy(isset($done['token']) && (string) $done['token'] !== '', 'the session arrives only now');
            assertSame($selfId, $service->authenticate((string) $done['token'])?->id, 'and it authenticates as them');
            assertSame('email', $h->fetchOne('SELECT default_channel AS c FROM account.user_mfa WHERE user_id = :id',
                ['id' => $selfId])['c'], 'the MFA row records the channel that was answered on');
            assertSame(true, (bool) ($h->fetchOne('SELECT last_verified_at IS NOT NULL AS v FROM account.user_mfa WHERE user_id = :id',
                ['id' => $selfId])['v'] ?? false), 'and remembers the factor was passed');

            // The step the sign-in already paid for is not asked again at the portal door. This is the pair of
            // assertions brief §4 turns on: the factor is one event per session, wherever it happened to land.
            $landed = $service->stepUpState((string) $done['token']);
            assertSame(false, $landed['required'], 'this member holds no host desk, so there is nothing to prove');
            assertTruthy($landed['verified_at'] !== null, 'but the session carries the factor it just answered');

            // One handle, one door: the spent code cannot be offered again, and a resend over
            // the handle reaches the same account rather than whoever asks.
            $h->expectHttp(static fn (): array => $service->verifyMfaChallengeByHandle($handle, $code),
                400, 'invalid_mfa_code');
            $resent = $service->requestMfaChallengeByHandle($handle);
            assertSame('email', $resent['channel'], 'the resend went to the same channel');
            assertSame($selfId, \AccoFinder\Core\CodeHash::fromConfig($h->config())
                ->challengeUser((string) $resent['challenge']), 'and a handle for the same account');
            assertTruthy($service->verifyMfaChallengeByHandle((string) $resent['challenge'], $h->mailer->lastCode())['token']
                !== null, 'which finishes the sign-in like the first one did');
        }),

    caseFor('the challenge handle', 'a forged, stale or unknown one opens nothing',
        static function (Harness $h): void {
            $hash = \AccoFinder\Core\CodeHash::fromConfig($h->config());

            assertSame('', $hash->challengeToken(7, time()), 'a handle that is already expired is never issued');
            assertSame(7, $hash->challengeUser($hash->challengeToken(7, time() + 300)),
                'and a live one reads back the account it names');

            // The shape of a handle is public — base64 of "id|expiry", a dot, thirty-two hex
            // characters — so the only thing between a guess and a session is the signature.
            $forgedBody = rtrim(strtr(base64_encode('7|' . (time() + 300)), '+/', '-_'), '=');
            foreach (['', $forgedBody, $forgedBody . '.' . str_repeat('0', 32), 'not-a-handle', 'MF4.zz'] as $i => $candidate) {
                assertSame(null, $hash->challengeUser($candidate), 'refused candidate ' . $i);
            }
            assertSame(null, $hash->challengeUser($hash->challengeToken(7, time() + 300) . 'x'),
                'a tampered signature is not read');
            assertSame(null, $hash->challengeUser($forgedBody . '.' . substr(hash_hmac('sha256',
                '2fa-challenge|' . $forgedBody, 'a-different-key'), 0, 32)),
                'nor is one signed with somebody else\'s key');

            $unkeyed = \AccoFinder\Core\CodeHash::fromConfig($h->config(['CF_CODE_SECRET' => '']));
            assertSame('', $unkeyed->challengeToken(7, time() + 300), 'a service with no CF_CODE_SECRET signs nothing');
            assertSame(null, $unkeyed->challengeUser($hash->challengeToken(7, time() + 300)),
                'and reads nothing, even a handle its own configured sibling made');

            $service = $h->service();
            foreach (['', 'garbage', $hash->challengeToken(999999, time() + 300)] as $candidate) {
                $h->expectHttp(static fn (): array => $service->verifyMfaChallengeByHandle($candidate, '123456'),
                    401, 'mfa_challenge_unknown');
                $h->expectHttp(static fn (): array => $service->requestMfaChallengeByHandle($candidate),
                    401, 'mfa_challenge_unknown');
            }

            // An account suspended inside the challenge window: the password was proved before the
            // suspension landed, so the handle half-still works and the account check does the rest.
            // The factor here is the member's own rather than a role's, because that is the only thing that
            // produces a challenge any more — and the suspension rule being tested is identical either way.
            $tag = 'case28sus';
            $out = $service->register($h->seekerPayload($tag));
            $userId = (int) $out['user_id'];
            $service->confirmVerification($h->email($tag), $h->mailer->lastCode());
            $service->enableMfa((new UserRepository($h->db))->findById($userId), 'email', false);
            $held = $service->login($h->email($tag), 'Sunfl0wer-9', '', 'account.accofinder.test', '127.0.0.1');
            assertSame(true, (bool) ($held['challenge_required'] ?? false), 'the enrolled factor holds the door');
            $service->adminSetSuspended($userId, true, 1);

            $error = $h->expectHttp(
                static fn (): array => $service->verifyMfaChallengeByHandle((string) $held['mfa']['challenge'],
                    $h->mailer->lastCode()),
                403, 'account_suspended',
            );
            assertContains($error->getMessage(), 'suspended', 'the reason is stated');
            assertSame(0, $h->count('sessions'), 'and the challenge answers with no session');
        }),

    caseFor('§13 · privilege and factor gates',
        'registration cannot mint back-office roles, and the unfinished doors refuse',
        static function (Harness $h): void {
            $service = $h->service();

            /* Brief §3 changed how this rule is enforced, and the case has to say so rather than pretend the
               old assertion still holds. A register used to *refuse* a payload naming `admin`; now it ignores
               the field, because the word no longer describes what an account is — a person may seek, host and
               provide, and the desk they reach is decided by the grants the applications service writes.
               Rejection and indifference give the same security answer here, and only one of them survives a
               member who legitimately holds three desks. So the proof is inverted: every word a browser can
               type is tried, and each one comes out an ordinary account with nothing granted. */
            foreach (['staff', 'admin', 'landlord', 'provider', 'manager', 'wizard'] as $claimed) {
                $out = $service->register([
                    'full_name' => 'Back Office',
                    'email' => $h->email('case29' . $claimed),
                    'password' => 'Sunfl0wer-9',
                    'role' => $claimed,
                ]);
                assertSame('seeker', $out['user']['role'], $claimed . ' does not survive the register');
                assertSame([], $out['user']['capabilities'], $claimed . ' grants no desk in the payload');
                assertSame(false, $out['user']['can_host'], $claimed . ' does not open the host desk');
                assertSame(false, $out['user']['can_provider'], $claimed . ' does not open the provider desk');
                assertSame('seeker', $h->userRow((int) $out['user_id'])['role'],
                    'and the stored column agrees with what the caller was handed');
            }
            assertSame(6, $h->count('users'), 'each attempt created an ordinary account rather than an admin');

            /* The half that a payload cannot fake even by accident. `toSessionArray()` is the document every
               desk gates on — the bar, the portal's requireLandlord(), the Operations tier check — so a word
               that survives into it would be a real grant wearing a label. Reading the stored record back
               through the repository is the stronger form of the same claim: it is what an authenticated
               request sees a moment later, not what the register call happened to echo. */
            $pretender = (int) $service->register([
                'full_name' => 'Pretend Admin',
                'email' => $h->email('case29pretend'),
                'password' => 'Sunfl0wer-9',
                'role' => 'admin',
            ])['user_id'];
            $record = (new UserRepository($h->db))->findById($pretender);
            assertTruthy($record !== null, 'the account exists');
            assertSame([], $record->capabilities(), 'and it holds no desk the gates would honour');
            assertSame(false, $record->hosts(), 'nor the host desk through the legacy word');
            assertSame(false, $record->provides(), 'nor the provider desk');

            // The passkey route stays mounted but refuses: a credential id is not a proof.
            $h->expectHttp(static fn (): array => $service->verifyPasskeyLogin('any-credential-id'),
                501, 'passkey_login_unavailable');

            // Social sign-in likewise: an allow-listed provider still has no ID token to verify.
            $social = $h->service(['CF_SOCIAL_LOGIN_PROVIDERS' => 'google']);
            $h->expectHttp(static fn (): array => $social->loginWithProvider('google', [
                'provider_user_id' => 'audit',
                'email' => 'thandi.dev@accofinder.test',
            ]), 501, 'social_login_unavailable');

            // An already-verified account has no pending sign-up, so /api/verify is refused and
            // /api/verify/resend answers exactly like an unknown address: no code, no mailbox write.
            $tag = 'case29done';
            $out = $service->register($h->seekerPayload($tag));
            $code = $h->mailer->lastCode();
            $service->confirmVerification($h->email($tag), $code);
            $before = $h->mailer->count();
            $neutral = $service->requestVerification($h->email($tag));
            assertSame(true, $neutral['ok'], 'the resend still answers ok');
            assertTruthy(!isset($neutral['dev_codes']), 'but issues no code for a proved account');
            assertSame($before, $h->mailer->count(), 'and sends no mail');
            $h->expectHttp(static fn (): array => $service->confirmVerification($h->email($tag), $code),
                400, 'invalid_code');

            // A known account with no phone answers like an unknown one on the SMS channel.
            $noPhone = $h->service()->register(array_merge($h->seekerPayload('case29nophone')));
            $neutral = $h->service()->requestVerification($h->email('case29nophone'), 'sms');
            assertSame(true, $neutral['ok'], 'the SMS resend is neutral when there is no phone');
            assertTruthy(!isset($neutral['dev_codes']), 'and reveals nothing about the account');
            assertTruthy((int) $noPhone['user_id'] > 0, 'the control account exists');
        }),

    caseFor('the challenge cookie', 'a finished second factor mints the shared domain, not a host-only session',
        static function (Harness $h): void {
            /* The claim is about the cookie, and it has not moved with the trigger: a member who answers a
               factor at sign-in is going on to a desk on another host, so the session that challenge mints
               has to carry the same Domain= a password login does. Only the reason this account is asked a
               code has changed — it switched 2FA on rather than being named by a role column. */
            $service = $h->service();
            $tag = 'case29domain';
            $out = $service->register($h->seekerPayload($tag));
            $userId = (int) $out['user_id'];
            $service->confirmVerification($h->email($tag), $h->mailer->lastCode(), 'php-tests',
                'account.accofinder.test');
            $service->enableMfa((new UserRepository($h->db))->findById($userId), 'email', false);
            $challenge = $service->login($h->email($tag), 'Sunfl0wer-9', 'php-tests',
                'account.accofinder.test', '127.0.0.1');
            $done = $service->verifyMfaChallengeByHandle(
                (string) $challenge['mfa']['challenge'],
                $h->mailer->lastCode(),
                '',
                'php-tests',
                'account.accofinder.test',
            );

            assertSame('.accofinder.test', $done['cookie']['domain'],
                'MFA finishes with the same Domain= a password login carries');
        }),

    /* Brief §4 moved the host second factor off the sign-in and onto the Host Portal's boundary, and this case is
       the thing that moved: the state a desk reads before it opens a guarded page, the code that changes it, and
       the row the answer is written on. Per session rather than per member is the load-bearing choice in it, so
       most of what follows keeps coming back to one question — does this *sign-in* hold the factor? A marker on
       account.user_mfa would have a phone's verification open a desktop session, and would need clearing on every
       logout, reset and revocation by somebody who remembered to. On the session family it is true exactly as long
       as the credential is true, and deleting the row is the answer to all four. */
    caseFor('brief §4 · the host step-up', 'one session answers the factor and the whole sign-in carries it',
        static function (Harness $h): void {
            $azure = ['CF_PLATFORM_URL' => 'http://acco-web.azurewebsites.net'];
            $service = $h->service();
            $users = new UserRepository($h->db);
            $tag = 'case30step';
            $service->register($h->seekerPayload($tag));
            $userId = (int) $h->fetchOne('SELECT id FROM account.users WHERE email_normalized = :e',
                ['e' => $h->email($tag)])['id'];
            $token = (string) $service->confirmVerification($h->email($tag), $h->mailer->lastCode(),
                'php-tests', 'account.accofinder.test')['cookie']['value'];

            assertSame(false, $service->stepUpState($token)['required'], 'a member with no desk is asked nothing');

            $users->setCapabilities($userId, ['host' => true]);
            $before = $service->stepUpState($token);
            assertSame(true, $before['required'], 'the grant alone opens the question');
            assertSame(null, $before['verified_at'], 'and it starts unanswered');
            assertSame(false, $before['fresh'], 'which is the same thing as not fresh');

            // Nothing outstanding, so nothing to redeem. This is the shape of a POST that arrives before the
            // member pressed "send", and it must fail closed rather than stamp the session.
            $h->expectHttp(static fn (): array => $service->confirmStepUp($token, '000000'),
                400, 'invalid_step_up_code');
            assertSame(null, $service->stepUpState($token)['verified_at'], 'a refused code writes no marker');

            $sent = $service->requestStepUp((new UserRepository($h->db))->findById($userId), null);
            assertSame('email', $sent['channel'], 'the code went out on the account\'s channel');
            assertTruthy(isset($sent['expires_in']) && (int) $sent['expires_in'] > 0, 'and says how long it lives');
            assertSame('login_2fa', $h->otpRow($userId, 'login_2fa')['purpose'],
                'as a second factor, not as a second bite at the sign-up code');
            $code = $h->mailer->lastCode();

            $h->expectHttp(static fn (): array => $service->confirmStepUp($token, $h->wrongCode($code)),
                400, 'invalid_step_up_code');
            assertSame(null, $service->stepUpState($token)['verified_at'], 'a wrong answer writes no marker');

            $done = $service->confirmStepUp($token, $code);
            assertTruthy($done['step_up']['verified_at'] !== null, 'the right answer stamps this session');
            assertSame(true, $done['step_up']['fresh'], 'and it is fresh immediately');
            assertSame($userId, $done['user']['id'], 'the answer comes back with the member who gave it');
            $again = $service->stepUpState($token);
            assertSame(true, $again['required'], 'the step stays required: it guards a desk the member holds');
            assertSame(true, $again['fresh'], 'and this session has answered it');

            // A second read through a second AuthService is what a different desk is, an hour later: the answer
            // has to be in the row rather than in whoever wrote it.
            assertSame(true, $h->service()->stepUpState($token)['fresh'], 'another instance reads the same answer');

            /* The family. One sign-in that was handed to a second host is one sign-in, so the factor the member
               typed at the account host is the factor the portal has. Without this the platform would ask twice
               in one session, which is the friction brief §4 says not to build. */
            $ticket = $service->issueHandoffTicket($token, 'acco-portal.azurewebsites.net');
            $portal = $service->redeemHandoffTicket($ticket, 'acco-portal.azurewebsites.net', 'php-tests');
            assertTruthy(is_array($portal), 'the desk redeemed its own session');
            $portalToken = (string) $portal['token'];
            assertTruthy($portalToken !== $token, 'a credential of its own, not a copy of the account host\'s');
            $there = $h->service($azure)->stepUpState($portalToken);
            assertSame(true, $there['required'], 'the desk sees the grant');
            assertTruthy($there['verified_at'] !== null, 'and inherits the factor the sign-in answered');
            assertSame(true, $there['fresh'], 'fresh, so the portal opens without asking again');

            // The window, which is the part a long session has to be able to fall out of. A verification
            // remembered at nine is not authorisation at five, and CF_STEP_UP_FRESH_MINUTES is how long it is.
            $h->sql('UPDATE account.sessions SET mfa_verified_at = now() - interval \'2 hours\'
                      WHERE COALESCE(family_token_hash, token_hash) = :head',
                ['head' => SessionToken::hash($token)]);
            $stale = $service->stepUpState($token);
            assertTruthy($stale['verified_at'] !== null, 'the session did answer a factor');
            assertSame(false, $stale['fresh'], 'and it is too long ago to count now');
            assertSame(false, $service->stepUpState($portalToken)['fresh'], 'on the handed-off row too');

            /* A withdrawn desk. `required` flips on the next read because the grant is re-asked every time and
               nothing about the answer is trusted in between — the marker survives on the row and protects
               nothing, because no door reads a marker without first reading the grant. */
            $users->setCapabilities($userId, ['host' => false]);
            $revoked = $service->stepUpState($token);
            assertSame(false, $revoked['required'], 'the withdrawal closes the guarded pages at once');
            assertTruthy($revoked['verified_at'] !== null, 'while the member\'s other access is untouched');
            assertTruthy($service->authenticate($token) !== null, 'and the session itself is still live');
            $users->setCapabilities($userId, ['host' => true]);

            // No session, no step: the endpoints refuse rather than answering "not required", which a desk
            // would read as permission.
            $h->expectHttp(static fn (): array => $service->confirmStepUp(null, $code),
                401, 'unauthenticated');
            assertSame(false, $service->stepUpState(null)['required'], 'and a state read on nothing asks for nothing');

            // Signing out is the other way a marker goes away: not by being cleared, but by the row going.
            $service->logout($token, 'account.accofinder.test');
            assertSame(0, $h->count('sessions'), 'the whole family left the table');
            assertSame(null, $service->stepUpState($token)['verified_at'], 'and the answer went with it');
            assertSame(false, $service->stepUpState($portalToken)['fresh'], 'on the desk row too');
        }),

    /* The screen itself. #64 moved the factor, and a controller is only half of a page: `mfa-step-up.phtml` had
       never been rendered by anything until this case, which is precisely how a template gets away with an
       undefined variable or a branch that never fires. The assertions are the four ways this page could be wrong
       for a member rather than merely fail to load — sending them somewhere they do not belong, posting a code
       they did not ask for, printing the address of somebody else, or holding a door open they already answered.
       A new controller instance per request is not fussiness: PageController caches the signed-in account for the
       lifetime of the object, which is one request in the shipped service and five here. */
    caseFor('brief §4 · the step-up screen',
        'it asks once, asks again only when told, and sends a code nobody pressed never',
        static function (Harness $h): void {
            $service = $h->service();
            $users = new UserRepository($h->db);
            $tag = 'case31screen';
            $email = $h->email($tag);
            $service->register($h->seekerPayload($tag));
            $userId = (int) $h->fetchOne('SELECT id FROM account.users WHERE email_normalized = :e',
                ['e' => $email])['id'];
            $token = (string) $service->confirmVerification($email, $h->mailer->lastCode(),
                'php-tests', 'account.accofinder.test')['cookie']['value'];

            $portal = 'http://portal.accofinder.test/properties';
            $cookies = ['cf_session' => $token];
            /* A new controller for every ask: PageController reads the signed-in account once per instance, so one
               object asked about several cookie jars would answer with the first for all of them. The default
               `?next=` is the whole point of the page — with no destination named there is nothing to guard, and
               every branch below would be measured against the platform home instead of the desk. */
            $screen = static fn (array $query = [], ?array $jar = null)
                => $h->pages()->stepUpForm(getPage('/mfa/step-up', $query + ['next' => $portal], $jar ?? $cookies));

            // A member who owes nothing is not parked in front of a form.
            $notOwed = $screen();
            assertSame(302, $notOwed->status(), 'no host desk, so no code screen');
            assertSame([$portal], $notOwed->headers()['location'] ?? [], 'straight on to where they were going');
            assertSame('', $notOwed->body(), 'with nothing rendered in between');

            /* The grant, and the screen it now owes. Note what this does _not_ do: `login()` was called with no
               challenge, so the session reached this page on a password alone, which is the shape brief §4 asks
               for — ordinary sign-in first, the factor at the door that opens the desk. */
            $users->setCapabilities($userId, ['host' => true]);
            $mailed = $h->mailer->count();
            $asked = $screen();
            assertSame(200, $asked->status(), 'the first protected page is met by the step-up, not by the desk');
            $html = $asked->body();
            assertContains($html, 'Confirm it is really you', 'and it says what it is for');
            assertContains($html, 'portal.accofinder.test', 'naming the desk it guards');
            assertContains($html, '/api/mfa/step-up/request', 'the code is sent by a button, ...');
            assertContains($html, 'Send my code', '... with the member\'s own words on it');
            assertSame($mailed, $h->mailer->count(), 'and drawing the page sends nothing at all');
            assertContains($html, 'id="stepup-entry" hidden', 'so the six boxes are not even on the screen yet');
            assertContains($html, 'the first time you reach it after signing in',
                'it says the password already worked, which is the whole point of moving this off the sign-in');

            /* Masked address, phone branch off. The masking is the whole of the leak surface: this page is
               reachable by a ?next= chain from anywhere, so printing the account's address would turn it into a
               way to read other people's mailboxes. `phoneSet` is read off the record rather than the session
               array, and a member with no phone must not be offered a text. */
            assertContains($html, 'ca…@accofinder.test', 'two letters of the member\'s own mailbox, ...');
            assertMissing($html, $email, '… not the address');
            assertMissing($html, 'case31screen', '… and nothing of the local part to guess the rest from');
            assertMissing($html, 'Text it to my phone instead', 'no channel the account does not have');
            assertMissing($html, $token, 'and no credential printed into the page');
            assertMissing($html, '<?php', 'the template rendered, it was not delivered as source');

            // A phone on the record switches the optional channel on — read from the row, not the projection.
            $h->sql('UPDATE account.users SET phone = :p WHERE id = :id',
                ['p' => '+27820000123', 'id' => $userId]);
            $withPhone = $screen();
            assertContains($withPhone->body(), 'Text it to my phone instead',
                'a member who can be texted is offered the text');

            /* And the offer is real. `POST /api/mfa/step-up/request` authenticates from the cookie, which is
               SessionRepository::validate()'s projection rather than the full row, and AuthService::issueCode()
               sends to `$user->phone`. Phone left out of that SELECT, the button above was a lie for every
               step-up a signed-in member pressed: the service answered "email" having quietly never dialled the
               number the account has. This is that path, at the layer the suite drives. */
            $sessionUser = $service->authenticate($token);
            assertTruthy($sessionUser !== null, 'the session still names the member');
            $texted = $service->requestStepUp($sessionUser, 'sms');
            assertSame('sms', $texted['channel'], 'the session-loaded account can be texted');
            assertSame(1, $h->sms->count(), 'and the text was actually sent, not re-routed to the mailbox');

            /* The other half of the same promise, and the one production is living with today: the number is on
               the record but the deployment will not dial it (docs/test-urls.md §6 — `CF_MFA_SMS_ENABLED=false`,
               `CF_SMS_TRANSPORT=console`). `requestMfaChallenge()` does not refuse an SMS request, it answers
               `channel: 'email'` and posts to the mailbox, so a screen offering a text on the strength of
               `$user->phone` alone is a button that says "texted", sends an email, and leaves the member staring
               at a phone. The offer now asks the service the same question the sender asks. */
            $switchOff = $h->pages(['CF_MFA_SMS_ENABLED' => 'false'])
                ->stepUpForm(getPage('/mfa/step-up', ['next' => $portal], $cookies));
            assertSame(200, $switchOff->status(), 'the desk is still owed a code, switch or no switch');
            assertMissing($switchOff->body(), 'Text it to my phone instead',
                'the text is not offered where nothing will send it');
            assertContains($switchOff->body(), 'ca…@accofinder.test',
                '… and the mailbox arm is untouched by the setting');
            assertContains($switchOff->body(), '/api/mfa/step-up/request', 'the one channel left is still wired');
            $smsBefore = $h->sms->count();
            $askedForText = $h->service(['CF_MFA_SMS_ENABLED' => 'false'])->requestStepUp($sessionUser, 'sms');
            assertSame('email', $askedForText['channel'], 'and the service still re-routes rather than refusing');
            assertSame($smsBefore, $h->sms->count(), 'which is precisely why the page must not offer it');

            // An answered session is not asked again — the rule that stops a portal↔account bounce.
            $sent = $service->requestStepUp($users->findById($userId), null);
            $service->confirmStepUp($token, $h->mailer->lastCode());
            assertSame('email', $sent['channel'], 'the step was answered on the channel the page offered');
            $answered = $screen();
            assertSame(302, $answered->status(), 'and the desk opens without a second code');
            assertSame([$portal], $answered->headers()['location'] ?? [], 'to the page they first asked for');

            /* Answering a step-up must not enrol anybody in a login factor. This is the assertion the live walk
               earned: confirmStepUp() used to finish in UserMfaRepository::markVerified(), whose whole job is to
               say "this member answered their own second factor", so it set is_enabled = true as a side effect —
               and the next time the member typed their password they were sent a code before the desk opened.
               Brief §4 asks for the opposite (ordinary sign-in stays ordinary), and nothing else in this suite
               would ever notice, because no other case signs the same member in twice. */
            $nextSignIn = $service->login($email, 'Sunfl0wer-9', 'php-tests', 'account.accofinder.test');
            assertSame(false, $nextSignIn['challenge_required'] ?? false, 'a step-up does not put a code in front of the next sign-in');
            assertTruthy(!empty($nextSignIn['cookie']['value'] ?? ''), '… the next sign-in ends in a session of its own');
            $record = (new UserMfaRepository($h->db))->get($userId) ?? [];
            assertSame(false, (bool) ($record['is_enabled'] ?? false), 'and the login factor is still off on the record');
            assertSame([], (array) ($record['required_for_roles'] ?? []), '… with nothing frozen in from the grant either');

            /* ?again=1 is the sensitive arm: the portal sends the member here for a delete even though the same
               session already unlocked the desk an hour ago. Same marker, different question, so the page has to
               say it is the second ask rather than pretend to be the first. */
            $again = $screen(['next' => $portal, 'again' => '1']);
            assertSame(200, $again->status(), 'a sensitive action asks the session that already answered');
            assertContains($again->body(), 'Sensitive action', 'and names itself as the second one');
            assertContains($again->body(), 'Continue to', 'with a button that says where it goes');

            // Two doors this page must not open: itself, and a session that is no longer there.
            $loop = $screen(['next' => '/mfa/step-up']);
            assertMissing($loop->headers()['location'][0] ?? '', 'step-up',
                'a ?next= naming this page would restart the step whose job is to end');
            $gone = $screen([], ['cf_session' => str_repeat('0', 64)]);
            assertSame(302, $gone->status(), 'an unknown session is not a member awaiting a code');
            assertContains((string) ($gone->headers()['location'][0] ?? ''), '/login?next=',
                'it goes to sign-in, ...');
            assertContains(rawurldecode((string) ($gone->headers()['location'][0] ?? '')), '/mfa/step-up',
                '… and comes back here, …');
            assertContains(rawurldecode(rawurldecode((string) ($gone->headers()['location'][0] ?? ''))), $portal,
                '… carrying the page they wanted, through both layers of the chain');
        }),

    /* #59 asked every service to stop deciding from `account.users.role`. Half of that is the gates, which the
       desks answer from `capabilities` now; the other half is the list a back office reads a grant from, and the
       register is the only place that can turn a desk into SQL. The two filters coexist on purpose, so this case
       is not "the word filter is gone" — it is "the two filters name different people, and neither one is a
       guess". The three host-shaped rows below are the three states a real row can be in after
       2026-12-15-role-grants.sql: granted and un-worded, grandfathered (word and grant agree), and revoked
       (grant switched off, word left behind by the compatibility mirror). */
    caseFor('#59 · GET /api/internal/users', 'the directory answers the desk question and the label question separately',
        static function (Harness $h): void {
            $service = $h->service();
            $users = new UserRepository($h->db);
            $id = static fn (string $tag): int => (int) $service->register($h->seekerPayload($tag))['user_id'];

            $granted = $id('case59granted');   // approved after sign-up: the row still reads seeker
            $grand = $id('case59grand');       // §5 backfill: the old landlord, granted and worded
            $revoked = $id('case59revoked');   // a reviewer withdrew the desk; the label survived it
            $trade = $id('case59trade');
            $officer = $id('case59officer');
            $boss = $id('case59boss');
            $plain = $id('case59plain');

            // The desk half of an approval is setCapabilities(); the mirror is the compatibility write the
            // service chooses separately (UserRepository::setCapabilities leaves `role` alone on purpose).
            $users->setCapabilities($granted, ['host' => true]);
            $users->setCapabilities($revoked, ['host' => false]);
            $users->setCapabilities($trade, ['provider' => true]);
            $users->setCapabilities($grand, ['host' => true]);
            /* The mirror is written with plain SQL rather than setRole() because there is no setRole(): the
               compat word is only ever written beside a grant, by the approval service. That is what leaves this
               row able to say two different things, which is the disagreement brief §3 asks to be proven. */
            $h->sql('UPDATE account.users SET role = :role WHERE id = :id', ['role' => 'landlord', 'id' => $grand]);
            $h->sql('UPDATE account.users SET role = :role WHERE id = :id', ['role' => 'landlord', 'id' => $revoked]);
            $h->sql('UPDATE account.users SET role = :role WHERE id = :id', ['role' => 'staff', 'id' => $officer]);
            $h->sql('UPDATE account.users SET role = :role WHERE id = :id', ['role' => 'admin', 'id' => $boss]);

            $ids = static fn (array $filters): array => array_map(
                static fn ($user): int => $user->id,
                $users->search($filters, 25, 0),
            );
            $sorted = static function (array $list): array {
                sort($list);

                return $list;
            };

            assertSame($sorted([$granted, $grand]), $sorted($ids(['capability' => 'host'])),
                'the grant answers for both the member approved after sign-up and the one the backfill carried over');
            assertSame($sorted([$grand, $revoked]), $sorted($ids(['role' => 'landlord'])),
                'the same rows are not what the label filter answers — it still lists a revoked host and '
                . 'misses the member approved after sign-up, which is exactly why the desks do not use it');
            assertSame([$trade], $ids(['capability' => 'provider']),
                'the trade desk is its own column, so a host list cannot leak into it');
            assertSame([], $ids(['capability' => 'host', 'q' => 'case59trade']),
                'a desk filter and a name filter narrow together rather than one winning');

            /* staff and admin have no column, so their words are the grants — and they are stacked, the way
               host and provider are: an administrator is back office (`staff`) and holds the write tier (`admin`).
               A console that filtered these on a role equality would list one tier and silently drop the other. */
            assertSame($sorted([$officer, $boss]), $sorted($ids(['capability' => 'staff'])),
                'capability=staff is the tier pair, not a role equality');
            assertSame([$boss], $ids(['capability' => 'admin']),
                'and capability=admin is only the one account that holds the write tier');

            assertSame(2, $users->countSearch(['capability' => 'host']),
                'countSearch shares searchWhere, so the pager and the rows cannot disagree — and two is the grant '
                . 'answer, not the label answer: two rows read landlord and only one of them may host, while a '
                . 'third may host without ever having read it');

            // The arms that must not match, named so a reader can see the revocation is the point of the case.
            assertTruthy(!in_array($revoked, $ids(['capability' => 'host']), true),
                'a withdrawn desk is not reopened by the label that survived it (brief §3)');
            assertSame([], $ids(['capability' => 'ops']),
                'no manager, housekeeper or agency account exists in this case, so the arm answers with nobody');
            assertTruthy(!in_array($plain, $ids(['capability' => 'host']), true)
                && !in_array($plain, $ids(['capability' => 'provider']), true)
                && !in_array($plain, $ids(['capability' => 'staff']), true),
                'a plain account holds no desk and appears under none');

            // An unknown token is ignored, the way an unknown role is: a typo is not a request for a
            // different population, and it must not become a WHERE that answers with nobody either.
            assertSame(7, $users->countSearch(['capability' => 'wizard']),
                'the filter drops, the list stays whole');

            // And the endpoint passes it through — the HTTP shape a desk actually calls. `getPage` builds a
            // Request from the superglobals and takes cookies, not arbitrary headers, so the internal credential
            // goes in the same place the kernel reads it from, and is put back afterwards for the same reason the
            // helper does it: the next case must not inherit it.
            $config = $h->config();
            $controller = $h->internals();
            $server = $_SERVER;
            $_SERVER['HTTP_X_INTERNAL_TOKEN'] = $config->string('CF_INTERNAL_SECRET', '');
            try {
                $answer = $controller->users(getPage('/api/internal/users',
                    ['capability' => 'host', 'per_page' => '25'],
                    [], 'account.accofinder.test'));
            } finally {
                $_SERVER = $server;
            }
            assertSame(200, $answer->status(), 'the internal route answers a desk filter for a bearer of the secret');
            $payload = json_decode($answer->body(), true);
            assertSame(2, $payload['total'], 'the route answers with the register\'s count, not a trimmed page');
            /* Keyed by id rather than read by position: search() orders by id DESC, and which of the two hosts
               comes first here is a fact about the order this case registered them in, not about the filter. */
            $byId = [];
            foreach ($payload['users'] as $row) {
                $byId[(int) $row['id']] = $row;
            }
            assertSame($sorted([$granted, $grand]), $sorted(array_keys($byId)),
                'the page carries the two grantees and not the landlord whose desk was withdrawn');
            assertSame(['host'], $byId[$granted]['capabilities'] ?? null,
                'toStaffRecord publishes the grant list beside the word, so a desk never has to re-derive it');
            assertSame('landlord', $byId[$grand]['role'] ?? null, 'the compat word is still sent, for the desks that '
                . 'have not moved yet — brief §3 allows the copy to stay, it forbids it from deciding');
            assertSame(['host'], $byId[$grand]['capabilities'] ?? null,
                'and where the two agree, the grant list is what a desk reads');
        }),

    caseFor('§13 · the sign-up door under load', 'a burst of sign-ups from one address is refused, and an unattributable one is not', static function (Harness $h): void {
        /*
         * The door this closes: login had a lockout, codes had a resend window, and registration —
         * anonymous, bcrypt-expensive, and the one place that spends money per success (a verification
         * mail, plus an SMS when a phone was given) — had neither.
         *
         * 203.0.113.0/24 is TEST-NET-3: no real visitor of this platform can arrive wearing it, which
         * is why a case may lock a bucket out without leaving a locked address behind for the next run.
         */
        $door = $h->service(['CF_SIGNUP_IP_MAX' => '3', 'CF_SIGNUP_BLOCK_MINUTES' => '7']);
        $from = '203.0.113.77';

        for ($try = 1; $try <= 3; $try++) {
            $made = $door->register($h->seekerPayload('burst' . $try), $from);
            assertTruthy(isset($made['user_id']), 'sign-up ' . $try . ' from that address went through');
        }
        assertSame(3, $h->count('users'), 'three accounts, one per attempt that was allowed');

        $hot = $h->expectHttp(
            static fn (): array => $door->register($h->seekerPayload('burst4'), $from),
            429,
            'too_many_signups',
        );
        $wait = (int) $hot->details()['retry_after'];
        assertTruthy($wait > 360 && $wait <= 420, 'the fourth is refused for the configured seven minutes (' . $wait . 's)');
        assertSame('wait', $hot->details()['next_step']['action'], 'with the same countdown shape the login door gives');
        assertSame(3, $h->count('users'), 'a refusal creates nothing, and it costs no hash');
        assertSame(3, (int) $h->fetchOne(
            'SELECT attempts FROM account.auth_throttle WHERE bucket = :bucket',
            ['bucket' => 'signup|address|' . substr(hash('sha256', $from), 0, 32)],
        )['attempts'], 'the address is charged per created account, and the bucket is its own kind');

        /*
         * The two directions a bucket this blunt can go wrong in, both measured rather than argued:
         * a neighbour on the same network is not this address, and a call that names no address at all
         * must not fall into one shared `signup|address|` row that eventually locks the whole platform
         * out of its own form. The second is how every other case in this file registers.
         */
        $neighbour = $door->register($h->seekerPayload('burstneighbour'), '203.0.113.78');
        assertTruthy(isset($neighbour['user_id']), 'the next address over keeps its own counter');
        $blind = $door->register($h->seekerPayload('burstblind'));
        assertTruthy(isset($blind['user_id']), 'a request with no address is not charged to a shared bucket');
        assertSame(5, $h->count('users'), 'five accounts, and none of them from the refused attempt');
        /*
         * Two rows in the whole ledger, one per address that was allowed to create: nothing for the
         * address that was refused (the guard runs before the charge), and nothing for the call that
         * named no address. That last one is the failure mode worth pinning — an empty bucket written
         * as a real key would accumulate every IP-less registration in the platform into one lockout.
         */
        assertSame(2, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.auth_throttle')['n'],
            'exactly two throttle rows exist in a database that has never signed anyone in');
        assertSame(2, (int) $h->fetchOne(
            "SELECT count(*)::int AS n FROM account.auth_throttle WHERE bucket LIKE 'signup|address|%'",
        )['n'], 'and both of them are sign-up buckets, so the sign-in door kept its own ledger throughout');
        assertSame(1, (int) $h->fetchOne(
            'SELECT attempts FROM account.auth_throttle WHERE bucket = :bucket',
            ['bucket' => 'signup|address|' . substr(hash('sha256', '203.0.113.78'), 0, 32)],
        )['attempts'], 'the neighbour has reached one while the burst address has reached three — a stranger '
            . 'cannot fill this counter for it, which is what keeps a shared NAT from locking out a whole street');
    }),

    caseFor('§13 · what the log file is allowed to know', 'an address, a number and a link are masked where they are written, not where they are typed', static function (Harness $h): void
    {
        $service = $h->service();
        $address = $h->email('casediary');
        $service->register($h->seekerPayload('casediary'));

        try {
            $service->login($address, 'Sunfl0wer-WRONG', 'php-tests', 'account.accofinder.test', '203.0.113.91');
        } catch (Throwable) {
            // the answer the member gets is not what this case is about
        }

        $written = $h->log->text();
        assertContains($written, 'failed login for', 'the failure is still said out loud, or the log is useless');
        assertTruthy(!str_contains($written, $address), 'but the address itself never reaches the file — it is '
            . 'personal information, and this file outlives the request and is readable by whoever holds the '
            . 'deployment slot rather than by the person who needs the answer');

        $local = substr($address, 0, (int) strpos($address, '@'));
        $domain = substr($address, (int) strpos($address, '@'));
        assertContains($written, 'failed login for ' . $local[0] . str_repeat('*', min(6, strlen($local) - 1)) . $domain,
            'the masked form keeps the first letter and the domain, which is the part that answers "which send '
            . 'went where" without naming anybody');

        /*
         * The rule is one function at the single choke point, so these are the edges that decide whether
         * it is a control or a nuisance. A phone number is masked only where a line names the field: the
         * same file writes dates, durations and row counts, and a rule that mangles those is a rule that
         * gets switched off the first week. A 32-hex value is the throttle bucket key, which is already a
         * one-way digest and is the only way to follow a blocked address. A 64-hex value is a live reset
         * token, and no log file anywhere should hold one.
         */
        assertSame('brevo mail sent to=...5678', Logger::redact('brevo mail sent to=0712345678'),
            'a number keeps its last four digits');
        assertContains(Logger::redact('login throttled bucket=signup|address|' . str_repeat('a', 32)),
            str_repeat('a', 32), 'and a bucket key survives, because masking it would blind the very door '
            . 'this table exists to watch');
        assertTruthy(!str_contains(Logger::redact('reset link /reset?token=' . str_repeat('f', 64)), str_repeat('f', 64)),
            'while a real token does not: the link is a way in, and a log stream is not where a way in is kept');
        assertSame('nothing to see here', Logger::redact('nothing to see here'), 'and an ordinary line comes out '
            . 'of the function unchanged — the mask has to be invisible to be trustworthy');
    }),

    /*
     * ── F11, from the 2026-12-19 release report ──────────────────────────────────────────────
     *
     * Twelve wrong passwords, one laptop, twelve separate `login|address` buckets of exactly one
     * attempt each. The per-address limit had been running the whole time and counting the platform
     * rather than the caller, which is why every test written before this found nothing: the shape
     * was correct, the value was nobody's.
     *
     * These cases are written to be able to fail. Each one therefore carries its control — the
     * shipped-2026-12-19 reading, reached by `CF_IP_STRATEGY=last` — beside the fixed one, so a
     * regression to right-most-hop behaviour shows up as a red case rather than as a limit that
     * quietly stops meaning anything.
     */
    caseFor('F11 · the trusted-proxy walk', 'the caller is the first hop that is not ours to believe, and a header from a stranger is not read at all',
        static function (Harness $h): void {
            /*
             * RFC 5737 documentation ranges stand in for the platform: 203.0.113.0/24 holds callers,
             * 198.51.100.0/24 holds the front ends. No address here is anybody's, and none of these
             * cases can leak into a real network by being run somewhere it should not be.
             */
            $frontEnds = ['198.51.100.0/24'];
            $caller = '203.0.113.9';
            $near = '198.51.100.21';
            $far = '198.51.100.44';

            assertSame($caller, ClientAddress::resolve($near, $caller . ', ' . $near, $frontEnds),
                'one believed hop: the entry to its left is who to charge — the case production is in');
            assertSame($caller, ClientAddress::resolve($far, $caller . ', ' . $far . ', ' . $near, $frontEnds),
                'two believed hops walk past both of them and still land on the caller');
            assertSame($near, ClientAddress::resolve($near, '', $frontEnds),
                'no header at all means the socket is the whole story');
            assertSame($caller, ClientAddress::resolve('127.0.0.1', $caller . ', 127.0.0.1'),
                'loopback is believed without being listed, which is how the dev gateway keeps working');

            /*
             * The three ways this goes wrong, each of which the old reader had no answer for.
             */
            assertSame('192.0.2.7', ClientAddress::resolve('192.0.2.7', $caller . ', 192.0.2.7', $frontEnds),
                'a peer outside the list is not believed, so the header it wrote is not read: this is the '
                    . 'spoof defence the 2026-12-19 code already had, and the fix may not cost it');
            assertSame($caller, ClientAddress::resolve($near, '10.1.2.3, ' . $caller . ', ' . $near, $frontEnds),
                'a caller who prepends a private address buys itself nothing — the walk never reaches it');
            assertSame($caller, ClientAddress::resolve($near, '192.0.2.7, ' . $caller . ', ' . $near, $frontEnds),
                'nor does one who prepends a public one, which is the version that defeats a first-entry reader');
            assertSame('10.1.2.3', ClientAddress::resolve($near, '10.1.2.3, ' . $near, $frontEnds),
                'and a chain of nothing but believed addresses ends at the left-most: the furthest thing there is');

            /*
             * The two selectable readings, kept because they are the difference between a guess and a
             * measurement: `last` is what shipped on 2026-12-19 and reproduces F11, `first` is what a
             * naive fix would do and is the one an attacker rotates.
             */
            assertSame($far, ClientAddress::resolve($near, $caller . ', ' . $far, $frontEnds, ClientAddress::STRATEGY_LAST),
                'the 2026-12-19 reading answers with the front-end hop — the address that changed per request');
            assertSame('10.1.2.3', ClientAddress::resolve($near, '10.1.2.3, ' . $caller . ', ' . $near, $frontEnds, ClientAddress::STRATEGY_FIRST),
                'the left-most reading hands any caller a fresh counter for every guess, which is why it is only a canary');
            assertSame($caller, ClientAddress::resolve($near, $caller . ', ' . $far . ', ' . $near, $frontEnds, 'walk'),
                'while the walk answers the same way whatever order the front ends happen to append in');

            /* An unset CF_TRUSTED_PROXIES has to be safe, not merely different: nothing is believed beyond
               the address classes, so the answer degrades to the peer — the one address this process can verify. */
            assertSame($near, ClientAddress::resolve($near, $caller . ', ' . $near),
                'with no trust list the walk refuses the header, so adding CF_TRUSTED_PROXIES cannot regress anything');
            assertSame('192.0.2.7', ClientAddress::resolve('192.0.2.7', '203.0.113.9'),
                'and a direct request from a caller that forged its own header is charged to the caller it is');
        }),

    /*
     * The walk shipped and F11 stayed open, because the walk was right about the hop and wrong about the
     * header. Measured on production on 2026-12-20 from `GET /api/internal/ip-shape`: the peer is
     * link-local (so believed by class, which makes CF_TRUSTED_PROXIES inert here), `X-Forwarded-For` and
     * `client-ip` carry the front-end socket *with its port* and rotate per connection, and the caller's
     * steady public address arrives in `X-Client-IP`. The samples are in
     * `.scratch/remediation/P3-client-address-2026-12-20.md`; this case is those literals.
     */
    caseFor('F11 · which header, not only which hop', 'the platform writes the caller into X-Client-IP, and an unusable header is refused rather than walked into',
        static function (Harness $h): void {
            $caller = '203.0.113.9';
            $frontEnd = '20.87.80.141:49162';
            $peer = '169.254.120.9';

            $trace = ClientAddress::trace($peer, [
                'x-forwarded-for' => $frontEnd,
                'client-ip' => $frontEnd,
                'x-client-ip' => $caller,
            ]);
            assertSame($caller, $trace['address'], 'the caller, read off the header this platform actually writes it into');
            assertSame('x-client-ip', $trace['source'], 'and the answer names the header, because "which one won" is the fact a deployment has to audit');
            assertSame('public', ClientAddress::classOf($trace['address']), 'the pass condition the live probe reads back');
            assertSame('invalid', ClientAddress::classOf($frontEnd),
                'the front end arrives as address:port, which is not an address: that is why the rotation was invisible as a class');

            /*
             * The same request with the candidate list trimmed to the standard header: nothing usable, so
             * the peer is charged. Stable, but shared by every caller of the desk — the reason the default
             * lists two headers, and why `source` says 'peer' rather than pretending.
             */
            $alone = ClientAddress::trace($peer, ['x-forwarded-for' => $frontEnd], [], ClientAddress::STRATEGY_WALK, ['x-forwarded-for']);
            assertSame($peer, $alone['address'], 'with one candidate and no address in it, the socket is all there is');
            assertSame('peer', $alone['source'], 'and the reader says so');

            /*
             * The security property the whole design rests on. Measured: a forged XFF reaches the desk as
             * `8.8.8.8, <front-end:port>` (the platform appends right) and a forged X-Client-IP as
             * `203.0.113.77, <real caller>` (also appended). If an unusable answer made the reader step
             * one hop further left, it would land on the forgery and hand any script a fresh bucket per
             * request — every per-address limit on the estate, switched off. So the rejection is per
             * header, never per hop.
             */
            $spoofed = ClientAddress::trace($peer, [
                'x-forwarded-for' => '8.8.8.8, 20.87.80.141:49163',
                'x-client-ip' => '203.0.113.77, ' . $caller,
            ]);
            assertSame($caller, $spoofed['address'], 'charged to the platform answer, not to either forgery');
            assertTruthy($spoofed['address'] !== '8.8.8.8', 'the left-most hop of a rejected header is not an answer');
            assertTruthy($spoofed['address'] !== '203.0.113.77', 'nor is a forged entry sitting to the left of the real one');
            assertSame('x-client-ip', $spoofed['source'], 'the header that answered is the one the platform wrote, named in the trace');

            /* A peer nobody listed still gets no reading at all, in any header — the anti-spoof gate is upstream of the order. */
            assertSame('192.0.2.7', ClientAddress::select('192.0.2.7', ['x-client-ip' => $caller]),
                'a stranger who sends both headers is charged to the stranger, which is the defence the walk already had');

            /* A request is where the setting earns its keep: `clientIp()` must see the same caller. */
            $azure = shapedRequest($peer, [
                'x-forwarded-for' => $frontEnd,
                'client-ip' => $frontEnd,
                'x-client-ip' => $caller,
            ]);
            assertSame($caller, $azure->clientIp(), 'the reader walks the candidates, not just x-forwarded-for');
            $shape = $azure->clientIpShape();
            assertSame('x-client-ip', $shape['chosen_from'], 'and the diagnostic reports which candidate answered');
            assertSame(true, $shape['chosen_is_caller'], 'which is the one bit that says the counters are working');
            assertSame(['x-forwarded-for', 'x-client-ip'], $shape['header_candidates'],
                'with the order in force listed, so a wrong CF_IP_HEADERS is visible without reading the source');

            /* CF_IP_HEADERS is typed into a portal box, so it parses like every other list here — and a blank one is the default, never "read nothing". */
            assertSame(['x-client-ip', 'x-forwarded-for'], ClientAddress::parseHeaderList('X-Client-IP, x-forwarded-for'),
                'case-insensitive, and the order written is the order believed');
            assertSame(['client-ip'], ClientAddress::parseHeaderList('client-ip client-ip'),
                'listed twice, read once: a chain is walked in order, so a duplicate would change the answer');
            assertSame(['x-forwarded-for', 'x-client-ip'], ClientAddress::parseHeaderList(''),
                'an empty App Setting means the default, because a desk that reads no header is F11 with the panel closed');
            assertSame(['x-forwarded-for', 'x-client-ip'], ClientAddress::parseHeaderList('   ,,  '), 'including a box of punctuation');
            assertSame(['a'], ClientAddress::normaliseHeaderList(['a', null, '', 'A']), 'junk dropped, spelling folded, order kept');
            assertSame(ClientAddress::DEFAULT_HEADERS, 'x-forwarded-for, x-client-ip',
                'and the default is the pair production needs, so no App Setting has to be written to close F11');

            ClientAddress::configure(ClientAddress::STRATEGY_WALK, [], ['x-forwarded-for']);
            try {
                assertSame(['x-forwarded-for'], ClientAddress::settings()['headers'], 'configure stores what it was handed');
                assertSame($peer, ClientAddress::select($peer, ['x-forwarded-for' => $frontEnd]),
                    'and the reader obeys it, so an operator can retreat to the single-header reading without a deploy');
            } finally {
                ClientAddress::configure(ClientAddress::STRATEGY_WALK, [], ClientAddress::parseHeaderList(ClientAddress::DEFAULT_HEADERS));
            }
        }),

    caseFor('F11 · the address primitives', 'normalisation, classes, digests and CIDR membership are decided once, here',
        static function (Harness $h): void {
            assertSame(['203.0.113.9', '198.51.100.21'], ClientAddress::hops(' 203.0.113.9 ,, 198.51.100.21 '),
                'blank hops are dropped and the order left to right is kept — a proxy that appends an empty entry is common');
            assertSame([], ClientAddress::hops(''), 'no header is no hops, not one empty hop');
            assertSame('2001:db8::5', ClientAddress::hops('[2001:db8::5%eth0]')[0],
                'a bracketed v6 address with a zone id is one address, and the zone is local to the writer');
            assertSame('203.0.113.9', ClientAddress::normalise(" \t203.0.113.9\n"), 'and the value is trimmed before it is stored');
            assertSame(64, strlen(ClientAddress::normalise(str_repeat('9', 200))),
                'capped, because this string becomes a row in a table: garbage in has to cost a bounded amount of storage');

            assertSame('public', ClientAddress::classOf('203.0.113.9'), 'a documentation range is still a public address as far as PHP can tell');
            assertSame('loopback', ClientAddress::classOf('127.0.0.1'), 'loopback');
            assertSame('loopback', ClientAddress::classOf('::1'), 'including the v6 one');
            assertSame('loopback', ClientAddress::classOf('127.9.9.9'), 'and the whole /8, not just the address people type');
            assertSame('private', ClientAddress::classOf('10.20.30.40'), 'private');
            assertSame('private', ClientAddress::classOf('172.16.0.1'), 'the middle of the three RFC 1918 ranges');
            assertSame('public', ClientAddress::classOf('172.32.0.1'), 'and one above its top octet is not, which is the boundary a hex-drawn range gets wrong');
            assertSame('private', ClientAddress::classOf('192.168.85.4'), 'the home-router range');
            assertSame('private', ClientAddress::classOf('fd12::3'), 'including ULA on v6');
            assertSame('link-local', ClientAddress::classOf('169.254.1.1'),
                'link-local, which is what a container network hands out when it has no route: PHP\'s own filters '
                    . 'call this reserved and would have it logged as loopback, sending an operator to the wrong fix');
            assertSame('link-local', ClientAddress::classOf('fe80::42'), 'and its v6 form, zone id stripped upstream');
            assertSame('loopback', ClientAddress::classOf('::ffff:127.0.0.1'),
                'a v4 peer arriving through a dual-stack socket answers as the v4 address it is');
            assertSame('reserved', ClientAddress::classOf('240.0.0.1'), 'everything else non-routable is named as itself');
            assertSame('invalid', ClientAddress::classOf(''), 'an absent address is invalid rather than public, so the warning fires instead of silence');
            assertSame('invalid', ClientAddress::classOf('203.0.113.999'), 'and so is one that is not an address at all');

            $digest = ClientAddress::fingerprint('203.0.113.9');
            assertSame(12, strlen($digest), 'the fingerprint is short enough to read in a log line');
            assertSame($digest, ClientAddress::fingerprint('203.0.113.9'), 'and stable, which is the whole reason it exists: two lines about one address have to agree');
            assertSame($digest, ClientAddress::fingerprint(' 203.0.113.9 '), 'with the surrounding whitespace ignored');
            assertTruthy(!str_contains($digest, '203.0.113.9'), 'and it never carries the address, because an IP is where a person is');
            assertTruthy(ctype_xdigit($digest), 'so what leaves the process is hex, nothing else');
            // Pinned as a value, not only as a property of itself: services/web/test/client-address.test.js
            // asserts this same literal against node's crypto, so the two runtimes cannot drift apart into
            // printing two digests for one caller — which would split every address bucket in two.
            assertSame('d861b7e91033', $digest, 'the literal the Node suite prints for the same address');

            /*
             * The join §11X of docs/deploy-azure.md promises an operator: `fingerprint()` is the first
             * twelve characters of the same SHA-256 `AuthThrottleRepository` keys its rows on, so a log
             * line, an /api/internal/ip-shape answer and a row in account.auth_throttle name one caller
             * without any of the three naming an address. Two independent truncations of one hash is
             * precisely the claim that rots silently when either side is edited, so it is asserted here
             * rather than written in prose in two places.
             */
            $throttle = new AuthThrottleRepository($h->db);
            // The two kinds are different lengths, so the digest starts at a different offset in each.
            $seen = static fn (string $bucket, string $kind): string => substr($bucket, strlen($kind) + 1, 12);
            assertSame($digest, $seen($throttle->addressBucket('203.0.113.9'), AuthThrottleRepository::ADDRESS_KIND),
                'a sign-in bucket and a fingerprint are the same caller seen from two places');
            assertSame($digest, $seen($throttle->signupAddressBucket('203.0.113.9'), AuthThrottleRepository::SIGNUP_ADDRESS_KIND),
                'and sign-ups share it, because the two kinds count one person, not two');
            assertSame(ClientAddress::fingerprint('2001:db8::5'), ClientAddress::fingerprint('2001:DB8::5'),
                'upper-case v6 does not buy a fresh bucket: a platform header that capitalises its hex would '
                    . 'otherwise split one caller across two counters, which is F11 arriving by a new route');
            assertSame($seen($throttle->addressBucket('2001:DB8::5'), AuthThrottleRepository::ADDRESS_KIND),
                ClientAddress::fingerprint('2001:db8::5'),
                'the join holds across both families');
            assertSame(32, strlen(substr($throttle->addressBucket('203.0.113.9'), strlen(AuthThrottleRepository::ADDRESS_KIND) + 1)),
                'the stored key stays 32 hex — the diagnostic is a prefix of it, not a replacement for it');

            assertSame(true, ClientAddress::inCidr('198.51.100.21', '198.51.100.0/24'), 'inside a /24');
            assertSame(false, ClientAddress::inCidr('198.51.101.21', '198.51.100.0/24'), 'one octet over is outside it');
            assertSame(true, ClientAddress::inCidr('198.51.100.21', '198.51.100.21/32'), 'a single address matches itself');
            assertSame(true, ClientAddress::inCidr('203.0.113.9', '0.0.0.0/0'), 'and /0 is everything, which is what "*" is refusing to be');
            assertSame(false, ClientAddress::inCidr('198.51.100.21', '198.51.100.0/33'), 'a prefix longer than the address is a mistake, not a wildcard');
            assertSame(false, ClientAddress::inCidr('198.51.100.21', '2001:db8::/32'), 'the two families never match across each other');
            assertSame(true, ClientAddress::inCidr('2001:db8:abcd::1', '2001:db8::/32'), 'and v6 membership works on the same bit rule');
            assertSame(false, ClientAddress::inCidr('not-an-ip', '198.51.100.0/24'), 'with junk answered as no match rather than as a crash');

            assertSame(['198.51.100.0/24', '20.30.40.50'], ClientAddress::parseTrustList("198.51.100.0/24,  20.30.40.50\n"),
                'one setting accepts commas, spaces and newlines, because it is typed into a portal text box');
            assertSame([], ClientAddress::parseTrustList('  '), 'and an empty box is an empty list, not a list with one blank entry');
            assertSame(ClientAddress::STRATEGY_WALK, ClientAddress::normaliseStrategy('WALK'),
                'the strategy is case-insensitive and an unknown word falls back to the default rather than to no throttling');
            assertSame(ClientAddress::STRATEGY_WALK, ClientAddress::normaliseStrategy('every'),
                'including a plausible-sounding one that this code has never heard of');
        }),

    caseFor('F11 · what a request will say about itself', 'the shape is readable without exposing anybody\'s address, and the door is not',
        static function (Harness $h): void {
            $caller = '203.0.113.9';
            $near = '198.51.100.21';
            ClientAddress::configure(ClientAddress::STRATEGY_WALK, ['198.51.100.0/24']);

            try {
                $request = shapedRequest($near, ['x-forwarded-for' => '10.1.2.3, ' . $caller . ', ' . $near]);
                $shape = $request->clientIpShape();

                assertSame($caller, $request->clientIp(), 'the reader and the diagnostic agree about who asked');
                assertSame('public', $shape['peer_class'], 'the peer is a platform address, as far as classes go');
                assertSame(true, $shape['peer_trusted'], 'and it is believed, which is what lets the header be read at all');
                assertSame(3, $shape['hop_count'], 'three hops, one of them forged');
                assertSame(['private', 'public', 'public'], $shape['hop_classes'], 'reported as classes');
                assertSame(ClientAddress::STRATEGY_WALK, $shape['strategy'], 'with the strategy in force named, so a wrong setting is visible');
                assertSame(1, $shape['trusted_entries'], 'and how much was configured');
                assertSame('public', $shape['chosen_class'], 'the chosen address is a caller');
                assertSame(true, $shape['chosen_is_caller'], 'which is the one bit an operator has to look at');
                assertSame(ClientAddress::fingerprint($caller), $shape['chosen_fingerprint'],
                    'the digest that will appear in a log line, so a log and a probe can be joined');

                /*
                 * The privacy half of Priority 2 and 3 in one assertion. This endpoint exists to be
                 * called against a live request while an operator is debugging, so it must answer the
                 * question without becoming a way to read who dialed from where: an attacker with the
                 * internal token, or an auditor with a captured response, gets classes and digests.
                 */
                $door = $h->internals();
                $answer = $door->ipShape(shapedRequest($near, [
                    'x-forwarded-for' => '10.1.2.3, ' . $caller . ', ' . $near,
                    'x-internal-token' => $h->config()->string('CF_INTERNAL_SECRET', ''),
                ]));
                assertSame(200, $answer->status(), 'the door answers a correctly tokened call');
                $body = (string) $answer->body();
                foreach ([$caller, $near, '10.1.2.3'] as $address) {
                    assertTruthy(!str_contains($body, $address), 'and no address in the chain appears in the payload — '
                        . 'the classes are the answer, the address is not information this endpoint is for');
                }
                assertContains($body, 'public', 'while the class it is built on is stated plainly');

                $refused = $h->expectHttp(
                    static fn (): Response => $door->ipShape(shapedRequest($near, ['x-forwarded-for' => $caller . ', ' . $near])),
                    403,
                    'bad_internal_token',
                );
                assertSame(403, $refused->status(), 'without the internal token this is closed like every other internal door');

                // The untrusted-peer case, which is the one that decides whether the fix cost anything.
                $stranger = shapedRequest('192.0.2.7', ['x-forwarded-for' => '203.0.113.9, 192.0.2.7']);
                assertSame('192.0.2.7', $stranger->clientIp(), 'a peer that is not on the list is not believed');
                assertSame(false, $stranger->clientIpShape()['peer_trusted'], 'and the shape says so, rather than leaving it to be inferred');

                /*
                 * The header inventory, which is what turns "which header does this platform write" from a
                 * documentation argument into something a person can measure from one machine. Names and
                 * digests only: an operator reads this off a live request, so the payload must be safe to
                 * paste into a ticket, and it is the reason the entry point reports `entries` — the count
                 * that distinguishes a proxy that appended from one that replaced.
                 */
                $listed = json_decode($body, true);
                assertSame(['x-forwarded-for'], array_keys($listed['address_headers']),
                    'only a header the request actually carried is listed, so an absent one reads as absent rather than as a blank address');
                assertSame(3, $listed['address_headers']['x-forwarded-for']['entries'], 'three hops in it, one of them forged by the caller');
                assertSame('private', $listed['address_headers']['x-forwarded-for']['class'], 'and the left-most is reported as the class it is');
                assertSame(ClientAddress::fingerprint('10.1.2.3'), $listed['address_headers']['x-forwarded-for']['fingerprint'],
                    'the digest a rotation check compares, so two samples of the same caller agree');
                assertTruthy(!isset($listed['address_headers']['x-real-ip']), 'x-real-ip is not invented for a request that did not carry one');

                $twoHeaders = $door->ipShape(shapedRequest($near, [
                    'x-forwarded-for' => $caller . ', ' . $near,
                    'x-real-ip' => $caller,
                    'x-azure-clientip' => '203.0.113.90',
                    'x-internal-token' => $h->config()->string('CF_INTERNAL_SECRET', ''),
                ]));
                $inventoried = json_decode((string) $twoHeaders->body(), true)['address_headers'];
                assertSame(['x-forwarded-for', 'x-real-ip', 'x-azure-clientip'], array_keys($inventoried),
                    'three platform conventions named in the order this code asks about them, because a front end that'
                        . ' writes two of them and disagrees is a real deployment and the operator needs to see it');
                assertSame(ClientAddress::fingerprint($caller), $inventoried['x-real-ip']['fingerprint'],
                    'x-real-ip agrees with the chain, which is the shape a correct platform produces');
                assertTruthy($inventoried['x-azure-clientip']['fingerprint'] !== $inventoried['x-real-ip']['fingerprint'],
                    'and a header that names somebody else is visibly different rather than silently preferred');
                assertTruthy(!str_contains((string) $twoHeaders->body(), $caller), 'the whole inventory still carries no address');
            } finally {
                ClientAddress::configure(ClientAddress::STRATEGY_WALK, []);
            }
        }),

    caseFor('F11 · twelve guesses from one laptop', 'the per-address counter accumulates on the caller, and the 2026-12-19 reading is proven to have failed',
        static function (Harness $h): void {
            $service = $h->service([
                /* The account limit is lifted out of the way so this case measures the address counter
                   alone. Left at ten it would stop the run early and the twelfth attempt would never be
                   charged — which is correct behaviour, and would read here as a bug in the test. */
                'CF_LOGIN_MAX_ATTEMPTS' => '99',
                'CF_LOGIN_IP_MAX_ATTEMPTS' => '30',
            ]);
            $email = $h->email('casef11');
            $service->register($h->seekerPayload('casef11'));

            $caller = '203.0.113.9';

            /*
             * One burst of guesses, each arriving through a different front-end address, which is the
             * rotation measured on production: the caller never changes and the hop does. The lockout is
             * the only answer this returns — a wrong password is the expected outcome of an individual
             * attempt and would otherwise end the run on its first pass.
             */
            $burst = static function (string $strategy, int $times) use ($h, $service, $email, $caller): ?HttpException {
                ClientAddress::configure($strategy, ['198.51.100.0/24']);

                for ($try = 1; $try <= $times; $try++) {
                    $frontEnd = '198.51.100.' . (20 + $try);
                    $request = shapedRequest($frontEnd, ['x-forwarded-for' => $caller . ', ' . $frontEnd]);
                    try {
                        $service->login($email, 'Sunfl0wer-WRONG', 'php-tests', 'account.accofinder.test', $request->clientIp());
                    } catch (HttpException $refused) {
                        if ($refused->status() === 429) {
                            return $refused;
                        }
                    } catch (Throwable) {
                        // a validation refusal would be a different bug, and the row counts below would show it
                    }
                }

                return null;
            };

            $rows = static fn (): int => (int) $h->fetchOne(
                "SELECT count(*)::int AS n FROM account.auth_throttle WHERE bucket LIKE 'login|address|%'",
            )['n'];

            $burst(ClientAddress::STRATEGY_LAST, 12);
            assertSame(12, $rows(), 'the shipped reading is reproduced exactly: twelve front-end hops make twelve '
                . 'counters of one attempt each, so the per-address limit cannot engage — this is the assertion '
                . 'that would have caught F11, and it passes only against the old behaviour');
            $h->sql('DELETE FROM account.auth_throttle');

            $burst(ClientAddress::STRATEGY_WALK, 12);
            assertSame(1, $rows(), 'the walk makes one counter out of the same twelve requests');
            assertSame(12, (int) $h->fetchOne(
                'SELECT attempts FROM account.auth_throttle WHERE bucket = :bucket',
                ['bucket' => 'login|address|' . substr(hash('sha256', $caller), 0, 32)],
            )['attempts'], 'and it is the caller\'s counter, not the platform\'s, that reached twelve');

            /*
             * The neighbours have to stay separate, or the fix would be a denial-of-service against
             * every shared network: one address must not be able to spend another's allowance, and a
             * whole campus must not become one attacker. The first is what a NAT-safe design means.
             */
            $neighbour = shapedRequest('198.51.100.90', ['x-forwarded-for' => '203.0.113.90, 198.51.100.90']);
            try {
                $service->login('somebody-else@example.test', 'Sunfl0wer-WRONG', 'php-tests', 'account.accofinder.test', $neighbour->clientIp());
            } catch (Throwable) {
            }
            assertSame(2, $rows(), 'a different caller behind the same platform keeps its own counter');

            /*
             * And the limit now engages, which is the point of the whole exercise. CF_LOGIN_IP_MAX_ATTEMPTS
             * is 30 here and CF_LOGIN_MAX_ATTEMPTS is 99, so the only thing that can stop the thirty-first
             * guess is the address counter — the account row is read back below to prove that is what did it,
             * rather than a lockout that this case would have passed on by accident.
             */
            $h->sql('DELETE FROM account.auth_throttle');
            $refusal = $burst(ClientAddress::STRATEGY_WALK, 31);
            if (!$refusal instanceof HttpException) {
                throw new TestFailure('thirty-one guesses through rotating front ends never engaged the per-address '
                    . 'limit, so the counter is still not accumulating on one caller');
            }
            assertSame(429, $refusal->status(), 'the thirty-first guess from one address is refused');
            assertSame('too_many_login_attempts', $refusal->errorCode(), 'with the lockout answer the member reads');
            assertTruthy(($refusal->details()['retry_after'] ?? 0) > 0, 'and it carries a countdown, under the same '
                . 'shape the account lockout has always used — under the shipped reading this same loop completed '
                . 'all thirty-one attempts, each in its own bucket, and nothing was ever refused');
            $accountRow = $h->fetchOne(
                'SELECT attempts, blocked_until FROM account.auth_throttle WHERE bucket LIKE :kind',
                ['kind' => 'login|account|%'],
            );
            assertTruthy(is_array($accountRow), 'the account counter kept its own row throughout, as it always has');
            assertSame(null, $accountRow['blocked_until'], 'and it is still open at thirty attempts, so it was the '
                . 'address that refused here — not the account lockout this case had to lift out of the way');
            ClientAddress::configure(ClientAddress::STRATEGY_WALK, []);
        }),

    caseFor('F11 · the service says when it is counting the wrong thing', 'one warning line, naming one cause, carrying no address',
        static function (Harness $h): void {
            /*
             * A static flag across a whole worker process means the suite has to be able to put it
             * back, or the first case to trip it would silence every later one — and a diagnostic that
             * fires once per process is exactly the kind of control that is silently untestable unless
             * the test is allowed to rewind it.
             *
             * Each block registers before it resets, because register() charges the sign-up bucket and
             * is therefore itself a trigger: leaving the reset above the register call would measure the
             * wrong line arriving from the right place.
             */
            $flag = new ReflectionProperty(AuthService::class, 'addressShapeWarned');
            $flag->setAccessible(true);
            ClientAddress::configure(ClientAddress::STRATEGY_WALK, []);

            $guess = static function (AuthService $service, string $email, string $ip): void {
                try {
                    $service->login($email, 'Sunfl0wer-WRONG', 'php-tests', 'account.accofinder.test', $ip);
                } catch (Throwable) {
                    // the answer the member gets is not what this case is about
                }
            };

            // A request that arrives with no peer recorded at all: there is no bucket to charge.
            $blind = $h->service(['CF_APP_ENV' => 'production']);
            $blind->register($h->seekerPayload('casef11blind'));
            $flag->setValue(null, false);
            $h->log->reset();
            $guess($blind, $h->email('casef11blind'), '');
            $diary = $h->log->text();
            assertContains($diary, 'no usable peer address', 'a deployment that cannot attribute anything says so: the '
                . 'per-address limits are switched off, and "off" is not a state an operator should learn by testing it');
            assertContains($diary, 'REMOTE_ADDR', 'naming the one thing to fix rather than listing candidates');
            $guess($blind, $h->email('casef11blind'), '');
            $guess($blind, $h->email('casef11blind'), '');
            assertSame(1, substr_count($h->log->text(), 'no usable peer address'), 'and it is said once per process, '
                . 'not once per guess — the failed-login lines beside it keep their own count');
            assertContains($h->log->text(), 'failed login for', 'which is the point: the useful warnings stay readable');

            // An address that is a machine on a network rather than a caller.
            $staging = $h->service(['CF_APP_ENV' => 'production']);
            $staging->register($h->seekerPayload('casef11nat'));
            $flag->setValue(null, false);
            $h->log->reset();
            $guess($staging, $h->email('casef11nat'), '10.20.30.40');
            $diary = $h->log->text();
            assertContains($diary, 'charging a private address', 'the second failure mode names itself too, with the class it saw');
            assertContains($diary, 'CF_TRUSTED_PROXIES', 'and the one setting that answers it');
            assertTruthy(!str_contains($diary, '10.20.30.40'), 'while the address itself stays out of the file — the same '
                . 'rule every other line here follows, and the reason the diagnostic endpoint reports classes');

            // The public case, which is the one that must stay silent: F11's rotating hop is a public address.
            $flag->setValue(null, false);
            $h->log->reset();
            $guess($staging, $h->email('casef11nat'), '198.51.100.99');
            assertTruthy(!str_contains($h->log->text(), 'CF_TRUSTED_PROXIES'),
                'nothing is complained about when the chosen address is public, because one request cannot tell a '
                    . 'caller\'s public address from a front end\'s — that distinction is F11, and it is settled '
                    . 'across requests by /api/internal/ip-shape and by the bucket-count case above, not by a guess here');

            // The base config is CF_APP_ENV=test, i.e. development: loopback there is the expected shape.
            $local = $h->service();
            $local->register($h->seekerPayload('casef11dev'));
            $flag->setValue(null, false);
            $h->log->reset();
            $guess($local, $h->email('casef11dev'), '127.0.0.1');
            assertTruthy(!str_contains($h->log->text(), 'CF_TRUSTED_PROXIES'),
                'and a development box is not lectured about the address every one of its requests comes from: '
                    . 'a warning that is always wrong is a warning that gets switched off in the first week');
        }),

    /* ── Stage 1 · the platform base account ──────────────────────────────────────────────────────
     *
     * The fifteen things §5 of the implementation approval asks for evidence of, plus two the approval's §3
     * demands that are not in that list (self-promotion, and the last-administrator guard). Every case here runs
     * against the migrated schema: run.php replays db/migrations/2026-12-20-base-account.sql and refuses to start
     * at all if the trigger or the unique index is not present, so a case that finds `42501` is finding the
     * trigger rather than a missing table.
     *
     * Nothing in this block sends mail or SMS, and no case reads a code out of a return value that a member could
     * not read the same way — except the recovery kit, which is *designed* to be returned once and printed, and
     * where that is exactly the behaviour under test.
     */

    caseFor('Stage 1.1', 'the bootstrap creates one platform account, and no other route can',
        static function (Harness $h): void {
            $service = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);
            $out = $service->createSystemAccount(baseInput(), BASE_TOKEN);

            $row = systemRow($h);
            assertTruthy($row !== null, 'a row carries the platform flag');
            assertSame(baseEmail(), strtolower((string) $row['email']), 'at the address the request named');
            assertSame('admin', (string) $row['role'], 'with the administrator word the console lists on');
            assertSame(true, (bool) $row['is_system'], 'and the flag in the column, not in a model default');
            assertSame(false, (bool) $row['is_verified'],
                'born unverified, so the mailbox has to answer before the account is usable (§4)');
            assertSame(1, $h->count('users'), 'nothing else was written');
            assertSame(10, $h->count('recovery_code'), 'the kit exists, as ten rows — one per code, each its own digest');
            assertSame(1, $h->count('otp_codes'), 'and exactly one code is outstanding: the confirmation');
            assertSame(0, $h->count('sessions'), 'while no session was minted by creating the account');

            $kit = $out['recovery_kit'];
            assertSame(10, count($kit['codes']), 'a sheet of ten codes');
            assertTruthy(preg_match('/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/', (string) $kit['codes'][0]) === 1,
                'printed as four groups of four, which is what a hand can copy without losing a character');
            $digests = json_encode(array_column(
                $h->db->fetchAll('SELECT code_hash, status, kit_id FROM account.recovery_code'),
                'code_hash',
            ));
            assertSame(64, strlen((string) json_decode((string) $digests, true)[0]), 'stored as sha256 hex');
            foreach ($kit['codes'] as $printed) {
                assertTruthy(!str_contains((string) $digests, str_replace('-', '', (string) $printed)),
                    'and the printed value appears nowhere in the table — a dump is not a bag of keys');
            }
            assertTruthy(!str_contains((string) json_encode($out), BASE_TOKEN),
                'the payload repeats the token nowhere');

            $mail = $h->mailer->last();
            assertSame(1, $h->mailer->count(), 'one message, to the address just registered');
            assertSame(baseEmail(), $mail['to'], 'and it went to that address');
            assertContains($mail['subject'], 'Confirm', 'worded as a confirmation');
            assertTruthy(!str_contains($h->log->text(), 'Platform-Base-2026-key'), 'the password never reaches the log');
            assertTruthy(!str_contains($h->log->text(), BASE_TOKEN), 'nor does the bootstrap token');
            assertTruthy(!str_contains($h->log->text(), (string) $kit['codes'][0]), 'nor a recovery code');

            // §3's "never created through an unauthenticated public registration route". The public door ignores
            // the field rather than refusing it — role words are no longer a sign-up declaration — so what has to
            // be proven is that the flag cannot ride in on a registration payload.
            $public = $h->service();
            $member = $public->register($h->seekerPayload('stage1pub') + ['is_system' => true, 'role' => 'admin']);
            $memberRow = $h->fetchOne('SELECT is_system, role FROM account.users WHERE id = :id', ['id' => (int) $member['user_id']]);
            assertSame(false, (bool) $memberRow['is_system'], 'a register payload naming is_system does not get it');
            assertSame('seeker', (string) $memberRow['role'], 'and the role word it names is not trusted either');
            assertSame(2, $h->count('users'), 'so the sign-up added an ordinary member beside the platform row, not a second platform row');
            assertSame(1, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.users WHERE is_system')['n'],
                'and the count of them is exactly one, which is what users_one_system exists to hold');
        }),

    caseFor('Stage 1.2', 'a call without both secrets is refused, and each refusal names its own cause',
        static function (Harness $h): void {
            $armed = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);

            $missing = $h->expectHttp(
                static fn (): array => $armed->createSystemAccount(baseInput(), ''),
                403,
                'bootstrap_token_missing',
            );
            assertContains($missing->getMessage(), 'X-Ops-Bootstrap-Token',
                'a header that was not sent is described as the header that was not sent — not as a wrong value');

            $wrong = $h->expectHttp(
                static fn (): array => $armed->createSystemAccount(baseInput(), 'stage1-bootstrap-token-fedcba9876543210'),
                403,
                'bad_bootstrap_token',
            );
            assertContains($wrong->getMessage(), 'is wrong', 'and a value that does not match is described as that');
            assertTruthy(!str_contains($wrong->getMessage(), BASE_TOKEN), 'while the expected token is not echoed back');

            $unconfigured = $h->expectHttp(
                static fn (): array => $h->service()->createSystemAccount(baseInput(), BASE_TOKEN),
                503,
                'bootstrap_disabled',
            );
            assertContains($unconfigured->getMessage(), 'CF_OPS_BOOTSTRAP_TOKEN',
                'an environment that forgot the setting says which setting it forgot');
            assertContains($unconfigured->getMessage(), 'Nothing was created', 'and says so in the same sentence');

            $weak = $h->expectHttp(
                static fn (): array => $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => 'short'])->createSystemAccount(baseInput(), 'short'),
                503,
                'bootstrap_weak',
            );
            assertContains($weak->getMessage(), '5 characters',
                'a token too short to be a secret is refused with the length that was measured, not a rule');

            assertSame(0, $h->count('users'), 'four refusals, no rows');
            assertSame(0, $h->count('recovery_code'), 'and no codes minted behind any of them');
        }),

    caseFor('Stage 1.3', 'the second bootstrap attempt is refused at the door and inside the table',
        static function (Harness $h): void {
            $out = bootstrapBase($h);
            $firstId = (int) $out['user']['id'];

            // A different address, so the refusal can only have come from the one-platform-account rule and not
            // from the UNIQUE(email) every registration also hits.
            $again = $h->expectHttp(
                static fn (): array => $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN])
                    ->createSystemAccount(baseInput('ops-second'), BASE_TOKEN),
                410,
                'already_bootstrapped',
            );
            assertContains($again->getMessage(), 'created once', 'the answer explains that this is finished, not retryable');
            assertContains($again->getMessage(), 'recovery', 'and points at the way in that does still exist');

            assertSame(1, $h->count('users'), 'the second call wrote no account');
            assertSame(10, $h->count('recovery_code'), 'and no second kit');
            assertSame($firstId, (int) systemRow($h)['id'], 'the original row is untouched');

            // The mounted door, end to end: both headers, the real Request, the real failure. Called directly,
            // so the HttpException is what comes back — the same object App::run() turns into the 410 body a
            // desk reads, which is why `status()` and `errorCode()` are the two things asserted.
            $controller = $h->internals(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);
            $internalSecret = $h->config()->string('CF_INTERNAL_SECRET', '');
            $headers = [
                'x-internal-token' => $internalSecret,
                'x-ops-bootstrap-token' => BASE_TOKEN,
            ];
            $again = $h->expectHttp(
                static fn (): Response => $controller->bootstrapSystemAccount(
                    postRequest('/api/internal/system-account', baseInput(), $headers),
                ),
                410,
                'already_bootstrapped',
            );
            assertSame($firstId, (int) systemRow($h)['id'], 'and the HTTP layer minted no rival');

            $noSecondSecret = $h->expectHttp(
                static fn (): Response => $controller->bootstrapSystemAccount(postRequest(
                    '/api/internal/system-account',
                    baseInput('ops-x'),
                    ['x-internal-token' => $internalSecret],
                )),
                410,
                'already_bootstrapped',
            );
            assertSame(410, $noSecondSecret->status(),
                'an existing platform account answers "already bootstrapped" before it answers "wrong token", which '
                    . 'is what lets a console whose setup key has been removed still tell that its work is done');

            // The state read is the one Stage 1 door that needs no second secret, so the token that is always
            // present is the only credential it is given. $_SERVER is set around the request builder rather than
            // passed to it, because getPage() reads the headers the way the kernel does.
            $server = $_SERVER;
            $_SERVER['HTTP_X_INTERNAL_TOKEN'] = $internalSecret;
            try {
                $state = json_decode((string) $controller->systemAccountState(
                    getPage('/api/internal/system-account', [], [], 'account.accofinder.test')
                )->body(), true);
            } finally {
                $_SERVER = $server;
            }
            assertSame(true, (bool) $state['exists'], 'the read answers with the row and no token at all');
            assertSame(10, (int) $state['recovery']['valid'], 'and how many codes are left');
            assertSame(baseEmail(), strtolower((string) $state['user']['email']), 'address, role and flag, not a credential');
            assertSame(true, (bool) $state['user']['is_system'], 'which is how a desk learns not to offer a remove button');
            assertTruthy(!str_contains((string) json_encode($state), BASE_TOKEN), 'while the secret stays out of it');
            assertTruthy(!str_contains((string) json_encode($state), 'code_hash'), 'and no digest either');
            assertTruthy(preg_match('/^kit-\d{8}-\d{6}-[0-9a-f]{6}$/', (string) ($state['recovery']['kits'][0]['kit_id'] ?? '')) === 1,
                'a kit id is a date and a random tail: it names the sheet on the desk without carrying anything '
                    . 'that opens a door');
        }),

    caseFor('Stage 1.4', 'the password is hashed with the service scheme and the account signs in',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            $hash = (string) $h->userRow($userId)['password_hash'];
            assertTruthy(str_starts_with($hash, '$argon2id$'),
                'the digest is Argon2id, written by AuthService::hashPassword() rather than a bootstrap shortcut');
            assertTruthy(!str_contains($hash, 'Platform-Base-2026-key'), 'and the password is not in it');
            assertTruthy(password_verify('Platform-Base-2026-key', $hash), 'and it verifies against what was sent');
            assertTruthy(!is_null($h->userRow($userId)['email_verified_at']), 'the confirmation stamped the mailbox');

            $bad = $h->expectHttp(
                static fn (): array => $service->login(baseEmail(), 'Platform-Base-2026-wrong', '', 'account.accofinder.test', '127.0.0.1'),
                401,
                'invalid_credentials',
            );
            assertContains($bad->getMessage(), 'Email or password', 'a wrong password is the same answer as a wrong address');
            assertSame(0, $h->count('sessions'), 'and minted nothing');

            $held = $service->login(baseEmail(), 'Platform-Base-2026-key', 'stage1-agent', 'account.accofinder.test', '127.0.0.1');
            assertSame(true, (bool) $held['challenge_required'], 'the enrolled factor holds the door at sign-in');
            $answered = $service->verifyMfaChallengeByHandle(
                (string) $held['mfa']['challenge'],
                $h->mailer->lastCode(),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            $token = (string) $answered['token'];
            assertTruthy(strlen($token) >= 32, 'a session token was minted');
            assertSame(1, $h->count('sessions'), 'one row, hashed rather than stored in the clear');
            assertTruthy(!str_contains((string) $h->fetchOne('SELECT token_hash FROM account.sessions')['token_hash'], $token),
                'the cookie value never lands in the table');
            assertTruthy(!is_null($h->userRow($userId)['last_login_at']), 'and the login was stamped');

            $who = $service->authenticate($token);
            assertTruthy($who !== null, 'the token validates');
            assertSame(true, $who->isSystem, 'the model carries the flag');
            assertSame(true, $who->toSessionArray()['is_system'],
                'and the payload every desk reads says it — which is what makes the row distinguishable from an '
                    . 'ordinary administrator rather than merely shaped like one');

            // /api/session/validate is the read the ops console actually calls. The projection has to agree with
            // the model or the console would render the base account as somebody's admin and offer a delete button.
            $internal = $h->internals();
            $server = $_SERVER;
            $_SERVER['HTTP_X_INTERNAL_TOKEN'] = $h->config()->string('CF_INTERNAL_SECRET', '');
            $_SERVER['HTTP_X_SESSION_TOKEN'] = $token;
            try {
                $payload = json_decode((string) $internal->validateSession(
                    getPage('/api/session/validate', [], [], 'account.accofinder.test')
                )->body(), true);
            } finally {
                $_SERVER = $server;
            }
            assertSame(true, (bool) $payload['user']['is_system'], 'the internal read publishes it too');
            assertTruthy(!array_key_exists('password_hash', $payload['user']), 'and still no digest');
        }),

    caseFor('Stage 1.5', 'the passkey door is measured rather than assumed: enrolment stores, sign-in refuses',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];
            $user = $service->userById($fixture['user_id']);

            // The default is off, and a case that skipped this would let a deployment "have passkeys" by
            // forgetting a setting.
            $off = $h->expectHttp(
                static fn (): array => $service->registerPasskey($user, 'cred-stage1', 'pubkey-stage1', 'account.accofinder.test'),
                403,
                'passkeys_disabled',
            );
            assertContains($off->getMessage(), 'not enabled', 'the refusal says which switch is missing');
            assertSame(0, $h->count('passkeys'), 'and stored nothing');

            $armed = $h->service(['CF_PASSKEYS_ENABLED' => 'true']);
            $armed->registerPasskey($user, 'cred-stage1', 'pubkey-stage1', 'account.accofinder.test', ['internal']);
            assertSame(1, $h->count('passkeys'), 'with the flag on, the credential is stored');
            $listed = $armed->listPasskeys($user);
            assertSame('cred-stage1', (string) $listed[0]['credential_id'], 'and reads back as the account\'s own key');

            $refused = $h->expectHttp(
                static fn (): array => $armed->verifyPasskeyLogin('cred-stage1', 'pubkey-stage1'),
                501,
                'passkey_login_unavailable',
            );
            assertContains($refused->getMessage(), 'not available yet',
                'sign-in on that credential refuses, because nothing verifies a WebAuthn assertion yet — '
                    . 'docs/ops-stage-1-base-account.md §6 records this as the unresolved decision, not as done work');
            assertSame(0, $h->count('sessions'), 'and the refusal minted no session, which is the entire point: a '
                . 'credential id is not a secret, so honouring one here would turn every stored key into a '
                . 'password anybody could replay');
            assertSame(1, $h->count('passkeys'), 'the credential row itself is untouched — the refusal is about '
                . 'verifying an assertion, not about the registration that this deployment can already store');
            assertTruthy(!str_contains($h->log->text(), 'pubkey-stage1'),
                'and the public key stays out of the log line, so the reason for refusing cannot be argued '
                    . 'from anything the service printed');
        }),

    caseFor('Stage 1.6', 'the emailed code proves the mailbox, once',
        static function (Harness $h): void {
            $service = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);
            $out = $service->createSystemAccount(baseInput(), BASE_TOKEN);
            $userId = (int) $out['user']['id'];

            $pending = $h->otpRow($userId, 'verify_email');
            assertTruthy($pending !== null, 'a confirmation code is open');
            assertSame('email', (string) $pending['channel'], 'on the mailbox, not the number');
            assertTruthy(!str_contains((string) $pending['code_hash'], $h->mailer->lastCode()),
                'stored as a keyed digest rather than the digits');

            $code = $h->mailer->lastCode();
            $mistake = $h->expectHttp(
                static fn (): array => $service->confirmVerification(baseEmail(), $h->wrongCode($code), 'stage1-agent', 'account.accofinder.test'),
                400,
                'invalid_code',
            );
            assertContains($mistake->getMessage(), 'wrong or has expired', 'a wrong code is the neutral answer');
            assertSame(1, (int) $h->otpRow($userId, 'verify_email')['attempts'], 'and it was charged');
            assertSame(false, (bool) $h->userRow($userId)['is_verified'], 'while the account stays pending');

            $shape = $h->expectHttp(
                static fn (): array => $service->confirmVerification(baseEmail(), 'not-a-code', '', ''),
                422,
                'validation_failed',
            );
            assertKeys($shape->details()['fields'] ?? [], ['code'], 'a non-numeric entry is a field error, not a guess');

            $confirmed = $service->confirmVerification(baseEmail(), $code, 'stage1-agent', 'account.accofinder.test');
            assertSame(true, (bool) $confirmed['ok'], 'the right code verifies');
            assertSame('verify_email', (string) $confirmed['verified_via'], 'and says which channel did it');
            assertSame(true, (bool) $h->userRow($userId)['is_verified'], 'the flag moved');
            assertTruthy(!is_null($h->userRow($userId)['email_verified_at']), 'with its timestamp, in the same write');
            assertSame(true, (bool) ($confirmed['challenge_required'] ?? false),
                'and the second factor is still asked of the account that has one');

            $replay = $h->expectHttp(
                static fn (): array => $service->confirmVerification(baseEmail(), $code, '', ''),
                400,
                'invalid_code',
            );
            assertContains($replay->getMessage(), 'wrong or has expired',
                'the same code, spent, answers exactly as a wrong one would — no "already verified" tell');
        }),

    caseFor('Stage 1.7', 'a recovery code opens the door once, and a rotated sheet closes the old one',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            $sheet = $h->db->fetchAll('SELECT kit_id, status, code_hash FROM account.recovery_code ORDER BY id');
            assertSame(10, count($sheet), 'the printed sheet is ten rows in the table');
            assertSame(10, count(array_filter($sheet, static fn (array $row): bool => $row['status'] === 'valid')),
                'none of them spent, on a kit that has never been used');
            assertSame(1, count(array_unique(array_column($sheet, 'kit_id'))), 'and all ten came from one kit');
            assertSame(10, count(array_unique(array_column($sheet, 'code_hash'))),
                'with ten distinct digests, so the sheet is ten ways in rather than one way ten times');
            // The raw values exist only in the payload the mint returned, so this case works from a mint rather
            // than trying to read them back — which is the property under test, not an obstacle to it.

            // Regenerate nothing: spend a code that was minted for THIS account by re-running the mint through
            // the service, which is also what rotation does, so the case exercises that path too.
            $fresh = $service->mintRecoveryKit($userId);
            assertSame(10, count($fresh['codes']), 'a fresh sheet mints ten codes');
            assertSame(10, $fresh['voided'], 'and retires the ten it replaces, in one statement');
            assertSame(10, (int) $h->fetchOne("SELECT count(*)::int AS n FROM account.recovery_code WHERE status = 'valid'")['n'],
                'so exactly one sheet is live at any moment');

            $answer = $service->verifyMfaChallenge(
                $service->userById($userId),
                AuthService::formatRecoveryCode($fresh['codes'][0]),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($answer['token']), 'the formatted code opens the sign-in');
            assertSame(9, (int) $answer['recovery']['codes_left'], 'and the count moves');
            assertSame(true, (bool) $h->fetchOne(
                "SELECT status = 'used' AS spent FROM account.recovery_code WHERE code_hash = :h",
                ['h' => RecoveryCodeRepository::digest($fresh['codes'][0])],
            )['spent'], 'the row is marked used rather than deleted, so the audit trail can count it');

            $twice = $h->expectHttp(
                static fn (): array => $service->verifyMfaChallenge($service->userById($userId), $fresh['codes'][0], '', '', ''),
                400,
                'invalid_mfa_code',
            );
            assertContains($twice->getMessage(), 'wrong or has expired', 'spent, it answers as a wrong code does');

            $unknown = $h->expectHttp(
                static fn (): array => $service->verifyMfaChallenge($service->userById($userId), '0000000000000000', '', '', ''),
                400,
                'invalid_mfa_code',
            );
            assertSame($twice->getMessage(), $unknown->getMessage(),
                'a well-formed code that is nobody\'s gets the same words as one that was spent, so a stolen '
                    . 'sheet cannot be walked to find the square that still works');

            // The door an operator uses when a sheet is lost: rotate, and the codes on the printed page —
            // including the ones never spent — stop opening anything.
            $h->sql('DELETE FROM account.auth_throttle');
            $rotated = $service->rotateRecoveryKit(BASE_TOKEN);
            assertSame(10, count($rotated['codes']), 'the new sheet has ten codes on it');
            assertSame(9, $rotated['voided'], 'and the nine still-live ones it replaces are voided — the tenth was '
                . 'spent a moment ago and is already accounted for');
            assertSame(3, count(array_unique(array_column(
                $h->db->fetchAll('SELECT kit_id FROM account.recovery_code'), 'kit_id',
            ))), 'so the table now holds three sheets: the bootstrapped one, the rotation the spend came from, and this one');
            assertSame(10, (int) $h->fetchOne("SELECT count(*)::int AS n FROM account.recovery_code WHERE status = 'valid'")['n'],
                'while only the new ten are usable');
            assertTruthy($rotated['kit_id'] !== $fresh['kit_id'], 'a rotation is a new sheet, named as one');

            $dead = $h->expectHttp(
                static fn (): array => $service->verifyMfaChallenge($service->userById($userId), $fresh['codes'][1], '', '', ''),
                400,
                'invalid_mfa_code',
            );
            assertContains($dead->getMessage(), 'wrong or has expired',
                'and a code that was live a moment ago but never spent answers as a wrong one: a lost sheet is a '
                    . 'closed door rather than a pile of maybe-keys');
            $alive = $service->verifyMfaChallenge(
                $service->userById($userId),
                AuthService::formatRecoveryCode($rotated['codes'][0]),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($alive['token']), 'while the sheet that was printed last opens the account');
            assertSame(9, (int) $alive['recovery']['codes_left'], 'counted from the new kit, not the old one');

            $h->sql('DELETE FROM account.auth_throttle');
            $storm = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN, 'CF_RECOVERY_MAX_ATTEMPTS' => '2']);
            $base = $storm->userById($userId);
            $h->expectHttp(static fn (): array => $storm->verifyMfaChallenge($base, '1111111111111111', '', '', ''), 400, 'invalid_mfa_code');
            $locked = $h->expectHttp(
                static fn (): array => $storm->verifyMfaChallenge($base, '2222222222222222', '', '', ''),
                429,
                'too_many_attempts',
            );
            assertTruthy((int) ($locked->details()['retry_after'] ?? 0) > 0,
                'the guesses are charged to a counter with a clock, so a drawer is not a brute-force budget');
            assertTruthy(!str_contains($h->log->text(), '1111111111111111'), 'and no attempted code is written to the log');
        }),

    caseFor('Stage 1.8', 'the platform account cannot be deleted — by the service, by SQL, or by a cascade',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $userId = $fixture['user_id'];

            // Give the row a live session too, so the delete is attempted against a table with something to lose
            // and the cascade has a second shape to fail on.
            $answered = $fixture['service']->verifyMfaChallenge(
                $fixture['service']->userById($userId),
                $h->mailer->lastCode(),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($answered['token']), 'fixture: the account is signed in');
            assertSame(1, $h->count('sessions'), 'with one live session row to cascade from');

            assertSame('42501', sqlState($h, 'DELETE FROM account.users WHERE is_system'),
                'the trigger answers the statement an operator would type');
            assertSame('42501', sqlState($h, 'DELETE FROM account.users WHERE id = :id', ['id' => $userId]),
                'and the same answer whichever way the row is named');
            assertTruthy(!is_null(systemRow($h)), 'the row is still there');

            // Child rows are the second way a "protected" account dies: every FK on account.users is
            // ON DELETE CASCADE, so a DELETE that reached the row would take the profile, the whole kit and
            // every session with it. Asserting the children survive is asserting the trigger fired first.
            assertSame(1, (int) $h->fetchOne(
                'SELECT count(*)::int AS n FROM account.profiles WHERE user_id = :id', ['id' => $userId],
            )['n'], 'the profile row is present — that is the cascade the delete was aiming at');
            assertSame(10, (int) $h->fetchOne(
                'SELECT count(*)::int AS n FROM account.recovery_code WHERE user_id = :id', ['id' => $userId],
            )['n'], 'the printed sheet is intact');
            assertSame(1, $h->count('sessions'), 'and nothing was cascaded, because nothing was deleted');

            // The control that makes the assertion above mean something: an ordinary account is deletable.
            $clerk = $h->service()->createInvitedUser([
                'email' => 'clerk-stage1-8@accofinder.invalid',
                'full_name' => 'Clerk Eight',
                'password' => 'Clerk-Password-99',
                'role' => 'manager',
            ]);
            assertSame(1, $h->sql(
                'DELETE FROM account.users WHERE id = :id',
                ['id' => (int) $clerk['user']['id']],
            ), 'while an ordinary employee row deletes with no complaint');

            $kit = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN])->rotateRecoveryKit(BASE_TOKEN);
            assertSame(10, count($kit['codes']), 'the kit survives the attempt to remove its owner');
        }),

    caseFor('Stage 1.9', 'the platform account cannot be demoted, by an admin action or by an UPDATE',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            $refused = $h->expectHttp(
                static fn (): array => $service->adminSetRole($userId, 'seeker', 1),
                403,
                'protected_account',
            );
            assertContains($refused->getMessage(), 'cannot be demoted', 'the answer names the action and the account');
            assertContains($refused->getMessage(), 'database', 'and says where the rule lives, so nobody hunts for a setting');
            assertSame('admin', (string) systemRow($h)['role'], 'the role did not move');

            assertSame('42501', sqlState($h, 'UPDATE account.users SET role = :role WHERE is_system', ['role' => 'seeker']),
                'and the same refusal reaches a psql session that never loaded a line of PHP');
            assertSame('admin', (string) systemRow($h)['role'], 'still admin');

            // Granting is not the problem; losing the account is. A promotion of an ordinary row is its own case
            // (Stage 1.16), and setting the same word again is a no-op rather than a locked door.
            $service->adminSetRole($userId, 'admin', 1);
            assertSame('admin', (string) systemRow($h)['role'], 'a no-op write is allowed, because nothing changed');
        }),

    caseFor('Stage 1.10', 'the platform account cannot be suspended, and it can still sign in afterwards',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            $refused = $h->expectHttp(
                static fn (): array => $service->adminSetSuspended($userId, true, 1),
                403,
                'protected_account',
            );
            assertContains($refused->getMessage(), 'cannot be suspended', 'the admin action says what it refused');
            assertSame(0, $h->count('sessions'),
                'and it refused before writing, so it did not even drop the sessions a suspension would take');

            assertSame('42501', sqlState($h, 'UPDATE account.users SET is_suspended = true WHERE is_system'),
                'the raw write gets the same answer');
            assertSame(false, (bool) systemRow($h)['is_suspended'], 'the flag did not move');
            assertSame('ACTIVE', (string) systemRow($h)['status'],
                'and neither did the generated status, which is the column the desks actually read');

            $held = $service->login(baseEmail(), 'Platform-Base-2026-key', 'stage1-agent', 'account.accofinder.test', '127.0.0.1');
            assertSame(true, (bool) $held['challenge_required'], 'the account is still usable, factor and all');

            // Un-verifying is refused for the same reason it would be a lockout rather than a change: with
            // CF_REQUIRE_VERIFIED_LOGIN on, an unverified base account cannot sign in at all.
            $unverify = $h->expectHttp(
                static fn (): array => $service->adminSetVerified($userId, false, 1),
                403,
                'protected_account',
            );
            assertContains($unverify->getMessage(), 'un-verified', 'and the refusal is specific about which write it was');
            $service->adminSetVerified($userId, true, 1);
            assertSame(true, (bool) systemRow($h)['is_verified'], 'granting verification remains possible, as §3 requires');
        }),

    caseFor('Stage 1.11', 'the platform flag cannot be removed, and it cannot be given away',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $userId = $fixture['user_id'];

            assertSame('42501', sqlState($h, 'UPDATE account.users SET is_system = false WHERE is_system'),
                'stripping the status from the base row is refused — that is §3\'s "no mechanism that can remove '
                    . 'its protected status", enforced where no application bug can reach it');
            assertTruthy(systemRow($h) !== null, 'so the row is still the platform account');

            $clerk = $h->service()->createInvitedUser([
                'email' => 'clerk-stage1-11@accofinder.invalid',
                'full_name' => 'Clerk Eleven',
                'password' => 'Clerk-Password-99',
                'role' => 'manager',
            ]);
            $clerkId = (int) $clerk['user']['id'];

            assertSame('23505', sqlState($h, 'UPDATE account.users SET is_system = true WHERE id = :id', ['id' => $clerkId]),
                'and promoting an ordinary row is refused with the same message the unique index gives, so the two '
                    . 'paths cannot be told apart by whoever is guessing at them');
            assertSame(false, (bool) $h->fetchOne('SELECT is_system FROM account.users WHERE id = :id', ['id' => $clerkId])['is_system'],
                'the clerk is still a clerk');

            // The application-level route to the same write: the repository names is_system on exactly one
            // statement, an INSERT, and the index is what answers a second one.
            $duplicate = $h->expectHttp(
                static fn (): array => (new UserRepository($h->db))->create([
                    'email' => 'second-base@accofinder.invalid',
                    'phone' => null,
                    'password_hash' => '$argon2id$v=19$m=1024,t=1,p=1$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    'full_name' => 'Would-be second',
                    'role' => 'admin',
                    'is_verified' => true,
                    'is_system' => true,
                ]),
                410,
                'already_bootstrapped',
            );
            assertContains($duplicate->getMessage(), 'already been created', 'a direct repository call gets the same answer as the endpoint');
            assertSame(1, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.users WHERE is_system')['n'],
                'one platform row, however the write was attempted');
        }),

    caseFor('Stage 1.12', 'its email and password can be updated, controlled and in order',
        static function (Harness $h): void {
            // The raised resend budget is about the fixture, not about the rule. This case signs the account in
            // four times — the bootstrap confirmation, before the password change, after it, and after the
            // address change — because "the account still works" has to be measured at each step rather than
            // assumed. CF_OTP_MAX_PER_WINDOW=3 is a policy about a person hammering the resend button, and it is
            // proved by its own case (§13.x); letting it decide the outcome here would mean this case fails for
            // the wrong reason. Everything else about the service is left exactly as shipped.
            $fixture = bootstrappedAndConfirmed($h, ['CF_OTP_MAX_PER_WINDOW' => '12']);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            // A live session first. Both of the controlled updates claim they sign the account out everywhere,
            // and that claim is worth nothing against an account that was never signed in.
            $signedIn = $service->verifyMfaChallenge(
                $service->userById($userId),
                $h->mailer->lastCode(),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            $firstToken = (string) $signedIn['token'];
            assertSame(1, $h->count('sessions'), 'fixture: the account is signed in on one device');

            // Password, through the member-facing reset door: §3 asks for controlled updates, and the existing
            // reset path is the controlled one — single-use link, digest replaced, sessions revoked.
            $service->forgotPassword(baseEmail(), '127.0.0.1');
            $token = resetToken($h->mailer->last()['body']);
            $rotated = $service->resetPassword([
                'token' => $token,
                'password' => 'Rotated-Base-2026-key',
                'password_confirm' => 'Rotated-Base-2026-key',
            ]);
            assertSame(true, (bool) $rotated['ok'], 'the password changed');
            assertSame(1, (int) $rotated['sessions_revoked'], 'and the one device was signed out by the change');
            assertTruthy(str_starts_with((string) $h->userRow($userId)['password_hash'], '$argon2id$'),
                'under the same scheme as the bootstrap, not a weaker one');
            assertTruthy($service->authenticate($firstToken) === null, 'the old cookie validates against nothing');
            $h->expectHttp(
                static fn (): array => $service->login(baseEmail(), 'Platform-Base-2026-key', '', 'account.accofinder.test', '127.0.0.1'),
                401,
                'invalid_credentials',
            );
            assertTruthy(password_verify('Rotated-Base-2026-key', (string) $h->userRow($userId)['password_hash']),
                'and the new one is what the stored digest answers to');

            // Signed back in under the new password, so the address change below has something to revoke as well,
            // and so "the account still works" is measured rather than assumed.
            $again = $service->login(baseEmail(), 'Rotated-Base-2026-key', 'stage1-agent', 'account.accofinder.test', '127.0.0.1');
            $secondSignIn = $service->verifyMfaChallengeByHandle(
                (string) $again['mfa']['challenge'],
                $h->mailer->lastCode(),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            $secondToken = (string) $secondSignIn['token'];
            assertSame(1, $h->count('sessions'), 're-signed-in under the rotated password: one live session again');

            // Email: needs the second secret, because the address is where the second factor goes.
            $unauthorised = $h->expectHttp(
                static fn (): array => $service->adminSetEmail($userId, 'hijacked@accofinder.invalid', 1, ''),
                403,
                'bootstrap_token_missing',
            );
            assertContains($unauthorised->getMessage(), 'X-Ops-Bootstrap-Token',
                'and the refusal says which credential was missing rather than that something was wrong');
            assertSame(baseEmail(), strtolower((string) systemRow($h)['email']), 'nothing moved');
            assertSame(1, $h->count('sessions'), 'and nothing was signed out by a refusal — the write did not start');

            $fixtureLike = $h->expectHttp(
                static fn (): array => $service->adminSetEmail($userId, 'somebody@accofinder.test', 1, BASE_TOKEN),
                422,
                'validation_failed',
            );
            assertContains($fixtureLike->fields()['email'] ?? '', 'test fixture',
                'the reserved fixture domain is refused by name: the permanent account must not be pointed at a '
                    . 'mailbox nobody can open, and it cannot be repaired by deleting the row');
            assertSame(baseEmail(), strtolower((string) systemRow($h)['email']), 'and that refusal wrote nothing either');

            $before = $h->mailer->count();
            $moved = $service->adminSetEmail($userId, 'ops-new-base@accofinder.invalid', 1, BASE_TOKEN);
            assertSame('ops-new-base@accofinder.invalid', strtolower((string) $moved->email), 'the address moved');
            assertSame(false, (bool) $moved->isVerified,
                'verification went with it — the flag is a statement about this mailbox and nobody has proved it');
            assertTruthy(is_null($h->userRow($userId)['email_verified_at']), 'and its timestamp cleared in the same write');
            assertSame(0, $h->count('sessions'), 'every live session ended, because the recovery channel changed');
            assertTruthy($service->authenticate($secondToken) === null, 'including the one that was thirty seconds old');
            assertSame(true, (bool) systemRow($h)['is_system'],
                'and the row is still the platform account: an address change moved it, it did not replace it');

            $afterMove = array_slice($h->mailer->sent, $before);
            assertSame(1, count($afterMove), 'exactly one message for the move: the code that proves the new mailbox');
            assertSame('ops-new-base@accofinder.invalid', (string) $afterMove[0]['to'], 'sent to the new address');
            assertTruthy(!str_contains((string) json_encode($afterMove), baseEmail()),
                'and the address that just lost the account is told nothing about what it used to be — the leak an '
                    . 'email change usually is, closed by sending the old mailbox nothing at all');
            assertSame(10, (int) $h->fetchOne("SELECT count(*)::int AS n FROM account.recovery_code WHERE status = 'valid'")['n'],
                'the printed sheet still opens it: codes are keyed to the id, not to the mailbox');

            $reproved = $service->confirmVerification('ops-new-base@accofinder.invalid', $h->mailer->lastCode(), 'stage1-agent', 'account.accofinder.test');
            assertSame(true, (bool) $reproved['ok'], 'the new mailbox proves itself with the code it was sent');
            assertSame(true, (bool) systemRow($h)['is_verified'], 'and only then is the account verified again');

            $held = $service->login('ops-new-base@accofinder.invalid', 'Rotated-Base-2026-key', 'stage1-agent', 'account.accofinder.test', '127.0.0.1');
            assertSame(true, (bool) $held['challenge_required'],
                'both updates together leave a working account: new address, new password, factor still asked');
            $h->expectHttp(
                static fn (): array => $service->login(baseEmail(), 'Rotated-Base-2026-key', '', 'account.accofinder.test', '127.0.0.1'),
                401,
                'invalid_credentials',
            );
            assertSame(1, $h->count('users'), 'still exactly one row in the identity table');
        }),

    caseFor('Stage 1.13', 'ordinary employees are created, suspended and deleted by the same console',
        static function (Harness $h): void {
            // A *confirmed* bootstrap, and the case had to change when the guard did. Under the earlier count a
            // desk could suspend the only administrator able to pass the login door, as long as an unconfirmed
            // platform row existed somewhere to be counted; now the row joins the count when its mailbox has been
            // proved, which is what a finished bootstrap looks like (docs/ops-stage-1-base-account.md §6) and what
            // this case's "same console" claim is really about. Stage 1.17 holds the unconfirmed half.
            $fixture = bootstrappedAndConfirmed($h);
            $service = $fixture['service'];

            $controller = $h->internals();
            $server = $_SERVER;
            $_SERVER['HTTP_X_INTERNAL_TOKEN'] = $h->config()->string('CF_INTERNAL_SECRET', '');
            try {
                $answer = $controller->createUser(postRequest('/api/internal/users', [
                    'email' => 'desk-13@accofinder.invalid',
                    'full_name' => 'Desk Thirteen',
                    'password' => 'Desk-Password-99',
                    'role' => 'manager',
                ]));
            } finally {
                $_SERVER = $server;
            }
            assertSame(201, $answer->status(), 'the §4 door still creates staff');
            $created = json_decode((string) $answer->body(), true);
            assertSame(false, (bool) $created['user']['is_system'], 'and what it creates is ordinary');

            $clerkId = (int) $created['user']['id'];
            $service->adminSetRole($clerkId, 'admin', 1);
            assertSame('admin', (string) $h->fetchOne('SELECT role FROM account.users WHERE id = :id', ['id' => $clerkId])['role'],
                'promoting a colleague to administrator is an ordinary admin action');

            $suspended = $service->adminSetSuspended($clerkId, true, 1);
            assertSame('SUSPENDED', $suspended->status(), 'and suspending one works');
            assertSame('42501', sqlState($h, 'UPDATE account.users SET role = :role WHERE is_system', ['role' => 'seeker']),
                'while the platform row still refuses the same statement');
            assertSame(1, $h->sql('DELETE FROM account.users WHERE id = :id', ['id' => $clerkId]),
                'and an employee row deletes when the console asks');
            assertSame(1, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.users WHERE is_system')['n'],
                'the platform account is the only one left, and it was never in scope');
        }),

    caseFor('Stage 1.14', 'a staff permission set is assigned and revoked without waiting for a cache',
        static function (Harness $h): void {
            $fixture = bootstrappedAndConfirmed($h);
            $clerk = $h->service()->createInvitedUser([
                'email' => 'clerk-stage1-14@accofinder.invalid',
                'full_name' => 'Clerk Fourteen',
                'password' => 'Clerk-Password-99',
                'role' => 'manager',
            ]);
            $clerkId = (int) $clerk['user']['id'];

            // wipe() truncates the account schema only, so the console's own table is emptied by the case that
            // writes it. Saying so here is better than discovering it as an order-dependent failure later.
            $h->sql('DELETE FROM ops.staff_account');
            $h->sql(
                "INSERT INTO ops.staff_account (user_id, full_name, work_email, title, department, role_bundle, permissions, status)
                 VALUES (:id, 'Clerk Fourteen', 'clerk-stage1-14@accofinder.invalid', 'Support', 'Ops', 'support',
                         ARRAY['users:read','approvals:read'], 'active')",
                ['id' => $clerkId],
            );
            // Compared inside Postgres: a TEXT[] arrives over PDO as the literal `{users:read,approvals:read}`,
            // so a PHP array comparison would be testing this file's parser rather than the column.
            $granted = $h->fetchOne(
                "SELECT (permissions = ARRAY['users:read','approvals:read']) AS exact,
                        (role_bundle = 'support') AS bundle,
                        (status = 'active') AS live
                   FROM ops.staff_account WHERE user_id = :id",
                ['id' => $clerkId],
            );
            assertTruthy($granted !== null, 'the person is on the register');
            assertSame(true, (bool) $granted['exact'], 'the tokens read back exactly as assigned');
            assertSame(true, (bool) $granted['bundle'], 'beside the bundle they were hired under');
            assertSame(true, (bool) $granted['live'], 'and marked active rather than invited');
            assertSame($fixture['user_id'], (int) systemRow($h)['id'],
                'and granting a desk to an employee left the platform account alone — permissions and existence are '
                    . 'two different tables, which is the whole point of keeping them apart');

            $h->sql("UPDATE ops.staff_account SET permissions = '{}'::text[] WHERE user_id = :id", ['id' => $clerkId]);
            assertSame(true, (bool) $h->fetchOne(
                "SELECT (permissions = '{}'::text[]) AS empty FROM ops.staff_account WHERE user_id = :id",
                ['id' => $clerkId],
            )['empty'],
                'and revocation is one write to one row that the next read sees: the authority lives in the ops '
                    . 'schema rather than inside the identity payload, precisely so it does not have to wait out the '
                    . '60-second identity cache every desk keeps');

            assertSame('23514', sqlState($h,
                "INSERT INTO ops.staff_account (user_id, full_name, work_email, role_bundle)
                 VALUES (:id, 'Owner Wanna-be', 'owner-14@accofinder.invalid', 'owner')",
                ['id' => $clerkId]),
                'there is no owner bundle to grant: `owner` is refused by the CHECK, so no grant write can '
                    . 'promote an employee into the permanent account by way of the staff register');
            assertSame('23514', sqlState($h, "UPDATE ops.staff_account SET role_bundle = 'owner' WHERE user_id = :id", ['id' => $clerkId]),
                'and the same check closes the edit path, not just the insert: the word never existed, so there is '
                    . 'nothing to promote anybody to');

            // A second clerk, so the only constraint a duplicated mailbox can trip is the mailbox one:
            // staff_account's UNIQUE(user_id) answers 23505 too, and reusing the first clerk would have proven
            // nothing about the partial index at all.
            $other = $h->service()->createInvitedUser([
                'email' => 'clerk-stage1-14b@accofinder.invalid',
                'full_name' => 'Clerk Fourteen B',
                'password' => 'Clerk-Password-99',
                'role' => 'manager',
            ]);
            $duplicate = sqlFailure($h,
                "INSERT INTO ops.staff_account (user_id, full_name, work_email, role_bundle, status)
                 VALUES (:id, 'Duplicate Mailbox', 'CLERK-STAGE1-14@ACCOFINDER.INVALID', 'support', 'active')",
                ['id' => (int) $other['user']['id']],
            );
            assertSame('23505', $duplicate['state'],
                'two live staff may not share a work mailbox, and the guard folds case the way the identity table does');
            assertContains($duplicate['message'], 'staff_account_work_email_live',
                'by name, on the index that was meant — not on the one id constraint that would have said the same word');

            // An ended person frees the mailbox for their replacement, which is why the index is partial.
            $h->sql("UPDATE ops.staff_account SET status = 'ended', end_date = CURRENT_DATE WHERE user_id = :id", ['id' => $clerkId]);
            assertSame('', sqlFailure($h,
                "INSERT INTO ops.staff_account (user_id, full_name, work_email, role_bundle, status)
                 VALUES (:id, 'The Replacement', 'clerk-stage1-14@accofinder.invalid', 'support', 'invited')",
                ['id' => (int) $other['user']['id']],
            )['state'],
                'and the register keeps the departed row rather than deleting it, because the audit history still '
                    . 'has to be able to name who granted what');

            assertSame(3, $h->count('users'), 'base account, two clerks: the platform row is one of three and '
                . 'distinguished from them by a column no grant write can touch');
            assertSame(1, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.users WHERE is_system')['n'],
                'exactly one of them is the platform account');
        }),

    caseFor('Stage 1.15', 'the rollback file runs, and an undone transaction leaves the protection intact',
        static function (Harness $h): void {
            $migration = (string) file_get_contents(dirname(__DIR__, 3) . '/db/migrations/2026-12-20-base-account.sql');
            $rollback = (string) file_get_contents(dirname(__DIR__, 3) . '/db/migrations/2026-12-20-base-account.rollback.sql');
            assertTruthy($migration !== '' && $rollback !== '', 'both files are readable from the repository root');

            // A protected row has to exist for any of this to mean anything: the rollback's promise is that it
            // reverts the *mechanism* and leaves the account alone, and there is nothing to check that against
            // on an estate that was never bootstrapped.
            $base = bootstrapBase($h);
            $baseId = (int) $base['user']['id'];

            // An ordinary row as well, and it earns its place at the very end of this case. The last assertion is
            // that the *promotion* refusal still fires once the rollback has been undone; on an estate whose only
            // account is the protected one, `WHERE NOT is_system` matches zero rows and the UPDATE reports
            // success — a green line that proved nothing (measured on the 2026-12-20 run: state "", not 23505).
            $ordinary = $h->service()->createInvitedUser([
                'email' => 'desk-15@accofinder.invalid',
                'full_name' => 'Desk Fifteen',
                'password' => 'Desk-Password-99',
                'role' => 'manager',
            ]);
            $ordinaryId = (int) $ordinary['user']['id'];

            // Every object the migration creates has to appear in the rollback, or the revert leaves a half
            // schema behind — which is worse than either state, because the next apply would find it. Derived
            // from the file rather than listed here, so an object added to the migration without a revert line
            // fails this case instead of joining the list quietly. Comment lines are dropped first: the header
            // prose names objects too, and matching it would be matching an essay.
            $body = implode("\n", array_filter(
                preg_split('/\R/', $migration) ?: [],
                static fn (string $line): bool => !str_starts_with(trim($line), '--'),
            ));
            $created = [];
            preg_match_all('/CREATE TABLE IF NOT EXISTS ([\w.]+)/i', $body, $tables);
            preg_match_all('/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/i', $body, $indexes);
            preg_match_all('/CREATE OR REPLACE FUNCTION ([\w.]+)/i', $body, $functions);
            preg_match_all('/CREATE TRIGGER (\w+)/i', $body, $triggers);
            preg_match_all('/ADD COLUMN IF NOT EXISTS (\w+)/i', $body, $columns);
            $created = array_merge($tables[1], $indexes[1], $functions[1], $triggers[1], $columns[1]);
            assertTruthy(count($created) >= 9, 'the migration names at least the nine objects the design has: found ' . implode(', ', $created));
            foreach ($created as $object) {
                assertContains($rollback, $object, 'the rollback names ' . $object);
            }
            assertTruthy(!str_contains(strtolower($rollback), 'delete from account.users'),
                'and it never deletes the base row: reverting the protection must not destroy the account, which '
                    . 'is the one thing this whole design is built to prevent');

            // The real proof, and it is safe because Postgres DDL is transactional: run the rollback, look at
            // the catalog while it is applied, then ROLLBACK the transaction and the file has never happened.
            $h->sql('BEGIN');
            try {
                foreach (split_sql_statements($rollback) as $statement) {
                    $h->sql($statement);
                }

                assertSame(0, (int) $h->fetchOne(
                    "SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                       JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'account' AND c.relname = 'users'
                        AND t.tgname = 'account_users_protect_system' AND NOT t.tgisinternal",
                )['n'], 'the trigger is gone while the rollback is applied');
                assertSame(0, (int) $h->fetchOne(
                    "SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'account' AND indexname = 'users_one_system'",
                )['n'], 'with the unique index');
                assertSame(0, (int) $h->fetchOne(
                    "SELECT count(*)::int AS n FROM information_schema.columns
                      WHERE table_schema = 'account' AND table_name = 'users' AND column_name = 'is_system'",
                )['n'], 'and the column itself');
                assertSame(0, (int) $h->fetchOne(
                    "SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema IN ('account','ops') AND table_name IN ('recovery_code','staff_account')",
                )['n'], 'and both new tables — which is also the line that proves the rollback header\'s warning '
                    . 'that a reverted kit is unrecoverable from the database: the digests live in recovery_code, '
                    . 'and asking for rows there now would be asking for a table that is not in the catalog. '
                    . '(A count against it is not even possible: Postgres answers 42P01, so the catalog is the '
                    . 'only honest way to look at a dropped relation.)');
                assertSame(1, (int) $h->fetchOne(
                    "SELECT count(*)::int AS n FROM account.users WHERE id = :id AND role = 'admin'", ['id' => $baseId],
                )['n'],
                    'while the account itself is still there with its role word: reverting the protection costs '
                        . 'the guarantee, not the login, which is the difference between a rollback and an outage');
                assertSame(2, $h->count('users'), 'and no identity row was lost anywhere on the way — the base account '
                    . 'and the ordinary desk both survive a revert, which is the difference between losing the '
                    . 'protection and losing the estate');
            } finally {
                $h->sql('ROLLBACK');
            }

            assertSame(1, (int) $h->fetchOne(
                "SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'account' AND c.relname = 'users'
                    AND t.tgname = 'account_users_protect_system' AND NOT t.tgisinternal",
            )['n'], 'after ROLLBACK the trigger is back, so the case that follows this one still has a protected table');
            assertSame(true, (bool) systemRow($h)['is_system'], 'with the column, and the flag on the same row it was on');
            assertSame(10, (int) $h->fetchOne("SELECT count(*)::int AS n FROM account.recovery_code WHERE status = 'valid'")['n'],
                'and the sheet came back too, because nothing was ever committed');
            assertSame('42501', sqlState($h, 'DELETE FROM account.users WHERE is_system'),
                'and it still fires, which is the difference between "the object exists" and "the protection works"');
            assertSame('23505', sqlState($h, 'UPDATE account.users SET is_system = true WHERE id = :id', ['id' => $ordinaryId]),
                'and the promotion refusal came back with it, aimed at the ordinary row this case created for '
                    . 'exactly that purpose: the transaction that was undone is protected in both directions, just '
                    . 'like the one that was never undone');
            assertSame(false, (bool) $h->fetchOne('SELECT is_system FROM account.users WHERE id = :id', ['id' => $ordinaryId])['is_system'],
                'and the desk is still an ordinary account, so running and un-running the rollback left the ladder '
                    . 'on the floor rather than half-extended');
        }),

    caseFor('Stage 1.16', 'an administrator cannot promote themselves into the permanent account',
        static function (Harness $h): void {
            bootstrapBase($h);
            $admin = $h->service()->createInvitedUser([
                'email' => 'manager-16@accofinder.invalid',
                'full_name' => 'Ordinary Administrator',
                'password' => 'Ordinary-Admin-99',
                'role' => 'manager',
            ]);
            $adminId = (int) $admin['user']['id'];
            $h->service()->adminSetRole($adminId, 'admin', 1);

            // The service path first, and it is measured rather than asserted: the admin door is offered every
            // action a desk can ask for, so the way to prove none of them writes the flag is to ask for one and
            // watch the door say it has never heard of it. A promotion would have to be a verb, and there is no
            // verb — which is a stronger statement than the list being short.
            $controller = $h->internals(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);
            $headers = ['x-internal-token' => $h->config()->string('CF_INTERNAL_SECRET', '')];
            $door = static function (string $action, array $fields = []) use ($controller, $adminId, $headers): Response {
                return $controller->admin(
                    postRequest('/api/internal/admin/' . $adminId, array_merge(['action' => $action, 'admin_id' => 1], $fields), $headers)
                        ->withParams(['user_id' => (string) $adminId]),
                );
            };
            $messages = [];
            foreach (['set_system', 'promote', 'make_base', 'grant_owner'] as $action) {
                $unknown = $h->expectHttp(static fn (): Response => $door($action), 422, 'bad_action');
                // The opposite of the obvious claim, and the one worth having. A door that echoed the word back
                // ("set_system is not allowed") would be telling an attacker that the verb is real and merely
                // guarded; this one says it has never heard of it. So the assertion is that the name appears
                // *nowhere* in the reply: there is no promotion verb here to hide.
                assertTruthy(!str_contains($unknown->getMessage(), $action),
                    'the refusal for "' . $action . '" never repeats it, so it cannot confirm a verb exists: '
                        . $unknown->getMessage());
                $messages[] = $unknown->getMessage();
            }
            assertSame(1, count(array_unique($messages)),
                'and all four guesses get one identical sentence, which is what a closed vocabulary looks like from '
                    . 'outside: no oracle that separates a misspelling from a guarded action');
            $vocabulary = $h->expectHttp(static fn (): Response => $door(''), 422, 'bad_action');
            assertContains($vocabulary->getMessage(), 'suspend|unsuspend|set_role|set_verified|set_email',
                'and prints the whole list it does have: four identity writes and an address change, none of which '
                    . 'is a way to become the account nobody can remove');

            $service = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN]);
            $h->expectHttp(
                static fn (): array => $service->createSystemAccount(baseInput('ops-16b'), BASE_TOKEN),
                410,
                'already_bootstrapped',
            );

            // An administrator editing their own role is allowed up to `admin` and no further; the word `admin`
            // is what the legacy screens read, and the capability it used to imply is gone (#64).
            $service->adminSetRole($adminId, 'admin', 1);
            assertSame(false, (bool) $h->fetchOne('SELECT is_system FROM account.users WHERE id = :id', ['id' => $adminId])['is_system'],
                'self-administration stops at the role word, without touching the flag');

            // The SQL path, which is the one an operator with the owner login actually has.
            assertSame('23505', sqlState($h, 'UPDATE account.users SET is_system = true WHERE id = :id', ['id' => $adminId]),
                'turning an existing row into the platform account is refused, whatever role that row already holds');
            assertSame(false, (bool) $h->fetchOne('SELECT is_system FROM account.users WHERE id = :id', ['id' => $adminId])['is_system'],
                'so the ordinary administrator stayed one');

            // On an estate that has *not* been bootstrapped, the same door with one secret is a 403, not a mint.
            // That state cannot be reached by deleting the row — §3 is precisely that it cannot be deleted, by the
            // application or at a psql prompt — so the case reaches it the only way a deployment could have avoided
            // it: by taking the trigger off and putting it back. Doing it that way is also the sharpest proof in
            // this file that the guarantee lives in the trigger rather than in a privilege, because with the
            // trigger disabled the identical statement succeeds.
            $h->sql('ALTER TABLE account.users DISABLE TRIGGER account_users_protect_system');
            try {
                assertSame(1, $h->sql('DELETE FROM account.users WHERE is_system'),
                    'with the trigger off, the delete goes through: it was the trigger answering every time, and '
                        . 'not a permission, a column default or a rule in this file');
                assertSame(0, (int) $h->fetchOne('SELECT count(*)::int AS n FROM account.users WHERE is_system')['n'],
                    'so the estate is back to having no platform account, which is what the bootstrap is for');
                assertSame(0, $h->count('recovery_code'), 'and its sheet went with it, by the FK cascade');

                $oneSecret = $h->expectHttp(
                    static fn (): Response => $controller->bootstrapSystemAccount(postRequest(
                        '/api/internal/system-account',
                        baseInput('ops-16d'),
                        ['x-internal-token' => $headers['x-internal-token']],
                    )),
                    403,
                    'bootstrap_token_missing',
                );
                assertContains($oneSecret->getMessage(), 'X-Ops-Bootstrap-Token',
                    'so on a fresh estate too, a desk holding only its service credential cannot mint the '
                        . 'un-removable account: the second secret is what the bootstrap is, not a formality');
                assertSame(1, $h->count('users'), 'and nothing was created: the ordinary administrator is the only row left');

                $wrongSecret = $h->expectHttp(
                    static fn (): Response => $controller->bootstrapSystemAccount(postRequest(
                        '/api/internal/system-account',
                        baseInput('ops-16e'),
                        [
                            'x-internal-token' => $headers['x-internal-token'],
                            'x-ops-bootstrap-token' => 'not-the-token-at-all-not-the-token-at-all',
                        ],
                    )),
                    403,
                    'bad_bootstrap_token',
                );
                assertTruthy(!str_contains($wrongSecret->getMessage(), BASE_TOKEN),
                    'the refusal for a wrong secret does not print the right one, which is the difference between '
                        . 'a comparison and a hint');
                assertSame(1, $h->count('users'), 'and it minted nothing either');
            } finally {
                $h->sql('ALTER TABLE account.users ENABLE TRIGGER account_users_protect_system');
            }

            assertSame('23505', sqlState($h, 'UPDATE account.users SET is_system = true WHERE id = :id', ['id' => $adminId]),
                'with the trigger back on, promotion is refused again — the case ends in the state a deployment is in');
            assertSame(1, (int) $h->fetchOne(
                "SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'account' AND c.relname = 'users'
                    AND t.tgname = 'account_users_protect_system' AND t.tgenabled = 'O'",
            )['n'], 'enabled, not merely present, so the cases that follow are still protected');
        }),

    caseFor('Stage 1.17', 'the last live administrator cannot be locked out of the console',
        static function (Harness $h): void {
            $admin = $h->service()->createInvitedUser([
                'email' => 'manager-17@accofinder.invalid',
                'full_name' => 'Only Administrator',
                'password' => 'Ordinary-Admin-99',
                'role' => 'manager',
            ]);
            $adminId = (int) $admin['user']['id'];
            $service = $h->service();
            $users = new UserRepository($h->db);
            $service->adminSetRole($adminId, 'admin', 1);
            assertSame(1, $users->countAdmins(), 'one live admin, no platform account yet');

            $suspend = $h->expectHttp(
                static fn (): array => $service->adminSetSuspended($adminId, true, $adminId),
                403,
                'last_admin',
            );
            assertContains($suspend->getMessage(), 'only live administrator', 'the refusal says what would be lost');
            assertContains($suspend->getMessage(), 'bootstrap', 'and points at the fix that makes the guard stop binding');
            assertSame(false, (bool) $h->fetchOne('SELECT is_suspended FROM account.users WHERE id = :id', ['id' => $adminId])['is_suspended'],
                'and it refused before writing: the console still has its administrator');

            $demote = $h->expectHttp(
                static fn (): array => $service->adminSetRole($adminId, 'seeker', $adminId),
                403,
                'last_admin',
            );
            assertContains($demote->getMessage(), 'demoted', 'the demotion is refused for the same reason, and says which');
            assertSame('admin', (string) $h->fetchOne('SELECT role FROM account.users WHERE id = :id', ['id' => $adminId])['role'],
                'and the row is unchanged');

            // The documented escape hatch, pinned so it stays an escape hatch rather than rotting into the
            // default: a fixture host that wants to demote its single seeded admin can turn the guard off. It
            // changes this service's behaviour only — the database still refuses everything about the base row,
            // which is why turning this one off is a supportable thing to write in an app setting.
            $loose = $h->service(['CF_GUARD_LAST_ADMIN' => 'false']);
            $loose->adminSetRole($adminId, 'seeker', $adminId);
            assertSame('seeker', (string) $h->fetchOne('SELECT role FROM account.users WHERE id = :id', ['id' => $adminId])['role'],
                'with the switch off the demotion is allowed, which is exactly why the switch ships on');
            assertSame(0, $users->countAdmins(), 'and the estate is now one sign-in away from an unopenable console — the state the guard exists to prevent');
            $service->adminSetRole($adminId, 'admin', 1);
            assertSame(1, $users->countAdmins(), 'promoted again, so the rest of this case is about the guard binding');

            // A second administrator releases it, which is the property that makes the guard usable rather than
            // obstructive: the rule is "never leave zero", not "never touch an admin".
            $second = $h->service()->createInvitedUser([
                'email' => 'manager-17b@accofinder.invalid',
                'full_name' => 'Second Administrator',
                'password' => 'Second-Admin-99',
                'role' => 'manager',
            ]);
            $service->adminSetRole((int) $second['user']['id'], 'admin', 1);
            assertSame(2, $users->countAdmins(), 'two live admins now');
            assertSame('SUSPENDED', $service->adminSetSuspended($adminId, true, (int) $second['user']['id'])->status(),
                'and now the suspension goes through');

            // A bootstrapped base account is born PENDING_VERIFICATION — the mailbox has not been proved — and on
            // a deployment that requires verification before it hands out a session (the default, and what
            // production runs) that row cannot sign in. So the guard must keep binding until somebody opens the
            // mail. This is the hole the case found rather than the one it was written to look for: the count the
            // guard reads and the count the table holds are deliberately different numbers, and the second one is
            // printed here so the difference is visible instead of assumed.
            $service->adminSetSuspended($adminId, false, (int) $second['user']['id']);
            $base = bootstrapBase($h);
            $baseId = (int) $base['user']['id'];
            assertSame('PENDING_VERIFICATION', (string) systemRow($h)['status'], 'the fresh base account has not proved its mailbox');
            assertSame(3, $users->countAdmins(), 'three rows hold the admin word');
            assertSame(2, $users->countAdmins(true), 'but the guard counts two, because one of them cannot sign in');

            // Suspend one ordinary administrator: allowed, two are still usable. Suspend the *second*: refused,
            // because what would be left is a row that cannot pass the login door. That refusal is the whole
            // point of §3's "cannot be locked out", and it is exactly the write the naive count would have waved
            // through on the day the bootstrap ran.
            assertSame('SUSPENDED', $service->adminSetSuspended($adminId, true, (int) $second['user']['id'])->status(),
                'the first suspension is ordinary');
            $held = $h->expectHttp(
                static fn (): array => $service->adminSetSuspended((int) $second['user']['id'], true, $baseId),
                403,
                'last_admin',
            );
            assertContains($held->getMessage(), 'PENDING_VERIFICATION',
                'and the refusal names the state that is actually in the way, rather than telling an operator to '
                    . 'bootstrap an account this estate already has — the 410 they would get is the reason the '
                    . 'message had to change');
            assertContains($held->getMessage(), (string) $baseId, 'it even says which row to confirm');
            assertSame(false, (bool) $h->fetchOne('SELECT is_suspended FROM account.users WHERE id = :id', ['id' => $second['user']['id']])['is_suspended'],
                'so the console still has a sign-in-able administrator');

            // The way out is the step the bootstrap always asked for. Confirm the mailbox and the *same* write
            // that was refused a moment ago goes through — the door did not move, the count became true.
            $confirmed = $service->confirmVerification(
                (string) systemRow($h)['email'],
                $h->mailer->lastCode(),
                'stage1-agent',
                'account.accofinder.test',
            );
            assertSame(true, (bool) $confirmed['ok'], 'the base mailbox proves itself with its own code');
            assertSame('ACTIVE', (string) systemRow($h)['status'], 'and the row can sign in from now on');
            assertSame(2, $users->countAdmins(true), 'two usable administrators: the confirmed base row plus one ordinary');
            assertSame('SUSPENDED', $service->adminSetSuspended((int) $second['user']['id'], true, $baseId)->status(),
                'the refused write is accepted now, and that is the difference between a guard and a wall');
            assertSame(1, $users->countAdmins(true),
                'one live administrator left, and it is the platform account — the guard released because the '
                    . 'protected row can be used, not because it stopped looking');

            $h->expectHttp(
                static fn (): array => $service->adminSetSuspended($baseId, true, $adminId),
                403,
                'protected_account',
            );
            assertSame(false, (bool) $h->fetchOne('SELECT is_suspended FROM account.users WHERE id = :id', ['id' => $baseId])['is_suspended'],
                'and the account that made the guard unnecessary cannot be suspended by the console that no longer needs it');

            // The same write at the psql prompt, with the console down to its last administrator. §3's promise is
            // not a promise about this service, so the test cannot be either: whoever holds the owner login gets
            // the identical refusal, and the estate keeps an administrator it cannot lose.
            assertSame('42501', sqlState($h, 'UPDATE account.users SET is_suspended = true WHERE is_system'),
                '42501 for a raw suspend as well, so the final administrator cannot be locked out by somebody '
                    . 'with a database prompt and no application in the way');
            assertSame(1, $users->countAdmins(true), 'and the count this whole case turns on is unchanged by the attempt');
        }),

    caseFor('Stage 1.18', 'a bootstrap that dies halfway leaves no platform row at all',
        static function (Harness $h): void {
            /*
             * §4 of docs/ops-stage-1-base-account.md promises the creation is one unit, and this is the call that
             * needs the promise more than any other in the service. A platform row written without its factor and
             * its printed sheet is a lockout with a 410 on the front door: the endpoint refuses to run a second
             * time, the trigger refuses to delete the row, and §6 of the same document is honest that there is no
             * support path back in. So the four writes have to stand or fall together — and the case has to break
             * the last one to show that the first three fall with it.
             *
             * The fault goes on the *last* write, the kit mint, because that is the position that strands the
             * account; a failure on the first INSERT is harmless with or without a transaction.
             * RecoveryCodeRepository is final and the harness wires its collaborators positionally, so the way to
             * make that one INSERT fail without touching product code is to make the database refuse it — which is
             * also how the failure arrives in the field: a revoked grant, a lost connection, a tablespace that
             * filled up at three in the morning.
             */
            $inject = <<<'SQL'
CREATE OR REPLACE FUNCTION account.tests_reject_kit() RETURNS trigger LANGUAGE plpgsql AS $tag$
BEGIN
  RAISE EXCEPTION 'injected: recovery_code refused the insert';
END
$tag$
SQL;
            $withdrawn = [
                'DROP TRIGGER IF EXISTS tests_reject_kit_insert ON account.recovery_code',
                'DROP FUNCTION IF EXISTS account.tests_reject_kit()',
            ];

            try {
                $h->sql($inject);
                $h->sql('CREATE TRIGGER tests_reject_kit_insert BEFORE INSERT ON account.recovery_code'
                    . ' FOR EACH ROW EXECUTE FUNCTION account.tests_reject_kit()');

                $crash = null;
                try {
                    bootstrapBase($h);
                } catch (Throwable $error) {
                    $crash = $error;
                }

                assertTruthy($crash instanceof PDOException, 'the bootstrap died instead of returning, and on the driver rather'
                    . ' than on a validation rule: ' . ($crash === null ? 'nothing was thrown' : $crash::class));
                assertContains((string) ($crash?->getMessage() ?? ''), 'recovery_code refused the insert',
                    'it died on the injected fault, not on something else that happened to be in scope');
                assertSame('P0001', (string) ($crash->errorInfo[0] ?? ''),
                    'the SQLSTATE a RAISE EXCEPTION arrives with — deliberately not 42501 or 23505, so this case'
                        . ' cannot be satisfied by the base-account protection firing instead');

                assertSame(0, $h->count('users'), 'the row that was written first is not there either');
                assertSame(0, $h->count('profiles'), 'nor its profile row');
                assertSame(0, $h->count('user_mfa'), 'nor the factor that was enrolled several statements earlier');
                assertSame(0, $h->count('recovery_code'), 'and the table that refused wrote nothing, as it should');
                assertSame(0, $h->count('otp_codes'), 'no confirmation code exists for an account that does not');
                assertSame(0, $h->mailer->count(), 'and no mail left the service describing it — the code is queued after'
                    . ' the commit precisely so it cannot promise a mailbox for a row that was rolled back');
                assertTruthy(systemRow($h) === null, 'read the way the endpoint reads it the estate is unbootstrapped, so the'
                    . ' same call is available again rather than refused forever by its own 410');
                assertMissing($h->log->text(), 'platform account bootstrapped',
                    'the success line is not written for a call that failed, so a log read cannot report a bootstrap'
                        . ' the database does not have');

                // The fault withdrawn, the identical call goes through. Without this half the case would only have
                // proved that the fixture was broken.
                foreach ($withdrawn as $statement) {
                    $h->sql($statement);
                }

                $out = bootstrapBase($h);
                assertSame(1, $h->count('users'), 'same payload, same service, one platform row');
                assertSame(1, $h->count('user_mfa'), 'with its factor enrolled');
                assertSame(10, $h->count('recovery_code'), 'and the sheet that can now be printed');
                assertSame(1, $h->mailer->count(), 'and the confirmation mail belongs to the attempt that committed');
                assertSame(baseEmail(), strtolower((string) systemRow($h)['email']), 'at the address the request named');
                assertSame(true, (bool) ($out['ok'] ?? false), 'and the payload comes back whole');
            } finally {
                /*
                 * wipe() truncates the tables and does not drop objects, so a trigger left standing here would
                 * fire in every case that follows and blame the code under test for the fixture. Both statements
                 * are IF EXISTS, and their own failure is not worth a second complaint: if the drop did not
                 * happen, the next case fails loudly, which is the right place to discover it.
                 */
                foreach ($withdrawn as $statement) {
                    try {
                        $h->sql($statement);
                    } catch (Throwable) {
                        // already gone
                    }
                }
            }
        }),

    caseFor('Stage 1.19', 'a spent recovery code tells a human, and the telling cannot undo the spend',
        static function (Harness $h): void {
            /* §10 of docs/ops-stage-1-evidence.md recorded this as the gap Stage 1 left open: the spend wrote one
             * ERROR line inside the box and sent nothing, so the only way to learn the drawer key had been used was
             * to read a log after the night it mattered. A spend now sends mail. What this case proves is the shape
             * of that mail — who gets it, what it says, and above all what it must not contain: a message about a
             * spent credential that itself carried a credential would be the second copy of the sheet, in the one
             * mailbox an attacker who spent a code can already read.
             *
             * The count is measured as a delta rather than from zero, because the fixture has already mailed twice
             * (the confirmation, the factor's own code) and an absolute number here would be a fact about the
             * fixture rather than about this write.
             */
            $watch = 'watch@accofinder.invalid';
            $fixture = bootstrappedAndConfirmed($h, ['CF_RECOVERY_ALERT_EMAIL' => $watch]);
            $service = $fixture['service'];
            $userId = $fixture['user_id'];

            $before = $h->mailer->count();
            $fresh = $service->mintRecoveryKit($userId);
            assertSame($before, $h->mailer->count(),
                'minting a sheet mails nothing: the codes live in the response and in no message');

            $answer = $service->verifyMfaChallenge(
                $service->userById($userId),
                AuthService::formatRecoveryCode($fresh['codes'][0]),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($answer['token']), 'the sign-in opened');
            assertSame(9, (int) $answer['recovery']['codes_left'], 'nine left');

            $copies = array_slice($h->mailer->sent, $before);
            assertSame(2, count($copies), 'two copies: the account the code belongs to, and the watching mailbox');
            assertSame([baseEmail(), $watch], array_column($copies, 'to'),
                'in that order, and to different addresses — a notice that only ever reaches the account itself is '
                    . 'a control that goes quiet on the night the account mailbox is the thing in question');
            foreach ($copies as $mail) {
                assertContains((string) $mail['subject'], 'recovery code', 'the subject names what happened');
                assertContains((string) $mail['body'], '9 of 10 codes', 'the body carries the count, which is the '
                    . 'number that decides whether to rotate tonight');
                assertContains((string) $mail['body'], 'rotate', 'and the one action a stranger forces');
                assertSame('recovery_code_spent', (string) $mail['context']['purpose'], 'context is the spend');
                foreach ($fresh['codes'] as $raw) {
                    assertTruthy(!str_contains((string) $mail['body'], (string) $raw),
                        'no code from the sheet is in the body');
                    assertTruthy(!str_contains((string) $mail['body'], AuthService::formatRecoveryCode((string) $raw)),
                        'nor is any of it in the printed grouping a copy-paste would find');
                }
                assertTruthy(!str_contains((string) $mail['body'], BASE_TOKEN), 'nor the bootstrap token');
                assertTruthy(!str_contains((string) $mail['body'], (string) $answer['token']), 'nor the session token');
                assertTruthy(preg_match('#https?://#', (string) $mail['body']) !== 1,
                    'and it carries no link, because a mail about an account compromise is the most trusted '
                        . 'phishing subject there is');
            }
            assertSame(1, count(array_unique(array_column($copies, 'body'))),
                'both copies carry the same words: the alert mailbox is told which account, not given a different '
                    . 'message to interpret');

            // No alert configured is the state a fresh deployment ships in, and the answer must be one message and
            // not an error about an empty setting.
            $plain = $h->service(['CF_OPS_BOOTSTRAP_TOKEN' => BASE_TOKEN, 'CF_RECOVERY_ALERT_EMAIL' => '']);
            $quiet = $h->mailer->count();
            $second = $plain->mintRecoveryKit($userId);
            $again = $plain->verifyMfaChallenge(
                $plain->userById($userId),
                AuthService::formatRecoveryCode($second['codes'][0]),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($again['token']), 'the spend still opens the door');
            $oneself = array_slice($h->mailer->sent, $quiet);
            assertSame(1, count($oneself), 'with no alert mailbox, exactly one copy goes out');
            assertSame(baseEmail(), (string) $oneself[0]['to'], 'to the account, and nowhere else');
            assertSame(9, (int) $oneself[0]['context']['codes_left'],
                'nine again, not eight: a mint voids the outstanding sheet, so the count is always against the page in hand');

            // The failure rule, taken from the password-change notice: the write has already happened, so a bounce
            // costs a log line and nothing else.
            $h->mailer->failNext = true;
            $third = $plain->mintRecoveryKit($userId);
            $bounced = $plain->verifyMfaChallenge(
                $plain->userById($userId),
                AuthService::formatRecoveryCode($third['codes'][0]),
                'email',
                'stage1-agent',
                'account.accofinder.test',
            );
            assertTruthy(isset($bounced['token']), 'an undeliverable notice does not take the session back');
            assertSame(9, (int) $bounced['recovery']['codes_left'], 'and the code is still spent, against a fresh sheet');
            assertTruthy($h->fetchOne("SELECT status = 'used' AS spent FROM account.recovery_code WHERE code_hash = :h",
                ['h' => RecoveryCodeRepository::digest($third['codes'][0])])['spent'], 'the row is marked used');
            assertContains($h->log->text(), 'recovery-code notice undeliverable user_id=' . $userId,
                'the refusal is logged, with no address in the line');
            assertContains($h->log->text(), 'recovery code spent user_id=' . $userId,
                'beside the spend itself, so one log entry per event rather than one carrying both');
        }),
];

/**
 * Splits a migration or rollback file into the statements a caller would run, so a case can execute a file that
 * is checked into the repository rather than a copy retyped into the test. Comments and the file's own
 * BEGIN/COMMIT are dropped: the caller owns the transaction, because the point of most of these cases is to undo
 * what the file did.
 *
 * @return list<string>
 */
function split_sql_statements(string $sql): array
{
    $lines = [];
    foreach (preg_split('/\R/', $sql) ?: [] as $line) {
        if (str_starts_with(trim($line), '--')) {
            continue;
        }
        if (preg_match('/^\s*(BEGIN|COMMIT)\s*;\s*$/i', $line) === 1) {
            continue;
        }
        $lines[] = $line;
    }

    $statements = [];
    foreach (explode(';', implode("\n", $lines)) as $chunk) {
        $statement = trim($chunk);
        if ($statement !== '') {
            $statements[] = $statement;
        }
    }

    return $statements;
}

/**
 * §13.16 needs the two answers compared with nothing else in scope: the register payload of the
 * known account is not part of the comparison, so this narrows it to the one fact that is.
 */
function userIdOrNothing(array $out): int
{
    return (int) ($out['user_id'] ?? 0);
}

/** The https-ish reset href inside a mail body, so a case can prove the link exists without printing it. */
function linkInMail(string $body): string
{
    return preg_match('#https?://\S*reset\?token=[0-9a-f]{16,}#', $body, $m) === 1 ? $m[0] : '';
}

/**
 * A GET request built the way the kernel builds one, so a page case calls a controller with the same
 * object a browser would. Request's constructor is private on purpose, so the superglobals are set,
 * read, and put back exactly as they were — a case that leaked a cookie into $_COOKIE would hand the
 * next case in the run a session it never asked for.
 *
 * @param array<string, string> $query
 * @param array<string, string> $cookies
 */
function getPage(string $path, array $query = [], array $cookies = [], string $host = 'account.accofinder.test'): Request
{
    $server = $_SERVER;
    $get = $_GET;
    $cookieJar = $_COOKIE;

    $_GET = $query;
    $_COOKIE = $cookies;
    $_SERVER = array_merge($server, [
        'REQUEST_METHOD' => 'GET',
        'REQUEST_URI' => $path . ($query === [] ? '' : '?' . http_build_query($query)),
        'HTTP_HOST' => $host,
        'SERVER_NAME' => $host,
    ]);

    try {
        return Request::fromGlobals();
    } finally {
        $_SERVER = $server;
        $_GET = $get;
        $_COOKIE = $cookieJar;
    }
}

/**
 * A form POST built the same way: the kernel puts a urlencoded body in $_POST, which is what these
 * internal-route cases need, since php://input cannot be fed from inside the same process.
 *
 * @param array<string, mixed>        $fields
 * @param array<string, string>       $headers lower-cased header name => value
 */
function postRequest(string $path, array $fields, array $headers = [], string $host = 'account.accofinder.test'): Request
{
    $server = $_SERVER;
    $post = $_POST;

    $_POST = $fields;
    $_SERVER = array_merge($server, [
        'REQUEST_METHOD' => 'POST',
        'REQUEST_URI' => $path,
        'HTTP_HOST' => $host,
        'SERVER_NAME' => $host,
        'CONTENT_TYPE' => 'application/x-www-form-urlencoded',
    ]);
    foreach ($headers as $name => $value) {
        $_SERVER['HTTP_' . strtoupper(str_replace('-', '_', $name))] = $value;
    }

    try {
        return Request::fromGlobals();
    } finally {
        $_SERVER = $server;
        $_POST = $post;
    }
}

/**
 * A request built from its network shape alone: the peer the socket reports, plus whatever the hops
 * in front of it wrote. `getPage()` and `postRequest()` cannot express a peer address at all — they
 * inherit whatever the CLI process has — and every question ClientAddress answers is a question about
 * the pair of them. Same save-and-restore discipline: a leaked REMOTE_ADDR would silently change which
 * bucket the cases after this one are charged to.
 *
 * @param array<string, string> $headers lower-cased header name => value
 * @param array<string, mixed>  $fields
 */
function shapedRequest(string $peer, array $headers = [], array $fields = []): Request
{
    $server = $_SERVER;
    $post = $_POST;

    $_POST = $fields;
    $_SERVER = array_merge($server, [
        'REQUEST_METHOD' => 'POST',
        'REQUEST_URI' => '/shaped',
        'HTTP_HOST' => 'account.accofinder.test',
        'SERVER_NAME' => 'account.accofinder.test',
        'CONTENT_TYPE' => 'application/x-www-form-urlencoded',
        'REMOTE_ADDR' => $peer,
    ]);
    foreach ($headers as $name => $value) {
        $_SERVER['HTTP_' . strtoupper(str_replace('-', '_', $name))] = $value;
    }

    try {
        return Request::fromGlobals();
    } finally {
        $_SERVER = $server;
        $_POST = $post;
    }
}
