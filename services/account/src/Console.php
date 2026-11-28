<?php

declare(strict_types=1);

namespace AccoFinder;

use AccoFinder\Core\App;
use AccoFinder\Core\Autoload;
use AccoFinder\Core\Config;
use AccoFinder\Core\Database;

/**
 * Command line entry point for this service:
 *
 *   php src/Console.php seed-admins      idempotently create the shared dev fixtures
 *   php src/Console.php routes           print the route table
 *   php src/Console.php purge-sessions   drop expired session rows
 *   php src/Console.php help             this text
 *
 * seed-admins is what the other teams rely on: staff/admin logins plus a demo
 * landlord, seeker and service provider, all @accofinder.local, all verified, all
 * with a phone number so the OTP endpoints can be exercised. Verified matters for
 * the provider: services/provider refuses sign-in for an account the platform has
 * not verified (src/core/ProviderAuth.js:55-61), so an unverified fixture could
 * never reach the desk it is a fixture for.
 */
final class Console
{
    /** Shared dev fixtures — emails/passwords are documented in README.md. */
    private const FIXTURES = [
        [
            'email' => 'admin@accofinder.local',
            'password' => 'Admin1234!',
            'full_name' => 'Platform Admin',
            'role' => 'admin',
            'phone' => '+27820000004',
            'city' => 'Mthatha',
        ],
        [
            'email' => 'staff@accofinder.local',
            'password' => 'Staff1234!',
            'full_name' => 'Review Staff',
            'role' => 'staff',
            'phone' => '+27820000003',
            'city' => 'Mthatha',
        ],
        [
            'email' => 'landlord@accofinder.local',
            'password' => 'Landlord1234!',
            'full_name' => 'Demo Landlord',
            'role' => 'landlord',
            'phone' => '+27820000002',
            'city' => 'Mthatha',
        ],
        [
            'email' => 'seeker@accofinder.local',
            'password' => 'Seeker1234!',
            'full_name' => 'Demo Seeker',
            'role' => 'seeker',
            'phone' => '+27820000001',
            'city' => 'Mthatha',
        ],
        // Cape Town, because the work this account is a fixture for is at Klipfontein
        // Court (db/seeds/landlord.sql) and its own service areas must cover it.
        [
            'email' => 'provider@accofinder.local',
            'password' => 'Provider1234!',
            'full_name' => 'Demo Provider',
            'role' => 'provider',
            'phone' => '+27820000005',
            'city' => 'Cape Town',
        ],
    ];

    /** @var list<string> command words without the script name */
    private array $argv;

    private readonly App $app;

    /** @param list<string> $argv full $argv, script name included */
    public function __construct(array $argv = [])
    {
        // bootstrap-land: the autoloader cannot load itself
        require_once __DIR__ . '/Core/Autoload.php';
        Autoload::initForProject(__DIR__);
        $this->app = App::bootstrap(Config::load());
        $this->argv = array_values(array_slice($argv, 1));
    }

    public static function main(array $argv): int
    {
        return (new self($argv))->run();
    }

    public function run(): int
    {
        $command = $this->argv[0] ?? 'help';
        $method = 'command' . str_replace(' ', '', ucwords(str_replace('-', ' ', strtolower($command))));

        if (!method_exists($this, $method)) {
            $this->out('unknown command: ' . $command);
            $this->commandHelp();

            return 64; // EX_USAGE
        }

        return $this->$method();
    }

    private function commandSeedAdmins(): int
    {
        $this->out('seeding shared dev fixtures into schema "account" (' . $this->app->config->string('CF_DB_NAME') . ')');

        $created = 0;
        foreach (self::FIXTURES as $fixture) {
            $result = $this->app->auth->ensureFixture($fixture);
            $user = $result['user'];
            $created += $result['created'] ? 1 : 0;

            $this->out(sprintf(
                '  %-8s id=%-4d %-28s role=%-8s verified=%-5s phone=%-13s password=%s',
                $result['created'] ? 'created' : 'exists',
                $user->id,
                $user->email,
                $user->role,
                $user->isVerified ? 'true' : 'false',
                (string) ($user->phone ?? $fixture['phone']),
                $fixture['password'],
            ));
        }

        $this->out('done: ' . $created . ' created, ' . (count(self::FIXTURES) - $created) . ' already present (idempotent)');

        return 0;
    }

    private function commandRoutes(): int
    {
        foreach ($this->app->router->list() as $route) {
            $this->out(sprintf('%-6s %s', $route['method'], $route['pattern']));
        }

        return 0;
    }

    private function commandPurgeSessions(): int
    {
        $db = Database::instance();
        $removed = $db->execute('DELETE FROM account.sessions WHERE expires_at <= now()');
        $tickets = $db->execute('DELETE FROM account.signin_tickets WHERE expires_at <= now()');
        $this->out('removed ' . $removed . ' expired session rows and ' . $tickets . ' unredeemed handoff tickets');

        return 0;
    }

    private function commandHelp(): int
    {
        $this->out(<<<TXT
            accofinder account service console

              php src/Console.php seed-admins      idempotently create staff/admin + demo landlord/seeker/provider
              php src/Console.php routes           print the HTTP route table
              php src/Console.php purge-sessions   delete expired rows in account.sessions and account.signin_tickets
              php src/Console.php help             this text
            TXT);

        return 0;
    }

    private function out(string $line): void
    {
        fwrite(STDOUT, '[account] ' . $line . PHP_EOL);
    }
}

// CLI bootstrap: this is the only place outside public/index.php that runs procedural code.
if (PHP_SAPI === 'cli' && isset($argv) && realpath((string) ($argv[0] ?? '')) === __FILE__) {
    exit(\AccoFinder\Console::main($argv));
}
