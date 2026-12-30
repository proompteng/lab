import { expect, test } from 'bun:test'

function exercisePull(mode: 'cached' | 'retry' | 'stalled') {
  // Advance Bash's clock by the entire requested timeout, including the kill grace.
  const script = `
    source "$1"
    mode=$2
    pulls=0
    unset SECONDS
    SECONDS=0
    docker() { [[ "$1" == inspect ]] || exit 90; return 1; }
    sleep() { SECONDS=$((SECONDS + $1)); }
    timeout() {
      [[ "$1" =~ ^--kill-after=([0-9]+)s$ ]] || exit 91
      local grace=\${BASH_REMATCH[1]} duration=\${2%s}
      shift 2
      if [[ "$*" == "docker image inspect $restate_image" ]]; then
        if [[ "$mode" == cached ]]; then return 0; fi
      else
        [[ "$*" == "docker pull $restate_image" ]] || exit 92
        pulls=$((pulls+1))
        if [[ "$mode" == retry && $pulls == 2 ]]; then return 0; fi
      fi
      SECONDS=$((SECONDS + duration + grace))
      return 137
    }
    status=0
    pull_fixture_image "$restate_image" || status=$?
    echo "$status $pulls $SECONDS"
  `
  const run = Bun.spawnSync([
    'bash',
    '-c',
    script,
    'test',
    `${import.meta.dir}/../../scripts/integration-fixtures.sh`,
    mode,
  ])
  expect(run.exitCode).toBe(0)
  return run.stdout.toString().trim().split(' ').map(Number)
}

test('a cached fixture needs no pull', () => {
  expect(exercisePull('cached')).toEqual([0, 0, 0])
})

test('a hung pull leaves time for the next attempt to succeed', () => {
  const [status, pulls, elapsed] = exercisePull('retry')
  expect([status, pulls]).toEqual([0, 2])
  expect(elapsed).toBeLessThan(180)
})

test('a stalled inspect and three unresponsive pulls fail within one budget', () => {
  const [status, pulls, elapsed] = exercisePull('stalled')
  expect([status, pulls]).toEqual([1, 3])
  expect(elapsed).toBeLessThanOrEqual(180)
})
