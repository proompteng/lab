<?php

declare(strict_types=1);

// Player-aware game server auto-updater for Pelican (DST + Factorio).
// Runs in the game-auto-updater sidecar of deployment/pelican and triggers a
// graceful Pelican restart only when a newer upstream release exists and zero
// players are connected. Never prints secrets or tokens.

function parseDstBuildId(string $appManifest): ?string
{
    if (preg_match('/"buildid"\s+"(\d+)"/', $appManifest, $matches) === 1) {
        return $matches[1];
    }

    return null;
}

function parseDstVersion(string $versionTxt): ?int
{
    $trimmed = trim($versionTxt);
    if (preg_match('/^\d+$/', $trimmed) === 1) {
        return (int) $trimmed;
    }

    return null;
}

function parseKleiLatestRelease(string $json): ?int
{
    $decoded = json_decode($json, true);
    if (!is_array($decoded) || !is_array($decoded['release'] ?? null)) {
        return null;
    }

    $latest = null;
    foreach ($decoded['release'] as $entry) {
        if (is_int($entry) || (is_string($entry) && preg_match('/^\d+$/', $entry) === 1)) {
            $value = (int) $entry;
            if ($value > 0 && ($latest === null || $value > $latest)) {
                $latest = $value;
            }
        }
    }

    return $latest;
}

function parseSteamCmdPublicBuildId(string $json, string $appId = '343050'): ?string
{
    $decoded = json_decode($json, true);
    $buildId = $decoded['data'][$appId]['depots']['branches']['public']['buildid'] ?? null;
    if (is_int($buildId)) {
        $buildId = (string) $buildId;
    }
    if (is_string($buildId) && preg_match('/^\d+$/', $buildId) === 1) {
        return $buildId;
    }

    return null;
}

/**
 * @return array{source: string, installed: string, target: string, target_key: string}|null
 */
function dstUpdateTarget(
    ?int $installedVersion,
    ?string $installedBuildId,
    ?int $latestKleiVersion,
    ?string $latestSteamBuildId,
): ?array {
    if ($latestSteamBuildId !== null && $installedBuildId !== null && (int) $latestSteamBuildId > (int) $installedBuildId) {
        return [
            'source' => 'steam',
            'installed' => $installedBuildId,
            'target' => $latestSteamBuildId,
            'target_key' => 'steam:' . $latestSteamBuildId,
        ];
    }

    if ($latestKleiVersion !== null && $installedVersion !== null && $latestKleiVersion > $installedVersion) {
        return [
            'source' => 'klei',
            'installed' => (string) $installedVersion,
            'target' => (string) $latestKleiVersion,
            'target_key' => 'klei:' . $latestKleiVersion,
        ];
    }

    return null;
}

/**
 * @return array{empty: bool, reason: string, sim_state: ?string, active_clients: int}
 */
function inspectDstShardEmpty(string $logContent): array
{
    $simState = null;
    $activeNetIds = [];

    $lines = preg_split('/\r\n|\n|\r/', $logContent) ?: [];
    foreach ($lines as $line) {
        if (preg_match('/\]: Sim paused\s*$/', $line) === 1) {
            $simState = 'paused';
        } elseif (preg_match('/\]: Sim unpaused\s*$/', $line) === 1) {
            $simState = 'unpaused';
        } elseif (preg_match('/\[ClientObject\] Initialized \(authenticated\) on server:.*?\bnetid=([^\s]+)/', $line, $m) === 1) {
            $netId = $m[1];
            $activeNetIds[$netId] = ($activeNetIds[$netId] ?? 0) + 1;
        } elseif (preg_match("/\[Steam\] SendUserDisconnect for '([^']+)'/", $line, $m) === 1) {
            $netId = $m[1];
            if (isset($activeNetIds[$netId])) {
                $activeNetIds[$netId]--;
                if ($activeNetIds[$netId] <= 0) {
                    unset($activeNetIds[$netId]);
                }
            }
        }
    }

    $activeClients = array_sum($activeNetIds);
    if ($simState !== 'paused') {
        return [
            'empty' => false,
            'reason' => $simState === null ? 'sim_not_ready' : 'sim_unpaused',
            'sim_state' => $simState,
            'active_clients' => $activeClients,
        ];
    }
    if ($activeClients > 0) {
        return [
            'empty' => false,
            'reason' => 'active_clients',
            'sim_state' => $simState,
            'active_clients' => $activeClients,
        ];
    }

    return [
        'empty' => true,
        'reason' => 'empty',
        'sim_state' => $simState,
        'active_clients' => 0,
    ];
}

