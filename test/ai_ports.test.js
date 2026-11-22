import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
test('admin discovers AI with legacy port files and validates overrides', t => {
   const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fracto-ai-ports-'))
   t.after(() => fs.rmSync(directory, {recursive: true, force: true}))
   const file = path.join(directory, 'ports.json')
   fs.writeFileSync(file, JSON.stringify({ports: {main: 3001, data: 3002, asset: 3003, tiles: 3004, admin: 3005, ui: 3006}}))
   const run = overrides => {
      const env = {...process.env}
      for (const name of Object.keys(env)) {
         if (/^FRACTO_(SERVER|DATA|ASSET|TILES|ADMIN|UI|AI)_PORT$/.test(name)) delete env[name]
      }
      return spawnSync(process.execPath, ['--input-type=module', '-e',
         "import {get_ports} from './handlers/ports.js'; process.stdout.write(JSON.stringify(get_ports().ports))",
      ], {cwd: path.resolve(import.meta.dirname, ".."), env: {...env, FRACTO_PORTS_FILE: file, ...overrides}, encoding: 'utf8'})
   }
   let result = run({})
   assert.equal(result.status, 0, result.stderr)
   assert.equal(JSON.parse(result.stdout).ai, 3007)
   result = run({FRACTO_AI_PORT: '3107'})
   assert.equal(result.status, 0, result.stderr)
   assert.equal(JSON.parse(result.stdout).ai, 3107)
   result = run({FRACTO_AI_PORT: '3002'})
   assert.notEqual(result.status, 0)
   assert.match(result.stderr, /Invalid or duplicate service ports/)
})
