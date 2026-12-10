#!/usr/bin/env node
// Standalone CLI diagnostic tool for Mission Pilot Environment Doctor (`npm run doctor`).
import { resolve } from 'node:path'
import { formatEnvironmentDoctorText, runEnvironmentDoctor } from '../platform.js'

const args = process.argv.slice(2)
const jsonMode = args.includes('--json')
const cwdArgIdx = args.findIndex(arg => arg === '--cwd')
const targetCwd = cwdArgIdx >= 0 && args[cwdArgIdx + 1]
  ? resolve(args[cwdArgIdx + 1])
  : process.cwd()

const report = await runEnvironmentDoctor(null, { cwd: targetCwd, force: true })

if (jsonMode) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} else {
  process.stdout.write(`${formatEnvironmentDoctorText(report)}\n`)
}

if (report.overall === 'error') {
  process.exitCode = 1
}