/**
 * @return array{empty: bool, reason: string, active_players: int}
 */
function inspectDstEmpty(?string $masterLog, ?string $cavesLog): array
{
    if ($masterLog === null || $cavesLog === null) {
        return ['empty' => false, 'reason' => 'log_unavailable', 'active_players' => -1];
    }

    $master = inspectDstShardEmpty($masterLog);
    $caves = inspectDstShardEmpty($cavesLog);
    $activePlayers = max($master['active_clients'], $caves['active_clients']);

    if (!$master['empty']) {
        return ['empty' => false, 'reason' => 'master:' . $master['reason'], 'active_players' => $activePlayers];
    }
    if (!$caves['empty']) {
        return ['empty' => false, 'reason' => 'caves:' . $caves['reason'], 'active_players' => $activePlayers];
    }

    return ['empty' => true, 'reason' => 'empty', 'active_players' => 0];
}

function parseFactorioInstalledVersion(?string $baseInfoJson, ?string $currentLog): ?string
{
    if ($baseInfoJson !== null) {
        $decoded = json_decode($baseInfoJson, true);
        $version = $decoded['version'] ?? null;
        if (is_string($version) && preg_match('/^\d+(?:\.\d+){1,3}$/', $version) === 1) {
            return $version;
        }
    }

    if ($currentLog !== null && preg_match('/Factorio (\d+(?:\.\d+){1,3}) \(build /', $currentLog, $m) === 1) {
        return $m[1];
    }

    return null;
}

function resolveFactorioTargetVersion(string $requestedVersion, ?string $releasesJson): ?string
{
    if (preg_match('/^\d+(?:\.\d+){1,3}$/', $requestedVersion) === 1) {
        return $requestedVersion;
    }

    $channel = match ($requestedVersion) {
        'stable', 'latest' => 'stable',
        'experimental' => 'experimental',
        default => null,
    };
    if ($channel === null || $releasesJson === null) {
        return null;
    }

    $decoded = json_decode($releasesJson, true);
    $version = $decoded[$channel]['headless'] ?? null;
    if (is_string($version) && preg_match('/^\d+(?:\.\d+){1,3}$/', $version) === 1) {
        return $version;
    }

    return null;
}

/**
 * @return array{source: string, installed: string, target: string, target_key: string}|null
 */
function factorioUpdateTarget(
    string $requestedVersion,
    ?string $installedVersion,
    ?string $releasesJson,
): ?array {
    if ($installedVersion === null) {
        return null;
    }

    $target = resolveFactorioTargetVersion($requestedVersion, $releasesJson);
    if ($target === null) {
        return null;
    }

    $isPinned = preg_match('/^\d+(?:\.\d+){1,3}$/', $requestedVersion) === 1;
    $needsUpdate = $isPinned
        ? $target !== $installedVersion
        : version_compare($target, $installedVersion, '>');

    if (!$needsUpdate) {
        return null;
    }

    return [
        'source' => 'factorio',
        'installed' => $installedVersion,
        'target' => $target,
        'target_key' => 'factorio:' . $target,
    ];
}

/**
 * @return array{empty: bool, reason: string, hosting: bool, active_players: int}
 */
function inspectFactorioEmpty(?string $logContent): array
{
    if ($logContent === null) {
        return ['empty' => false, 'reason' => 'log_unavailable', 'hosting' => false, 'active_players' => -1];
    }

    $hosting = false;
    $activePeers = [];

    $lines = preg_split('/\r\n|\n|\r/', $logContent) ?: [];
    foreach ($lines as $line) {
        if (str_contains($line, 'Hosting game at ')) {
            $hosting = true;
        }
        if (preg_match('/ServerSynchronizer\.cpp:\d+:.*adding peer\((\d+)\)/', $line, $m) === 1) {
            $activePeers[$m[1]] = true;
        } elseif (preg_match('/PlayerJoinGame peerID\((\d+)\)/', $line, $m) === 1) {
            $activePeers[$m[1]] = true;
        } elseif (preg_match('/ServerSynchronizer\.cpp:\d+:.*removing peer\((\d+)\)/', $line, $m) === 1) {
            unset($activePeers[$m[1]]);
        } elseif (preg_match('/ServerMultiplayerManager\.cpp:\d+:.*Removing peer\((\d+)\)/', $line, $m) === 1) {
            unset($activePeers[$m[1]]);
        }
    }

    $count = count($activePeers);
    if (!$hosting) {
        return ['empty' => false, 'reason' => 'not_hosting', 'hosting' => false, 'active_players' => $count];
    }
    if ($count > 0) {
        return ['empty' => false, 'reason' => 'active_peers', 'hosting' => true, 'active_players' => $count];
    }

    return ['empty' => true, 'reason' => 'empty', 'hosting' => true, 'active_players' => 0];
}

