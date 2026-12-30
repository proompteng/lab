<?php

declare(strict_types=1);

putenv('PELICAN_AUTO_UPDATE_LIB=1');
require __DIR__ . '/auto-update.php';

$failures = 0;
$passed = 0;

function assertSameValue(mixed $expected, mixed $actual, string $label): void
{
    global $failures, $passed;
    if ($expected !== $actual) {
        fwrite(
            STDERR,
            sprintf(
                "FAIL [%s]: expected %s, got %s\n",
                $label,
                json_encode($expected, JSON_UNESCAPED_SLASHES),
                json_encode($actual, JSON_UNESCAPED_SLASHES),
            ),
        );
        $failures++;

        return;
    }
    $passed++;
}

// 1. DST version & Steam buildid parsing + monotonic comparison
$manifest = <<<'ACF'
"AppState"
{
    "appid"     "343050"
    "buildid"   "27588022"
}
ACF;
assertSameValue('27588022', parseDstBuildId($manifest), 'parseDstBuildId');
assertSameValue(768999, parseDstVersion("768999\n"), 'parseDstVersion');
assertSameValue(null, parseDstVersion("not-a-build"), 'parseDstVersion invalid');
assertSameValue(
    770015,
    parseKleiLatestRelease('{"release":[765779,768999,770015]}'),
    'parseKleiLatestRelease',
);
assertSameValue(
    '27741555',
    parseSteamCmdPublicBuildId('{"data":{"343050":{"depots":{"branches":{"public":{"buildid":"27741555"}}}}}}'),
    'parseSteamCmdPublicBuildId',
);

// Newer Steam build triggers update
$dstSteamUpdate = dstUpdateTarget(768999, '27588022', 768999, '27741555');
assertSameValue('steam:27741555', $dstSteamUpdate['target_key'] ?? null, 'dstUpdateTarget newer steam build');

// Newer Klei build triggers update even if Steam API is unavailable
$dstKleiUpdate = dstUpdateTarget(768999, '27588022', 770015, null);
assertSameValue('klei:770015', $dstKleiUpdate['target_key'] ?? null, 'dstUpdateTarget newer klei fallback');

// Stale/older upstream cache never triggers downgrade restart
assertSameValue(null, dstUpdateTarget(770015, '27741555', 768999, '27588022'), 'dstUpdateTarget ignores stale older cache');
assertSameValue(null, dstUpdateTarget(770015, '27741555', 770015, '27741555'), 'dstUpdateTarget up to date');

// 2. DST player-awareness (Master + Caves)
$pausedEmptyMaster = <<<'LOG'
[00:00:02]: [ClientObject] Added (pre-auth) on server: guid=1344280192957014397
[00:00:02]: [ClientObject] Initialized (self/server object, locally trusted) on server: guid=1344280192957014397 userid=KU_-5_RpgYg netid= admin=1
[00:00:11]: Sim paused
LOG;

$pausedEmptyCaves = <<<'LOG'
[00:00:19]: [Shard] secondary shard LUA is now ready!
[00:00:19]: Sim paused
LOG;

assertSameValue(true, inspectDstEmpty($pausedEmptyMaster, $pausedEmptyCaves)['empty'], 'DST empty when both shards paused');

// Version-mismatch bounce still counts as empty
$bouncedMaster = $pausedEmptyMaster . "\n" . <<<'LOG'
[09:56:18]: Client connected from 10.244.3.53|49409 <6341935926123207078>
[09:56:18]: [ClientObject] Added (pre-auth) on server: guid=6341935926123207078
[09:56:18]: Client authenticated: (KU_-5_RpgYg) KalmyK
[09:56:18]: [Steam] SendUserDisconnect for '76561198040753558'
LOG;
assertSameValue(true, inspectDstEmpty($bouncedMaster, $pausedEmptyCaves)['empty'], 'DST empty after version-mismatch bounce');

