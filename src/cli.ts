#!/usr/bin/env bun

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { isIPv4, isIPv6 } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stdin as input, stdout as output } from 'node:process'
import { createInterface } from 'node:readline/promises'

const APP_PREFIX = 'flyvpn-'
const TS_STATE_DIR = '/var/lib/tailscale'
const TS_SOCKET = '/var/run/tailscale/tailscaled.sock'
const EXIT_NODE_WAIT_MS = 60_000
const EXIT_NODE_POLL_MS = 2_000
const MAX_MONTHLY_COMPUTE_USD = 5

// https://fly.io/pricing-update/, checked 2026-09-29.
// flyctl lists regions but does not expose their compute prices.
const REGION_VM_BUDGETS: Record<string, { memoryMb: 256 | 512; monthlyComputeUsd: number }> = {
  ams: { memoryMb: 512, monthlyComputeUsd: 3.84 },
  arn: { memoryMb: 512, monthlyComputeUsd: 3.84 },
  cdg: { memoryMb: 512, monthlyComputeUsd: 4.19 },
  dfw: { memoryMb: 512, monthlyComputeUsd: 4.62 },
  ewr: { memoryMb: 512, monthlyComputeUsd: 3.69 },
  fra: { memoryMb: 512, monthlyComputeUsd: 4.26 },
  gru: { memoryMb: 256, monthlyComputeUsd: 3.54 },
  iad: { memoryMb: 512, monthlyComputeUsd: 3.69 },
  jnb: { memoryMb: 512, monthlyComputeUsd: 4.81 },
  lax: { memoryMb: 512, monthlyComputeUsd: 4.43 },
  lhr: { memoryMb: 512, monthlyComputeUsd: 4.19 },
  nrt: { memoryMb: 512, monthlyComputeUsd: 4.83 },
  ord: { memoryMb: 512, monthlyComputeUsd: 4.62 },
  sin: { memoryMb: 512, monthlyComputeUsd: 4.69 },
  sjc: { memoryMb: 512, monthlyComputeUsd: 4.4 },
  syd: { memoryMb: 512, monthlyComputeUsd: 4.69 },
  yyz: { memoryMb: 512, monthlyComputeUsd: 4.12 },
}

type Region = {
  code: string
  name: string
  vm: (typeof REGION_VM_BUDGETS)[string]
}

type Peer = {
  ID?: string
  ExitNodeOption?: boolean
  TailscaleIPs?: string[]
}

const { TS_AUTHKEY, ...childEnv } = Bun.env
const [command = 'up', ...options] = Bun.argv.slice(2)
const helpFlags = ['--help', '-h']