/**
 * @param array{
 *   auto_update: string,
 *   wings_state: ?string,
 *   uptime_ms: ?int,
 *   update: ?array{source: string, installed: string, target: string, target_key: string},
 *   empty_check: ?array{empty: bool, reason: string, active_players: int},
 *   last_attempt: ?array{target_key?: string, timestamp?: int},
 *   now: int,
 *   check_error?: ?string,
 *   min_uptime_ms?: int,
 *   cooldown_seconds?: int,
 * } $input
 * @return array{action: string, reason: string, detail?: string, update?: array{source: string, installed: string, target: string, target_key: string}}
 */
function decideAutoUpdate(array $input): array
{
    $minUptimeMs = $input['min_uptime_ms'] ?? 180000;
    $cooldownSeconds = $input['cooldown_seconds'] ?? 1800;

    if (($input['auto_update'] ?? '0') !== '1') {
        return ['action' => 'skip', 'reason' => 'auto_update_disabled'];
    }
    if (($input['wings_state'] ?? null) !== 'running') {
        return ['action' => 'skip', 'reason' => 'not_running', 'detail' => (string) ($input['wings_state'] ?? 'unknown')];
    }

    $checkError = $input['check_error'] ?? null;
    if (is_string($checkError) && $checkError !== '') {
        return ['action' => 'error', 'reason' => 'release_check_failed', 'detail' => $checkError];
    }

    $update = $input['update'] ?? null;
    if ($update === null) {
        return ['action' => 'skip', 'reason' => 'up_to_date'];
    }

    $uptimeMs = $input['uptime_ms'] ?? null;
    if ($uptimeMs === null || $uptimeMs < $minUptimeMs) {
        return ['action' => 'defer', 'reason' => 'min_uptime_not_met', 'update' => $update];
    }

    $lastAttempt = $input['last_attempt'] ?? null;
    if (
        is_array($lastAttempt)
        && ($lastAttempt['target_key'] ?? null) === $update['target_key']
        && ($input['now'] - (int) ($lastAttempt['timestamp'] ?? 0)) < $cooldownSeconds
    ) {
        return ['action' => 'defer', 'reason' => 'cooldown_active', 'update' => $update];
    }

    $emptyCheck = $input['empty_check'] ?? null;
    if (!is_array($emptyCheck) || !($emptyCheck['empty'] ?? false)) {
        return [
            'action' => 'defer',
            'reason' => 'players_online_or_not_ready',
            'detail' => is_array($emptyCheck) ? ($emptyCheck['reason'] ?? 'unknown') : 'unchecked',
            'update' => $update,
        ];
    }

    return ['action' => 'restart', 'reason' => 'update_available_and_empty', 'update' => $update];
}

function logUpdaterEvent(array $event): void
{
    $payload = ['timestamp' => gmdate('c'), ...$event];
    echo json_encode($payload, JSON_UNESCAPED_SLASHES), PHP_EOL;
}

/**
 * @return array{ok: bool, status: ?int, body: ?string, error: ?string}
 */
function fetchHttpBody(string $url, int $timeoutSeconds = 15): array
{
    try {
        $response = Illuminate\Support\Facades\Http::timeout($timeoutSeconds)
            ->connectTimeout(5)
            ->get($url);
        if ($response->successful()) {
            return ['ok' => true, 'status' => $response->status(), 'body' => $response->body(), 'error' => null];
        }

        return [
            'ok' => false,
            'status' => $response->status(),
            'body' => null,
            'error' => 'http_' . $response->status(),
        ];
    } catch (Throwable $e) {
        return [
            'ok' => false,
            'status' => null,
            'body' => null,
            'error' => get_class($e) . ': ' . $e->getMessage(),
        ];
    }
}