// Player in character select (authenticated, before Sim unpaused) is NOT empty
$charSelectMaster = $pausedEmptyMaster . "\n" . <<<'LOG'
[00:09:35]: [ClientObject] Initialized (authenticated) on server: guid=5743497611079732060 userid=KU_-5_RpgYg netid=76561198040753558 admin=1
LOG;
$charSelectResult = inspectDstEmpty($charSelectMaster, $pausedEmptyCaves);
assertSameValue(false, $charSelectResult['empty'], 'DST not empty during character select');
assertSameValue('master:active_clients', $charSelectResult['reason'], 'DST char select reason');

// Player actively playing (Sim unpaused) is NOT empty
$playingMaster = $charSelectMaster . "\n[00:11:25]: Sim unpaused\n";
assertSameValue(false, inspectDstEmpty($playingMaster, $pausedEmptyCaves)['empty'], 'DST not empty while playing');

// Player disconnects and sim pauses again -> empty
$afterLeaveMaster = $playingMaster . <<<'LOG'
[03:44:47]: [Steam] SendUserDisconnect for '76561198040753558'
[03:44:48]: Sim paused
LOG;
assertSameValue(true, inspectDstEmpty($afterLeaveMaster, $pausedEmptyCaves)['empty'], 'DST empty after player leaves');

// Player in Caves while Master is paused -> NOT empty
$cavesActive = $pausedEmptyCaves . "\n[01:00:00]: Sim unpaused\n";
assertSameValue(false, inspectDstEmpty($pausedEmptyMaster, $cavesActive)['empty'], 'DST not empty when Caves active');

// Booting shard without Sim paused -> fail closed
assertSameValue(false, inspectDstEmpty('[00:00:01]: Starting Up', $pausedEmptyCaves)['empty'], 'DST fail closed before Sim paused');

// 3. Factorio version resolution + monotonic channel comparison
$releases = '{"experimental":{"headless":"2.1.30"},"stable":{"headless":"2.1.28"}}';
assertSameValue('2.1.28', parseFactorioInstalledVersion('{"name":"base","version":"2.1.28"}', null), 'Factorio parse base info.json');
assertSameValue(
    '2.1.28',
    parseFactorioInstalledVersion(null, '0.000 2026-12-29 12:31:33; Factorio 2.1.28 (build 88205, linux64, headless, space-age)'),
    'Factorio parse fallback log header',
);
assertSameValue(null, factorioUpdateTarget('stable', '2.1.28', $releases), 'Factorio stable up to date');
assertSameValue(null, factorioUpdateTarget('stable', '2.1.29', $releases), 'Factorio ignores stale older channel cache');
$facExpUpdate = factorioUpdateTarget('experimental', '2.1.28', $releases);
assertSameValue('factorio:2.1.30', $facExpUpdate['target_key'] ?? null, 'Factorio experimental update available');
$facPinnedChange = factorioUpdateTarget('2.1.25', '2.1.28', $releases);
assertSameValue('factorio:2.1.25', $facPinnedChange['target_key'] ?? null, 'Factorio explicit pin switches versions');

// 4. Factorio player-awareness
$facEmptyLog = "   0.935 Hosting game at IP ADDR:({0.0.0.0:34197})\n";
assertSameValue(true, inspectFactorioEmpty($facEmptyLog)['empty'], 'Factorio empty when hosting with 0 peers');

$facPlayingLog = $facEmptyLog . <<<'LOG'
34433.641 Info ServerSynchronizer.cpp:605: nextHeartbeatSequenceNumber(2065947) adding peer(1)
34439.452 Info InputActionHandler.cpp:5113: UpdateTick (488546) processed PlayerJoinGame peerID(1) playerIndex(0) mode(connect)
LOG;
$facPlaying = inspectFactorioEmpty($facPlayingLog);
assertSameValue(false, $facPlaying['empty'], 'Factorio not empty with active peer');
assertSameValue(1, $facPlaying['active_players'], 'Factorio active peer count');

$facAfterLeaveLog = $facPlayingLog . "\n35100.123 Info ServerSynchronizer.cpp:635: nextHeartbeatSequenceNumber(2099999) removing peer(1).\n";
assertSameValue(true, inspectFactorioEmpty($facAfterLeaveLog)['empty'], 'Factorio empty after peer removed');

