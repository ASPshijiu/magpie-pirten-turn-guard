import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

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
  // The desktop keeps an open index.html frame alive until its URL changes.
  assert.equal(pkg.magpie.page.file, 'page/providers.html')
  const html = await read(pkg.magpie.page.file)
  assert.equal(pkg.magpie.options.queueHandoff, true)
  assert.equal(pkg.magpie.options.stopOnRejection, true)
  assert.equal(pkg.magpie.options.tabMode, undefined)
  for (const [key, id] of [['rewriteToolCalls', 'rewrite-tool-calls'], ['rewriteReplies', 'rewrite-replies']]) {
    assert.equal(pkg.magpie.options[key], false)
    assert.match(html, new RegExp('<input id="' + id + '" type="checkbox" role="switch">'))
  }
  for (const [key, id, label] of [
    ['protectTools', 'protect-tools', '加强工具结果脱敏'],
    ['protectSubagents', 'protect-subagents', '加强子代理消息脱敏']
  ]) {
    assert.equal(pkg.magpie.options[key], true)
    assert.match(html, new RegExp('id="privacy-panel"[\\s\\S]*?<span>' + label +
      '</span>\\s*<input id="' + id + '" type="checkbox" role="switch" checked>'))
  }
  assert.equal(pkg.magpie.options.protectMagpie, false)
  assert.match(html, /id="privacy-panel"[\s\S]*?加强 Magpie 脱敏\s*<\/span>\s*<input id="protect-magpie" type="checkbox" role="switch">/)
  for (const name of ['handoff', 'review', 'privacy']) {
    assert.ok(html.includes('aria-controls="' + name + '-panel"'))
    assert.ok(html.includes('role="tabpanel" aria-labelledby="' + name + '-tab"'))
  }
  assert.match(html, /<details id="provider-choices"[^>]* hidden>/)
  assert.match(html, /所有子代理都记录，只有勾选的供应商才会自动补审/)
  assert.match(html, /2 次有效提问和 15 次助手回复/)
  assert.doesNotMatch(html, /tabMode|新标签页/)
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
test('privacy help starts collapsed and explains each switch in display order', async () => {
  const html = await read(JSON.parse(await read('package.json')).magpie.page.file)
  const panel = html.match(/<section id="privacy-panel"[^>]*>([\s\S]*?)<\/section>/)[1]
  const labels = [...panel.matchAll(/<span>([^<]+)<\/span>/g)].map(match => match[1])
  const help = panel.match(/<\/label>\s*<details class="privacy-help">\s*<summary>[^<]+<\/summary>([\s\S]*?)<\/details>/)
  assert.ok(help, 'collapsed help below the switches')
  const entries = [...help[1].matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([\s\S]+?)<\/dd>/g)]
  assert.deepEqual(entries.map(entry => entry[1]), labels)
  assert.match(entries[0][2], /返回结果/)
  assert.match(entries[1][2], /默认关闭.*调用参数/)
  assert.match(entries[2][2], /默认关闭.*回复/)
  assert.match(entries[3][2], /任务.*回传/)
  assert.match(entries[4][2], /占位符.*还原/)
})

async function settingsPage(initial, list, platform = 'Win32') {
  let focused, failSave = false
  const saved = []
  class Element {
    constructor(tag = 'div') {
      this.tag = tag
      this.children = []
      this.attributes = {}
      this.dataset = {}
      this.handlers = {}
      this.open = false
    }
    get childElementCount() { return this.children.length }
    addEventListener(type, handler) { this.handlers[type] = handler }
    setAttribute(name, value) { this.attributes[name] = value }
    getAttribute(name) { return this.attributes[name] }
    querySelectorAll(selector) {
      return this.children.filter(child => selector === 'button'
        ? child.tag === 'button' : child.getAttribute('role') === 'tab')
    }
    querySelector(selector) { return this.children.find(child => child.tag === selector) }
    append(child) {
      if (child.parentElement) {
        const siblings = child.parentElement.children
        siblings.splice(siblings.indexOf(child), 1)
      }
      this.children.push(child)
      child.parentElement = this
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null
      this.children = []
      for (const child of children) this.append(child)
    }
    focus() { focused = this }
  }
  const elements = new Map()
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  element('fieldset').disabled = true
  element('#provider-choices').append(new Element('summary'))
  for (const name of ['handoff', 'review', 'privacy']) {
    const tab = element('#' + name + '-tab')
    tab.tag = 'button'
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', name + '-panel')
    element('.settings-tabs').append(tab)
    element('#' + name + '-panel').hidden = name !== 'handoff'
  }
  const magpie = {ready: Promise.resolve(), read: async () => list, options: {
    get: async () => initial,
    set: async next => {
      if (failSave) throw new Error('save-failed')
      saved.push(JSON.parse(JSON.stringify(next)))
    }
  }}
  const script = await read('page/settings.js')
  await runInNewContext(script, {document: {
    querySelector: element, createElement: tag => new Element(tag)
  }, magpie, navigator:{platform}})
  return {
    element, saved,
    failSaving() { failSave = true },
    focused: () => focused,
    button: id => [...element('#providers').children, ...element('#available-providers').children]
      .find(button => button.dataset.provider === id)
  }
}