function readServerFile(App\Repositories\Daemon\DaemonFileRepository $files, string $path): ?string
{
    try {
        return $files->getContent($path);
    } catch (Throwable) {
        return null;
    }
}

/**
 * @return array<string, array{target_key?: string, timestamp?: int}>
 */
function loadUpdaterState(string $path): array
{
    if (!is_file($path)) {
        return [];
    }
    $raw = file_get_contents($path);
    if ($raw === false) {
        return [];
    }
    $decoded = json_decode($raw, true);

    return is_array($decoded) ? $decoded : [];
}

/**
 * @param array<string, array{target_key?: string, timestamp?: int}> $state
 */
function saveUpdaterState(string $path, array $state): void
{
    $tmp = $path . '.tmp.' . getmypid();
    if (file_put_contents($tmp, json_encode($state, JSON_UNESCAPED_SLASHES)) !== false) {
        @rename($tmp, $path);
    }
}

function evaluateDstServer(
    App\Models\Server $server,
    array $env,
    array &$state,
    int $now,
    bool $dryRun,
): bool {
    $daemon = app(App\Repositories\Daemon\DaemonServerRepository::class)->setServer($server);
    $details = $daemon->getDetailsIfAnswered(5);
    $wingsState = is_array($details) ? ($details['state'] ?? null) : null;
    $uptimeMs = is_array($details) && isset($details['utilization']['uptime'])
        ? (int) $details['utilization']['uptime']
        : null;

    $autoUpdate = (string) ($env['AUTO_UPDATE'] ?? '0');
    if ($autoUpdate !== '1' || $wingsState !== 'running') {
        $decision = decideAutoUpdate([
            'auto_update' => $autoUpdate,
            'wings_state' => $wingsState,
            'uptime_ms' => $uptimeMs,
            'update' => null,
            'empty_check' => null,
            'last_attempt' => $state['galactic-dst'] ?? null,
            'now' => $now,
        ]);
        logUpdaterEvent(['server' => 'galactic-dst', 'dry_run' => $dryRun, ...$decision]);

        return false;
    }

    $appId = (string) ($env['SRCDS_APPID'] ?? '343050');
    $files = app(App\Repositories\Daemon\DaemonFileRepository::class)->setServer($server);
    $versionTxt = readServerFile($files, '/version.txt');
    $manifest = readServerFile($files, "/steamapps/appmanifest_{$appId}.acf");

    $installedVersion = $versionTxt !== null ? parseDstVersion($versionTxt) : null;
    $installedBuildId = $manifest !== null ? parseDstBuildId($manifest) : null;

    $steamUrl = getenv('DST_STEAMCMD_API_URL') ?: "https://api.steamcmd.net/v1/info/{$appId}";
    $kleiUrl = getenv('DST_KLEI_BUILDS_URL') ?: 'https://s3.amazonaws.com/dstbuilds/builds.json';

    $steamFetch = fetchHttpBody($steamUrl);
    $kleiFetch = fetchHttpBody($kleiUrl);

    $latestSteamBuildId = $steamFetch['ok'] && $steamFetch['body'] !== null
        ? parseSteamCmdPublicBuildId($steamFetch['body'], $appId)
        : null;
    $latestKleiVersion = $kleiFetch['ok'] && $kleiFetch['body'] !== null
        ? parseKleiLatestRelease($kleiFetch['body'])
        : null;

    $upstreamWarnings = [];
    if ($latestSteamBuildId === null) {
        $upstreamWarnings['steam'] = $steamFetch['error'] ?? 'invalid_steamcmd_payload';
    }
    if ($latestKleiVersion === null) {
        $upstreamWarnings['klei'] = $kleiFetch['error'] ?? 'invalid_klei_payload';
    }

    $steamComparable = $installedBuildId !== null && $latestSteamBuildId !== null;
    $kleiComparable = $installedVersion !== null && $latestKleiVersion !== null;

    $checkError = null;
    if ($installedVersion === null && $installedBuildId === null) {
        $checkError = 'installed_dst_version_unreadable';
    } elseif (!$steamComparable && !$kleiComparable) {
        $parts = [];
        foreach ($upstreamWarnings as $source => $err) {
            $parts[] = "{$source}={$err}";
        }
        if ($installedBuildId === null) {
            $parts[] = 'installed_buildid_missing';
        }
        if ($installedVersion === null) {
            $parts[] = 'installed_version_missing';
        }
        $checkError = implode('; ', $parts);
    }

    $update = $checkError === null
        ? dstUpdateTarget($installedVersion, $installedBuildId, $latestKleiVersion, $latestSteamBuildId)
        : null;

    $emptyCheck = null;
    if ($checkError === null && ($update !== null || $dryRun)) {
        $masterLog = readServerFile($files, '/DoNotStarveTogether/config/server/Master/server_log.txt');
        $cavesLog = readServerFile($files, '/DoNotStarveTogether/config/server/Caves/server_log.txt');
        $emptyCheck = inspectDstEmpty($masterLog, $cavesLog);
    }

    $decision = decideAutoUpdate([
        'auto_update' => $autoUpdate,
        'wings_state' => $wingsState,
        'uptime_ms' => $uptimeMs,
        'update' => $update,
        'empty_check' => $emptyCheck,
        'last_attempt' => $state['galactic-dst'] ?? null,
        'now' => $now,
        'check_error' => $checkError,
    ]);

    $event = [
        'server' => 'galactic-dst',
        'dry_run' => $dryRun,
        'installed_version' => $installedVersion,
        'installed_buildid' => $installedBuildId,
        'latest_klei_version' => $latestKleiVersion,
        'latest_steam_buildid' => $latestSteamBuildId,
        ...$decision,
    ];
    if ($upstreamWarnings !== []) {
        $event['upstream_warnings'] = $upstreamWarnings;
    }
    if ($emptyCheck !== null) {
        $event['empty_check'] = $emptyCheck;
    }

    $hadError = $decision['action'] === 'error';
    if ($decision['action'] === 'restart' && !$dryRun) {
        $resp = $daemon->power('restart');
        $event['restart_http_status'] = $resp->status();
        if ($resp->successful() && isset($decision['update']['target_key'])) {
            $state['galactic-dst'] = [
                'target_key' => $decision['update']['target_key'],
                'timestamp' => $now,
            ];
        } else {
            $hadError = true;
        }
    }

    logUpdaterEvent($event);

    return $hadError;
}