// Two players: one leaves, one remains -> still NOT empty
$facTwoPeers = $facPlayingLog
    . "\n34500.000 Info ServerSynchronizer.cpp:605: nextHeartbeatSequenceNumber(2070000) adding peer(2)\n"
    . "34600.000 Info ServerSynchronizer.cpp:635: nextHeartbeatSequenceNumber(2080000) removing peer(1).\n";
assertSameValue(false, inspectFactorioEmpty($facTwoPeers)['empty'], 'Factorio not empty while second peer remains');

// Booting log without Hosting game -> fail closed
assertSameValue(false, inspectFactorioEmpty("   0.000 Factorio 2.1.28\n")['empty'], 'Factorio fail closed before hosting');

// 5. Decision engine (cooldown, min uptime, AUTO_UPDATE=0, players online, restart)
$now = 1_800_000_000;
$baseDecisionInput = [
    'auto_update' => '1',
    'wings_state' => 'running',
    'uptime_ms' => 600_000,
    'update' => $dstSteamUpdate,
    'empty_check' => ['empty' => true, 'reason' => 'empty', 'active_players' => 0],
    'last_attempt' => null,
    'now' => $now,
];
assertSameValue('restart', decideAutoUpdate($baseDecisionInput)['action'], 'decideAutoUpdate triggers restart when newer and empty');
assertSameValue('skip', decideAutoUpdate([...$baseDecisionInput, 'auto_update' => '0'])['action'], 'decideAutoUpdate respects AUTO_UPDATE=0');
assertSameValue('skip', decideAutoUpdate([...$baseDecisionInput, 'wings_state' => 'offline'])['action'], 'decideAutoUpdate skips offline server');
assertSameValue('skip', decideAutoUpdate([...$baseDecisionInput, 'update' => null])['action'], 'decideAutoUpdate skips when up to date');
assertSameValue('defer', decideAutoUpdate([...$baseDecisionInput, 'uptime_ms' => 60_000])['action'], 'decideAutoUpdate defers below min uptime');
assertSameValue(
    'defer',
    decideAutoUpdate([...$baseDecisionInput, 'last_attempt' => ['target_key' => 'steam:27741555', 'timestamp' => $now - 600]])['action'],
    'decideAutoUpdate respects per-target cooldown',
);
assertSameValue(
    'restart',
    decideAutoUpdate([...$baseDecisionInput, 'last_attempt' => ['target_key' => 'steam:27741555', 'timestamp' => $now - 1900]])['action'],
    'decideAutoUpdate allows retry after cooldown expires',
);
assertSameValue(
    'restart',
    decideAutoUpdate([...$baseDecisionInput, 'last_attempt' => ['target_key' => 'steam:27741000', 'timestamp' => $now - 60]])['action'],
    'decideAutoUpdate allows immediate update for newer target key',
);
assertSameValue(
    'defer',
    decideAutoUpdate([...$baseDecisionInput, 'empty_check' => ['empty' => false, 'reason' => 'active_peers', 'active_players' => 1]])['action'],
    'decideAutoUpdate defers when players are online',
);

// Failed release checks must surface as errors, never skip/up_to_date
$failedCheckDecision = decideAutoUpdate([
    ...$baseDecisionInput,
    'update' => null,
    'check_error' => 'factorio_release_check_failed: http_503',
]);
assertSameValue('error', $failedCheckDecision['action'], 'decideAutoUpdate surfaces release check failure as error');
assertSameValue('release_check_failed', $failedCheckDecision['reason'], 'decideAutoUpdate release check failure reason');
assertSameValue(
    'factorio_release_check_failed: http_503',
    $failedCheckDecision['detail'] ?? null,
    'decideAutoUpdate preserves release check error detail',
);

// Disabled AUTO_UPDATE still skips even if check_error is omitted/set
assertSameValue(
    'skip',
    decideAutoUpdate([...$baseDecisionInput, 'auto_update' => '0', 'update' => null, 'check_error' => 'http_503'])['action'],
    'decideAutoUpdate skips disabled server before check errors',
);

if ($failures > 0) {
    fwrite(STDERR, sprintf("%d assertions failed, %d passed.\n", $failures, $passed));
    exit(1);
}
echo sprintf("PASS: %d auto-updater unit assertions passed.\n", $passed);
