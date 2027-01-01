import { spawnSync } from 'node:child_process'
const win = process.platform === 'win32'
const result = spawnSync(win ? 'py' : 'python3', [...(win ? ['-3'] : []), '-B', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'], {stdio:'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
