import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function runCli(
  args: string[],
  answers = ['1'],
  apps = ['flyvpn-ams-a', 'flyvpn-fra-b'],
  scenario: '' | 'create' | 'fail' | 'reuse' | 'mismatch' | 'unapproved' | 'unknown' = ''
) {
  const dir = mkdtempSync(join(tmpdir(), 'flyvpn-test-'))
  try {
    const calls = join(dir, 'calls')
    writeFileSync(calls, '')
    const command = [process.execPath, join(import.meta.dir, 'cli.ts'), ...args]
    if (['mismatch', 'unapproved', 'unknown'].includes(scenario)) {
      const clock = join(dir, 'clock.js')
      writeFileSync(clock, 'let now = 0; Date.now = () => (now += 61000)')
      command.splice(1, 0, '--preload', clock)
    }
    for (const name of ['fly', 'tailscale']) {
      writeFileSync(
        join(dir, name),
        `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
case "$1 $2" in
  "platform regions") echo '[{"code":"ams","name":"Amsterdam"},{"code":"fra","name":"Frankfurt"}]' ;;
  "apps list") echo "$APPS" ;;
  "apps create"|"scale vm"|"scale count")
    [ -n "$SCENARIO" ] || exit 1
    if [ "$1" = apps ]; then echo "$3"; else echo "flyvpn-ams-a"; fi > "$HOME/app"
    ;;
  "secrets set")
    read -r key || :
    if [ "$SCENARIO" = fail ]; then
      echo "$key"
      echo "$key" >&2
      exit 7
    fi
    [ "$3" = TS_AUTHKEY=- ] && [ "$key" = test-only ] && [ -z "$TS_AUTHKEY" ] || exit 8
    ;;
  "deploy --ha=false") exit 0 ;;
  "machine list")
    if [ -z "$SCENARIO" ]; then echo '[]'
    else echo '[{"id":"machine1","state":"started"}]'; fi ;;
  "machine exec") printf '%s\\n' "$MACHINE_STATUS" ;;
  "status --json")
    read -r app < "$HOME/app"
    echo '{"Peer":{"first":{"ID":"node2","HostName":"'"$app"'","ExitNodeOption":true,"TailscaleIPs":["100.64.0.2"]},"second":'"$PEER"'}}' ;;
  "set --exit-node=100.64.0.1") exit 0 ;;
  "apps destroy"|"set --exit-node=") exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 }
      )
    }
    const child = Bun.spawn(command, {
      cwd: dir,
      env: {
        PATH: dir,
        HOME: dir,
        APPS: JSON.stringify(apps.map((name) => ({ name }))),
        TS_AUTHKEY: 'test-only',
        SCENARIO: scenario,
        MACHINE_STATUS: JSON.stringify({
          stdout: JSON.stringify({ Self: { ID: scenario === 'unknown' ? '' : 'node1' } }),
        }),
        PEER: JSON.stringify({
          ID: scenario === 'mismatch' ? 'node3' : 'node1',
          HostName: 'renamed',
          ExitNodeOption: scenario !== 'unapproved',
          TailscaleIPs: ['100.64.0.1'],
        }),
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 2000,
    })
    const pending = [...answers]
    const decoder = new TextDecoder()
    let output = ''
    // Readline drops lines that arrive before the next question is asked.
    for await (const chunk of child.stdout) {
      output += decoder.decode(chunk, { stream: true })
      if (!output.endsWith('by number: ')) continue
      const answer = pending.shift()
      if (answer !== undefined) child.stdin.write(answer + '\n')
      if (pending.length === 0) child.stdin.end()
      else child.stdin.flush()
    }
    return {
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
      status: await child.exited,
      output: output + (await new Response(child.stderr).text()),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test.each(['down --help', 'up -h', 'down -h', 'up --help', '--help', 'help', '-h'])(
  '%s only prints help',
  async (args) => {
    const result = await runCli(args.split(' '), ['1'], ['flyvpn-ams-a'])
    expect(result.calls).toEqual([])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Commands:')
  }
)

test.each([
  'up --nwe',
  'down --new',
  'down extra',
  'up --new extra',
  'up --new --new',
  'down --help extra',
  'upp',
])('%s rejects the whole command before contacting either service', async (args) => {
  const result = await runCli(args.split(' '))
  expect(result.calls).toEqual([])
  expect(result.status).toBe(1)
})

test.each(['2junk', '1.5', '0x1', '1e0', '+1', '0', '3', ''])(
  'invalid menu choice "%s" asks again and acts only on the valid answer',
  async (answer) => {
    const up = await runCli(['up'], [answer, '1'])
    expect(up.output).toContain('Enter a number between 1 and 2.')
    expect(up.calls).toEqual([
      'fly platform regions --json',
      'fly apps list --json',
      'tailscale set --exit-node=',
      'fly machine list -a flyvpn-fra-b --json',
      'fly apps destroy flyvpn-fra-b -y',
      'fly scale vm shared-cpu-1x --vm-memory=512 -a flyvpn-ams-a',
    ])
    const down = await runCli(['down'], [answer, '2'])
    expect(down.status).toBe(0)
    expect(down.output).toContain('Enter a number between 1 and 2.')
    expect(down.calls).toEqual([
      'fly apps list --json',
      'tailscale set --exit-node=',
      'fly machine list -a flyvpn-fra-b --json',
      'fly apps destroy flyvpn-fra-b -y',
    ])
  }
)

test('down deletes only the selected app', async () => {
  const result = await runCli(['down'], ['2'])
  expect(result.status).toBe(0)
  expect(result.calls).toEqual([
    'fly apps list --json',
    'tailscale set --exit-node=',
    'fly machine list -a flyvpn-fra-b --json',
    'fly apps destroy flyvpn-fra-b -y',
  ])
})

test('up --new starts a new app without pruning either existing one', async () => {
  const result = await runCli(['up', '--new'], ['2'])
  expect(result.calls).toEqual([
    'fly platform regions --json',
    'fly apps list --json',
    expect.stringMatching(/^fly apps create flyvpn-fra-[a-z0-9]+$/),
  ])
})

test('staging failure reports the exit code without the key or child output', async () => {
  const result = await runCli(['up'], ['1'], [], 'fail')
  expect(result.status).toBe(1)
  expect(result.output).not.toContain('test-only')
  expect(result.output).toContain('Failed to stage TS_AUTHKEY (7)')
  expect(result.calls.some((call) => call.startsWith('fly deploy'))).toBe(false)
})

test('a new app receives the key on stdin and selects the machine’s device by ID', async () => {
  const result = await runCli(['up', '--new'], ['1'], [], 'create')
  expect(result.calls.join('\n')).not.toContain('test-only')
  expect(result.status).toBe(0)
  const app = result.calls[2].split(' ').at(-1)
  expect(result.calls).toContain(`fly secrets set TS_AUTHKEY=- -a ${app} --stage`)
  expect(result.calls).toContainEqual(expect.stringMatching(/^fly deploy --ha=false /))
  expect(result.calls).toContain(`fly machine list -a ${app} --json`)
  expect(result.calls).toContain(
    `fly machine exec -a ${app} --json machine1 /usr/local/bin/tailscale --socket=/var/run/tailscale/tailscaled.sock status --json --peers=false`
  )
  expect(result.calls.at(-1)).toBe(
    'tailscale set --exit-node=100.64.0.1 --exit-node-allow-lan-access=true'
  )
})

test('reuse selects the bound device even when another node has the app name', async () => {
  const result = await runCli(['up'], ['1'], ['flyvpn-ams-a'], 'reuse')
  expect(result.status).toBe(0)
  expect(result.calls.at(-1)).toBe(
    'tailscale set --exit-node=100.64.0.1 --exit-node-allow-lan-access=true'
  )
})

test.each(['mismatch', 'unapproved', 'unknown'] as const)(
  'does not select or suggest an exit node when verification fails (%s)',
  async (scenario) => {
    const result = await runCli(['up'], ['1'], ['flyvpn-ams-a'], scenario)
    expect(result.status).toBe(1)
    expect(result.output).toContain('Could not verify a selectable exit node')
    expect(result.output).not.toContain('tailscale set')
    expect(result.calls.some((call) => call.startsWith('tailscale set'))).toBe(false)
  }
)