function evaluateFactorioServer(
    App\Models\Server $server,
    array $env,
    array &$state,
    int $now,
    bool $dryRun,
): bool {
    $daemon = app(App\Repositories\Daemon\DaemonServerRepository::class)->setServer($server);
    $details = $daemon->getDetailsIfAnswered(5);
    $wingsState = is_array($details) ? ($details['state'] ?? null) : null;
    $uptimeMs = is_array($details) && isset($details['utilization']['uptime'])
        ? (int) $details['utilization']['uptime']
        : null;

    $autoUpdate = (string) ($env['AUTO_UPDATE'] ?? '0');
    if ($autoUpdate !== '1' || $wingsState !== 'running') {
        $decision = decideAutoUpdate([
            'auto_update' => $autoUpdate,
            'wings_state' => $wingsState,
            'uptime_ms' => $uptimeMs,
            'update' => null,
            'empty_check' => null,
            'last_attempt' => $state['galactic-factorio'] ?? null,
            'now' => $now,
        ]);
        logUpdaterEvent(['server' => 'galactic-factorio', 'dry_run' => $dryRun, ...$decision]);

        return false;
    }

    $requestedVersion = (string) ($env['FACTORIO_VERSION'] ?? 'stable');
    $files = app(App\Repositories\Daemon\DaemonFileRepository::class)->setServer($server);
    $baseInfoJson = readServerFile($files, '/data/base/info.json');
    $currentLog = null;
    $installedVersion = parseFactorioInstalledVersion($baseInfoJson, null);
    if ($installedVersion === null) {
        $currentLog = readServerFile($files, '/factorio-current.log');
        $installedVersion = parseFactorioInstalledVersion(null, $currentLog);
    }

    $isPinned = preg_match('/^\d+(?:\.\d+){1,3}$/', $requestedVersion) === 1;
    $releasesUrl = getenv('FACTORIO_RELEASES_URL') ?: 'https://factorio.com/api/latest-releases';
    $releasesFetch = $isPinned
        ? ['ok' => true, 'status' => null, 'body' => null, 'error' => null]
        : fetchHttpBody($releasesUrl);
    $releasesJson = $releasesFetch['ok'] ? $releasesFetch['body'] : null;
    $targetVersion = resolveFactorioTargetVersion($requestedVersion, $releasesJson);

    $checkError = null;
    if ($installedVersion === null) {
        $checkError = 'installed_factorio_version_unreadable';
    } elseif (!$isPinned && !in_array($requestedVersion, ['stable', 'latest', 'experimental'], true)) {
        $checkError = 'unsupported_factorio_version: ' . $requestedVersion;
    } elseif ($targetVersion === null) {
        $checkError = 'factorio_release_check_failed: ' . ($releasesFetch['error'] ?? 'invalid_releases_payload');
    }

    $update = $checkError === null
        ? factorioUpdateTarget($requestedVersion, $installedVersion, $releasesJson)
        : null;

    $emptyCheck = null;
    if ($checkError === null && ($update !== null || $dryRun)) {
        if ($currentLog === null) {
            $currentLog = readServerFile($files, '/factorio-current.log');
        }
        $emptyCheck = inspectFactorioEmpty($currentLog);
    }

    $decision = decideAutoUpdate([
        'auto_update' => $autoUpdate,
        'wings_state' => $wingsState,
        'uptime_ms' => $uptimeMs,
        'update' => $update,
        'empty_check' => $emptyCheck,
        'last_attempt' => $state['galactic-factorio'] ?? null,
        'now' => $now,
        'check_error' => $checkError,
    ]);

    $event = [
        'server' => 'galactic-factorio',
        'dry_run' => $dryRun,
        'channel' => $requestedVersion,
        'installed_version' => $installedVersion,
        'latest_version' => $targetVersion,
        ...$decision,
    ];
    if ($emptyCheck !== null) {
        $event['empty_check'] = $emptyCheck;
    }

    $hadError = $decision['action'] === 'error';
    if ($decision['action'] === 'restart' && !$dryRun) {
        $resp = $daemon->power('restart');
        $event['restart_http_status'] = $resp->status();
        if ($resp->successful() && isset($decision['update']['target_key'])) {
            $state['galactic-factorio'] = [
                'target_key' => $decision['update']['target_key'],
                'timestamp' => $now,
            ];
        } else {
            $hadError = true;
        }
    }

    logUpdaterEvent($event);

    return $hadError;
}