test('Mac 桌面端单独开启，保留原有 Belay 空闲时间、供应商和目标开关',async()=>{
  const initial={providers:['pirten','2'],enabled:true,delaySeconds:5,askBranch:true,continueGoal:false,
    archiveOriginal:true,belay:true,deleteBelayOriginal:true,archiveClosedBelay:true,belayIdleMinutes:5}
  const page=await settingsPage(initial,[],'MacIntel')
  assert.equal(page.element('#desktop').checked,false)
  page.element('#desktop').checked=true
  page.element('fieldset').handlers.change()
  const saved=page.saved.at(-1)
  assert.equal(saved.desktop,true)
  for (const [key,value] of Object.entries(initial)) assert.deepEqual(saved[key],value,key)
  const loaded=await settingsPage(saved,[],'MacIntel')
  assert.equal(loaded.element('#desktop').checked,true)
  assert.equal(loaded.element('#belayIdleMinutes').value,'5')
})

test('feature buttons switch panels and support keyboard navigation without saving options', async () => {
  const page = await settingsPage({providers: []}, [])
  const handoff = page.element('#handoff-tab')
  const review = page.element('#review-tab')
  const privacy = page.element('#privacy-tab')
  review.handlers.click()
  assert.equal(page.element('#handoff-panel').hidden, true)
  assert.equal(page.element('#review-panel').hidden, false)
  assert.equal(page.element('#privacy-panel').hidden, true)
  assert.equal(review.getAttribute('aria-selected'), 'true')
  const press = (tab, key) => tab.handlers.keydown({key, preventDefault() {}})
  press(review, 'End')
  assert.equal(page.focused(), privacy)
  assert.equal(page.element('#privacy-panel').hidden, false)
  press(privacy, 'ArrowRight')
  assert.equal(page.focused(), handoff)
  press(handoff, 'ArrowLeft')
  assert.equal(page.focused(), privacy)
  press(privacy, 'Home')
  assert.equal(page.focused(), handoff)
  assert.equal(handoff.tabIndex, 0)
  assert.equal(review.tabIndex, -1)
  assert.equal(privacy.tabIndex, -1)
  assert.equal(page.saved.length, 0)
})

test('local masking follows the old value while rewriting model output stays off until chosen', async () => {
  const ids = ['#protect-tools', '#rewrite-tool-calls', '#rewrite-replies', '#protect-subagents']
  const states = page => ids.map(id => page.element(id).checked)
  for (const legacy of [{}, {protectTools:true, protectReplies:true}, {protectTools:false}]) {
    let page = await settingsPage({providers:['p2'], ...legacy}, [])
    const tools = legacy.protectTools !== false
    const expected = [tools, false, false, tools]
    assert.deepEqual(states(page), expected)
    for (const [index, id] of ids.entries()) {
      expected[index] = !expected[index]
      page.element(id).checked = expected[index]
      page.element('fieldset').handlers.change()
      await new Promise(resolve => setImmediate(resolve))
      const saved = page.saved.at(-1)
      assert.deepEqual([saved.protectTools, saved.rewriteToolCalls, saved.rewriteReplies, saved.protectSubagents], expected)
      page = await settingsPage(saved, [])
      assert.deepEqual(states(page), expected)
    }
    page.failSaving()
    page.element('#rewrite-replies').checked = !expected[2]
    page.element('fieldset').handlers.change()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(states(page), expected)
  }
})