try {
  if (
    (options.length === 0 && (command === 'help' || helpFlags.includes(command))) ||
    (options.length === 1 &&
      (command === 'up' || command === 'down') &&
      helpFlags.includes(options[0]))
  ) {
    console.log(
      'flyvpn\n\nCommands:\n  up         Create or reuse a Fly exit node and use it locally\n  up --new   Create a new exit node and keep existing ones\n  down       Destroy a flyvpn Fly app; choose when multiple exist'
    )
  } else if (
    command === 'up' &&
    (options.length === 0 || (options.length === 1 && options[0] === '--new'))
  ) {
    await up({ newMachine: options.length === 1 })
  } else if (command === 'down' && options.length === 0) {
    await down()
  } else {
    throw new Error('Invalid command or arguments. Run bun src/cli.ts --help for usage.')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

function requireCommand(name: string) {
  if (!Bun.which(name)) throw new Error(`Missing required command: ${name}`)
}

function menuIndex(answer: string) {
  return /^\d+$/.test(answer) ? Number(answer) : NaN
}

async function up({ newMachine }: { newMachine: boolean }) {
  ;['fly', 'tailscale'].forEach(requireCommand)

  const regions = parseResponseList<{
    code?: string
    Code?: string
    name?: string
    Name?: string
  }>(run(['fly', 'platform', 'regions', '--json']).stdout, 'regions')
    .flatMap((row): Region[] => {
      const code = row.code ?? row.Code
      const name = row.name ?? row.Name
      if (!code || !name) return []

      const vm = REGION_VM_BUDGETS[code]
      return vm && vm.monthlyComputeUsd < MAX_MONTHLY_COMPUTE_USD ? [{ code, name, vm }] : []
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  if (regions.length === 0)
    throw new Error('Fly returned no regions with a reviewed price under $5.')

  console.log('Available Fly regions:')
  regions.forEach((region, index) => {
    console.log(
      `${String(index + 1).padStart(2, ' ')}. ${region.code} - ${region.name} (1x/${region.vm.memoryMb} MB, ~$${region.vm.monthlyComputeUsd.toFixed(2)}/month)`
    )
  })

  const rl = createInterface({ input, output })
  let region: Region | null = null

  try {
    while (!region) {
      const answer = (await rl.question('Select a region by number: ')).trim()
      const index = menuIndex(answer)

      if (Number.isInteger(index) && index >= 1 && index <= regions.length) {
        region = regions[index - 1]
      } else {
        console.log(`Enter a number between 1 and ${regions.length}.`)
      }
    }
  } finally {
    rl.close()
  }

  const appNames = getFlyvpnAppNames()
  const reusableAppName = newMachine
    ? null
    : (appNames.find((name) => name.startsWith(`${APP_PREFIX}${region.code}-`)) ?? null)
  const appNamesToDestroy = newMachine ? [] : appNames.filter((name) => name !== reusableAppName)
  const appName =
    reusableAppName ?? `${APP_PREFIX}${region.code}-${Math.random().toString(36).slice(2, 8)}`
  const authKey = reusableAppName === null ? TS_AUTHKEY?.trim() : null

  if (reusableAppName === null && !authKey) {
    throw new Error('Set TS_AUTHKEY before running `flyvpn up`.')
  }

  if (appNamesToDestroy.length > 0) {
    if (run(['tailscale', 'set', '--exit-node='], true).exitCode === 0) {
      console.log('Cleared the local Tailscale exit node.')
    }

    await destroyFlyvpnApps(appNamesToDestroy)
  }

  if (reusableAppName !== null) {
    console.log(`Reusing ${appName} in ${region.code} (${region.name})...`)
    await runInherited([
      'fly',
      'scale',
      'vm',
      'shared-cpu-1x',
      `--vm-memory=${region.vm.memoryMb}`,
      '-a',
      appName,
    ])
    await runInherited(['fly', 'scale', 'count', '1', '-a', appName, '-y'])
  }

  if (authKey) {
    const tempDir = mkdtempSync(join(tmpdir(), 'flyvpn-'))
    const configPath = join(tempDir, 'fly.toml')
    const startupCommand = [
      'set -eu',
      `mkdir -p /var/run/tailscale ${TS_STATE_DIR}`,
      'echo 1 > /proc/sys/net/ipv4/ip_forward',
      'echo 1 > /proc/sys/net/ipv6/conf/all/forwarding',
      'iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE',
      'ip6tables -t nat -A POSTROUTING -o eth0 -j MASQUERADE',
      `/usr/local/bin/tailscaled --statedir=${TS_STATE_DIR} --socket=${TS_SOCKET} --port=41641 & TAILSCALED_PID=$!`,
      `until [ -S ${TS_SOCKET} ]; do sleep 0.1; done`,
      `until /usr/local/bin/tailscale --socket=${TS_SOCKET} up --authkey=\${TS_AUTHKEY} --hostname=\${TS_HOSTNAME} --advertise-exit-node --advertise-connector; do sleep 0.1; done`,
      'wait "$TAILSCALED_PID"',
    ].join('; ')

    try {
      writeFileSync(
        configPath,
        `app = ${JSON.stringify(appName)}
primary_region = ${JSON.stringify(region.code)}

[build]
  image = "tailscale/tailscale:stable"

[deploy]
  strategy = "immediate"

[env]
  TS_HOSTNAME = ${JSON.stringify(appName)}

[experimental]
  entrypoint = ["/bin/sh", "-lc"]
  cmd = [${JSON.stringify(startupCommand)}]

[[vm]]
  cpu_kind = "shared"
  cpus = 1
  memory_mb = ${region.vm.memoryMb}
`
      )

      console.log(`Creating ${appName} in ${region.code} (${region.name})...`)

      await runInherited(['fly', 'apps', 'create', appName])
      const staged = Bun.spawnSync(
        ['fly', 'secrets', 'set', 'TS_AUTHKEY=-', '-a', appName, '--stage'],
        {
          env: childEnv,
          stdin: Buffer.from(authKey),
          stdout: 'ignore',
          stderr: 'ignore',
        }
      )
      if (staged.exitCode !== 0) throw new Error(`Failed to stage TS_AUTHKEY (${staged.exitCode})`)
      await runInherited(
        ['fly', 'deploy', '--ha=false', '--config', configPath, '-a', appName],
        tempDir
      )
    } finally {
      rmSync(tempDir, { force: true, recursive: true })
    }
  }

  const deadline = Date.now() + EXIT_NODE_WAIT_MS
  let exitNodeTarget: string | undefined
  while (!exitNodeTarget) {
    const deviceID = getMachineDeviceID(appName)
    if (deviceID) {
      const status = JSON.parse(run(['tailscale', 'status', '--json']).stdout) as {
        Peer?: Record<string, Peer>
      }
      const peer = Object.values(status.Peer ?? {}).find(
        (node) => node.ID === deviceID && node.ExitNodeOption === true
      )
      const ips = peer?.TailscaleIPs ?? []
      exitNodeTarget = ips.find(isIPv4) ?? ips.find(isIPv6)
    }
    if (exitNodeTarget || Date.now() >= deadline) break
    await Bun.sleep(EXIT_NODE_POLL_MS)
  }

  if (!exitNodeTarget) {
    throw new Error(
      `Could not verify a selectable exit node for ${appName} within 60s. Check the Fly Machine and Tailscale approval.`
    )
  }

  const result = run(
    ['tailscale', 'set', `--exit-node=${exitNodeTarget}`, '--exit-node-allow-lan-access=true'],
    true
  )

  console.log('')
  console.log(`Fly app: ${appName}`)

  if (result.exitCode === 0) {
    console.log(`Local Tailscale is now using ${exitNodeTarget} as the exit node.`)
    return
  }

  console.log(`Could not switch your local client to ${exitNodeTarget} automatically.`)
  if (result.stdout) console.log(result.stdout)
  if (result.stderr) console.log(result.stderr)
  console.log(
    `Run this yourself: tailscale set --exit-node=${exitNodeTarget} --exit-node-allow-lan-access=true`
  )
}

async function down() {
  ;['fly', 'tailscale'].forEach(requireCommand)

  const appNames = getFlyvpnAppNames()

  let appName = appNames[0]

  if (appNames.length > 1) {
    console.log('Available flyvpn Fly apps:')
    appNames.forEach((name, index) => {
      console.log(`${index + 1}. ${name}`)
    })

    const rl = createInterface({ input, output })
    try {
      while (true) {
        const answer = (await rl.question('Select an app to delete by number: ')).trim()
        const index = menuIndex(answer)
        if (Number.isInteger(index) && index >= 1 && index <= appNames.length) {
          appName = appNames[index - 1]
          break
        }
        console.log(`Enter a number between 1 and ${appNames.length}.`)
      }
    } finally {
      rl.close()
    }
  }

  if (run(['tailscale', 'set', '--exit-node='], true).exitCode === 0) {
    console.log('Cleared the local Tailscale exit node.')
  }

  if (appNames.length === 0) {
    console.log('No flyvpn Fly apps found.')
    return
  }

  await destroyFlyvpnApps([appName])

  console.log('')
  console.log('Fly cleanup complete.')
}

function getFlyvpnAppNames() {
  return parseResponseList<{
    name?: string
    Name?: string
    AppName?: string
  }>(run(['fly', 'apps', 'list', '--json']).stdout, 'apps')
    .map((row) => row.name ?? row.Name ?? row.AppName)
    .filter((name): name is string => typeof name === 'string' && name.startsWith(APP_PREFIX))
    .sort()
}

function getMachines(appName: string) {
  const machinesResult = run(['fly', 'machine', 'list', '-a', appName, '--json'], true)
  return machinesResult.exitCode !== 0 || !machinesResult.stdout
    ? []
    : parseResponseList<{
        id?: string
        ID?: string
        state?: string
        State?: string
      }>(machinesResult.stdout, 'machines')
}

function getMachineDeviceID(appName: string) {
  const running = getMachines(appName).filter(
    (machine) => (machine.state ?? machine.State) === 'started'
  )
  const id = running[0]?.id ?? running[0]?.ID
  if (running.length !== 1 || !id) return

  const result = run(
    [
      'fly',
      'machine',
      'exec',
      '-a',
      appName,
      '--json',
      id,
      `/usr/local/bin/tailscale --socket=${TS_SOCKET} status --json --peers=false`,
    ],
    true
  )
  if (result.exitCode !== 0 || !result.stdout) return

  const exec = JSON.parse(result.stdout) as { exit_code?: number; stdout?: string }
  if (exec.exit_code || !exec.stdout) return

  const status = JSON.parse(exec.stdout) as { Self?: { ID?: string } }
  const deviceID = status.Self?.ID
  if (typeof deviceID === 'string' && deviceID.trim()) return deviceID
}

async function destroyFlyvpnApps(appNames: string[]) {
  console.log(`Destroying ${appNames.length} app(s)...`)

  for (const appName of appNames) {
    console.log(`- ${appName}`)

    for (const machine of getMachines(appName)) {
      const id = machine.id ?? machine.ID ?? null
      const state = machine.state ?? machine.State ?? null
      if (!id || !state) continue

      if (state !== 'started') {
        await runInherited(['fly', 'machine', 'start', '-a', appName, id])
      }

      const result = run(
        [
          'fly',
          'machine',
          'exec',
          '-a',
          appName,
          id,
          '/bin/sh -lc "tailscale --socket=/tmp/tailscaled.sock logout || tailscale --socket=/var/run/tailscale/tailscaled.sock logout || tailscale logout"',
        ],
        true
      )
      if (result.exitCode === 0) {
        console.log(`  logged out Tailscale on machine ${id}`)
      } else {
        console.log(`  could not log out Tailscale on machine ${id}`)
        if (result.stdout) console.log(result.stdout)
        if (result.stderr) console.log(result.stderr)
      }
    }

    await runInherited(['fly', 'apps', 'destroy', appName, '-y'])
  }
}

function parseResponseList<T>(stdout: string, fallbackKey: string): T[] {
  const data = JSON.parse(stdout) as unknown
  if (Array.isArray(data)) return data as T[]
  if (typeof data !== 'object' || data === null) return []

  const list = (data as Record<string, unknown>)[fallbackKey]
  return Array.isArray(list) ? (list as T[]) : []
}

function run(args: string[], allowFailure = false, cwd?: string) {
  const proc = Bun.spawnSync(args, {
    env: childEnv,
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stdout = new TextDecoder().decode(proc.stdout).trim()
  const stderr = new TextDecoder().decode(proc.stderr).trim()
  const exitCode = proc.exitCode

  if (exitCode !== 0 && !allowFailure) {
    const lines = [`Command failed (${exitCode}): ${args.join(' ')}`]
    if (stdout) lines.push(`stdout: ${stdout}`)
    if (stderr) lines.push(`stderr: ${stderr}`)
    throw new Error(lines.join('\n'))
  }

  return { stdout, stderr, exitCode }
}

async function runInherited(args: string[], cwd?: string) {
  const proc = Bun.spawn(args, {
    env: childEnv,
    cwd,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })

  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${args.join(' ')}`)
  }
}
