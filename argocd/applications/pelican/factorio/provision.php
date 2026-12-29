<?php

// One-time, idempotent application-data provisioning through Pelican's native services.
// Run only from a reviewed commit; this does not modify Kubernetes desired state.
require '/var/www/html/vendor/autoload.php';
$app = require '/var/www/html/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$lock = fopen('/pelican-data/.factorio-provision.lock', 'c');
if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
    throw new RuntimeException('Another Factorio provisioning operation is active.');
}
$externalId = 'galactic-factorio';
$eggUuid = '8f3c6a12-4b7e-4d9a-9c51-7e2a8b6f3401';
$node = App\Models\Node::where('name', 'galactic-turin')->sole();
$owner = App\Models\User::where('username', 'greg')->sole();

$removeLegacyUpdateSchedule = static function (App\Models\Server $server): array {
    $removed = 0;
    $schedules = App\Models\Schedule::where('server_id', $server->id)
        ->where('name', 'Daily Factorio update check')
        ->get();
    foreach ($schedules as $schedule) {
        $schedule->tasks()->delete();
        $schedule->delete();
        $removed++;
    }
    return ['legacy_schedules_removed' => $removed];
};

$existing = App\Models\Server::where('external_id', $externalId)->first();
if ($existing) {
    if ($existing->node_id !== $node->id || $existing->owner_id !== $owner->id || $existing->egg->uuid !== $eggUuid) {
        throw new RuntimeException('Existing Factorio ownership or template differs; inspect before changing it.');
    }
    $scheduleInfo = $removeLegacyUpdateSchedule($existing);
    echo json_encode([
        'existing' => true, 'id' => $existing->id, 'uuid' => $existing->uuid,
        'status' => $existing->status, ...$scheduleInfo,
    ]), PHP_EOL;
    exit(0);
}

$allocation = App\Models\Allocation::where('node_id', $node->id)
    ->where('ip', '0.0.0.0')
    ->where('port', 34197)
    ->first();
if (!$allocation || $allocation->server_id !== null) {
    throw new RuntimeException('Reserved Factorio allocation 34197 must be available.');
}
foreach (['memory' => 4096, 'disk' => 8192, 'cpu' => 400] as $field => $required) {
    if (App\Models\Server::where('node_id', $node->id)->sum($field) + $required > $node->$field) {
        throw new RuntimeException("Insufficient node $field capacity.");
    }
}

$runtimeImage = 'ghcr.io/pelican-eggs/yolks:debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726';
$installerImage = 'ghcr.io/pelican-eggs/yolks:debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726';
$launcher = file_get_contents(__DIR__ . '/start.sh');
$install = file_get_contents(__DIR__ . '/install.sh');
if ($launcher === false || $install === false || substr_count($install, '__FACTORIO_LAUNCHER__') !== 1) {
    throw new RuntimeException('Reviewed installer/launcher files are missing or invalid.');
}
$install = str_replace(
    '__FACTORIO_LAUNCHER__',
    "printf '%s' '" . base64_encode($launcher) . "' | base64 -d > \"\$HOME/start-factorio.sh\"",
    $install,
);
$variable = static fn (string $name, string $env, string $value, array $rules, bool $editable = true): array => [
    'name' => $name, 'description' => $name, 'env_variable' => $env, 'default_value' => $value,
    'user_viewable' => true, 'user_editable' => $editable, 'rules' => $rules,
];

$eggData = [
    'meta' => ['version' => 'PLCN_v3', 'update_url' => null],
    'uuid' => $eggUuid,
    'name' => 'Factorio Space Age - Galactic',
    'author' => 'admin@pelican.local',
    'description' => 'Private Factorio Space Age headless server on the Galactic tailnet. Configurations, mods, and saves survive reinstall and auto-update.',
    'tags' => ['factorio'],
    'features' => [],
    'docker_images' => ['Debian (pinned)' => $runtimeImage],
    'file_denylist' => [],
    'startup_commands' => ['Factorio Space Age' => 'bash ./start-factorio.sh'],
    'config' => [
        'files' => [
            'data/server-settings.json' => [
                'parser' => 'json',
                'find' => [
                    'max_players' => '{{server.environment.MAX_PLAYERS}}',
                ],
            ],
        ],
        'startup' => ['done' => 'Hosting game at'],
        'logs' => new stdClass(),
        'stop' => '/quit',
    ],
    'scripts' => ['installation' => ['script' => $install, 'container' => $installerImage, 'entrypoint' => 'bash']],
    'variables' => [
        $variable('Factorio version', 'FACTORIO_VERSION', 'stable', ['required', 'string', 'between:3,16']),
        $variable('Save name', 'SAVE_NAME', 'gamesave', ['required', 'alpha_dash', 'between:1,64']),
        $variable('Maximum players', 'MAX_PLAYERS', '8', ['required', 'integer', 'between:1,32']),
        $variable('Update on restart', 'AUTO_UPDATE', '1', ['required', 'boolean']),
    ],
];

$egg = app(App\Services\Eggs\Sharing\EggImporterService::class)->fromContent(
    json_encode($eggData, JSON_THROW_ON_ERROR),
    App\Enums\EggFormat::JSON,
);
$server = app(App\Services\Servers\ServerCreationService::class)->handle([
    'external_id' => $externalId,
    'name' => 'Factorio Space Age',
    'description' => 'Private Galactic Factorio Space Age server; tailnet-only on UDP 34197.',
    'owner_id' => $owner->id,
    'node_id' => $node->id,
    'egg_id' => $egg->id,
    'allocation_id' => $allocation->id,
    'memory' => 4096,
    'cpu' => 400,
    'disk' => 8192,
    'swap' => 0,
    'io' => 500,
    'oom_killer' => true,
    'database_limit' => 0,
    'allocation_limit' => 1,
    'backup_limit' => 5,
    'environment' => [
        'FACTORIO_VERSION' => 'stable',
        'SAVE_NAME' => 'gamesave',
        'MAX_PLAYERS' => '8',
        'AUTO_UPDATE' => '1',
    ],
    'start_on_completion' => false,
]);
echo json_encode([
    'created' => true, 'id' => $server->id, 'uuid' => $server->uuid,
    'status' => $server->status,
]), PHP_EOL;
