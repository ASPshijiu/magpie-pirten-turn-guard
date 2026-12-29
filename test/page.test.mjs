import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = file => readFile(new URL(file, root), 'utf8')

test('Mac goal continuation is independent of archiving and opt-in',async()=>{
  const pkg=JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.options.continueGoal,false)
  const page=await read('page/index.html')
  assert.match(page,/<label class="mac">\s*<span>自动接续目标模式（\/goal）<\/span>\s*<input id="continueGoal" type="checkbox" role="switch">/)
  const js=await read('page/settings.js')
  assert.match(js,/continueGoal\.checked = options\.continueGoal === true/)
  assert.match(js,/continueGoal: continueGoal\.checked/)
  assert.match(js,/continueGoal\.disabled = !enabled.checked/)
})

test('automatic archive is a separate, opt-in Mac setting', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.options.archiveOriginal,false)
  const page = await read('page/index.html')
  assert.match(page,/<label class="mac">\s*<span>接续成功后自动归档原对话<\/span>\s*<input id="archiveOriginal" type="checkbox" role="switch">/)
  const js = await read('page/settings.js')
  assert.match(js,/archiveOriginal\.checked = options\.archiveOriginal === true/)
  assert.match(js,/archiveOriginal: archiveOriginal\.checked/)
  assert.match(js,/archiveOriginal\.disabled = !enabled\.checked/)
})

test('the desktop sidebar can still load either cached entry after a plugin upgrade', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.page.file, 'page/index.html')
  const html = await read(pkg.magpie.page.file)
  // Magpie retains the parsed sidebar URL while resolving files from the live package.
  for (const entry of ['page/index.html', 'page/providers.html']) {
    assert.ok(pkg.files.includes(entry), entry)
    assert.equal(await read(entry), html, entry)
  }
  const resources = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1])
  assert.ok(resources.includes('_magpie/bridge.js'))
  for (const resource of resources) {
    if (resource === '_magpie/bridge.js') continue
    const file = 'page/' + resource
    assert.ok(pkg.files.includes(file), file)
    assert.ok((await read(file)).trim(), file)
  }
})

test('the installed file set contains every module needed by the gateway entrypoints', async () => {
  const pkg = JSON.parse(await read('package.json'))
  const queue = new Set([pkg.magpie.hooks,pkg.magpie.middleware])
  for (const name of queue) {
    assert.ok(pkg.files.includes(name.slice(2)), name)
    for (const [,dependency] of (await read(name)).matchAll(/from ['"](\.\/[^'"]+)['"]/g)) {
      queue.add(dependency)
    }
  }
})