test('Magpie masking is opt-in, persists independently and rolls back a failed save', async () => {
  const original = {providers:['pirten','p2'], enabled:false, protectTools:false,
    delaySeconds:3, tabMode:'auto', idleReview:true, reviewSince:123, reviewRepo:'D:\\work'}
  const page = await settingsPage(original, [])
  const control = page.element('#protect-magpie')
  assert.equal(control.checked, false)
  control.checked = true
  page.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  const saved = page.saved.at(-1)
  const {tabMode, ...kept} = original
  assert.deepEqual(saved, {...kept, askBranch:false, queueHandoff:true, stopOnRejection:true,
    rewriteToolCalls:false, rewriteReplies:false, protectSubagents:false, protectMagpie:true})
  const loaded = await settingsPage(saved, [])
  const toggle = loaded.element('#protect-magpie')
  assert.equal(toggle.checked, true)
  loaded.failSaving()
  toggle.checked = false
  loaded.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(toggle.checked, true)
  assert.equal(loaded.element('output').value, '保存失败，请重试。')
  control.checked = false
  page.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.saved.at(-1).protectMagpie, false)
})

test('adding the first provider keeps the tracking start time for existing children', async () => {
  const page = await settingsPage({providers:[], idleReview:true, reviewSince:123}, [{id:'p2'}])
  await page.button('p2').handlers.click()
  assert.equal(page.saved.at(-1).reviewSince, 123)
})

test('unselected providers stay collapsed and move between lists only after a successful save', async () => {
  const page = await settingsPage({providers: ['pirten'], protectTools: true, delaySeconds: 3},
    [{id: 'pirten'}, {id: 'p2', name: 'P2'}])
  const selected = page.element('#providers')
  const available = page.element('#available-providers')
  const choices = page.element('#provider-choices')
  assert.deepEqual(selected.children.map(button => button.dataset.provider), ['pirten'])
  assert.deepEqual(available.children.map(button => button.dataset.provider), ['p2'])
  assert.equal(choices.open, false)
  assert.equal(choices.hidden, false)
  choices.open = true
  await page.button('p2').handlers.click()
  assert.equal(page.button('p2').parentElement, selected)
  assert.deepEqual(page.saved.at(-1).providers, ['pirten', 'p2'])
  assert.equal(page.saved.at(-1).protectTools, true)
  assert.equal(choices.hidden, true)
  assert.equal(choices.open, false)
  await page.button('p2').handlers.click()
  assert.equal(page.button('p2').parentElement, available)
  assert.equal(choices.open, false)
  assert.equal(page.focused(), choices.querySelector('summary'))
  page.failSaving()
  await page.button('pirten').handlers.click()
  assert.equal(page.button('pirten').parentElement, selected)
  assert.equal(page.element('output').value, '保存失败，请重试。')
  assert.equal(page.element('fieldset').disabled, false)
})

test('empty and legacy selections preserve provider identity and discoverability', async () => {
  const empty = await settingsPage({providers: []}, [{id: 'p2'}])
  assert.equal(empty.element('#selected-empty').hidden, false)
  assert.equal(empty.element('#provider-choices').open, false)
  empty.element('#provider-choices').open = true
  await empty.button('p2').handlers.click()
  assert.equal(empty.element('#selected-empty').hidden, true)
  assert.deepEqual(empty.saved.at(-1).providers, ['p2'])
  const legacy = await settingsPage({provider: 'old-provider'}, [{id: 'p2'}])
  assert.equal(legacy.button('old-provider').parentElement, legacy.element('#providers'))
  assert.equal(legacy.button('old-provider').textContent, 'old-provider')
  await legacy.button('p2').handlers.click()
  assert.deepEqual(legacy.saved.at(-1).providers, ['old-provider', 'p2'])
  assert.equal(Object.hasOwn(legacy.saved.at(-1), 'provider'), false)
})

test('resuming after a stop saves a later timestamp without touching other options', async () => {
  const page = await settingsPage({providers: ['pirten'], delaySeconds: 3}, [])
  const before = Date.now()
  await page.element('#resumeStopped').handlers.click()
  const saved = page.saved.at(-1)
  assert.ok(saved.resumeAfterStop >= before)
  assert.equal(saved.delaySeconds, 3)
})