function runAutoUpdater(bool $dryRun): int
{
    require '/var/www/html/vendor/autoload.php';
    $app = require '/var/www/html/bootstrap/app.php';
    $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

    $lock = fopen('/tmp/pelican-auto-update.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) {
        logUpdaterEvent(['action' => 'skip', 'reason' => 'lock_held']);

        return 0;
    }

    Illuminate\Support\Facades\DB::statement('PRAGMA busy_timeout = 10000');

    $statePath = '/tmp/pelican-auto-update-state.json';
    $state = loadUpdaterState($statePath);
    $now = time();
    $envService = app(App\Services\Servers\EnvironmentService::class);
    $hadError = false;

    $evaluators = [
        'galactic-dst' => 'evaluateDstServer',
        'galactic-factorio' => 'evaluateFactorioServer',
    ];

    foreach ($evaluators as $externalId => $handler) {
        try {
            $server = App\Models\Server::where('external_id', $externalId)->with(['node', 'egg'])->first();
            if (!$server) {
                logUpdaterEvent(['server' => $externalId, 'action' => 'skip', 'reason' => 'server_not_provisioned']);
                continue;
            }
            $env = $envService->handle($server);
            if ($handler($server, $env, $state, $now, $dryRun)) {
                $hadError = true;
            }
        } catch (Throwable $e) {
            $hadError = true;
            logUpdaterEvent([
                'server' => $externalId,
                'action' => 'error',
                'reason' => get_class($e),
                'message' => $e->getMessage(),
            ]);
        }
    }

    if (!$dryRun) {
        saveUpdaterState($statePath, $state);
    }
    flock($lock, LOCK_UN);
    fclose($lock);

    return $hadError ? 1 : 0;
}

if (getenv('PELICAN_AUTO_UPDATE_LIB') !== '1' && realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) {
    $dryRun = in_array('--dry-run', $argv ?? [], true);
    exit(runAutoUpdater($dryRun));
}
