import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function runCli(args: string[], answers = ['1'], apps = ['flyvpn-ams-a', 'flyvpn-fra-b']) {
  const dir = mkdtempSync(join(tmpdir(), 'flyvpn-test-'))
  try {
    const calls = join(dir, 'calls')
    writeFileSync(calls, '')
    for (const name of ['fly', 'tailscale']) {
      writeFileSync(
        join(dir, name),
        `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
case "$1 $2" in
  "platform regions") echo '[{"code":"ams","name":"Amsterdam"},{"code":"fra","name":"Frankfurt"}]' ;;
  "apps list") echo "$APPS" ;;
  "machine list") echo '[]' ;;
  "apps destroy"|"set --exit-node=") exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 }
      )
    }
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'cli.ts'), ...args], {
      cwd: dir,
      env: {
        PATH: dir,
        HOME: dir,
        APPS: JSON.stringify(apps.map((name) => ({ name }))),
        TS_AUTHKEY: 'test-only',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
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
      output,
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
