const onMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)
document.querySelectorAll?.(onMac ? '.windows' : '.mac').forEach(item => { item.hidden = true })
if (onMac) document.querySelector('h1').textContent = 'Pirten百轮守护 · Mac'
const desktop = document.querySelector('#desktop')
const belay = document.querySelector('#belay')
const deleteBelayOriginal = document.querySelector('#deleteBelayOriginal')
const archiveClosedBelay = document.querySelector('#archiveClosedBelay')
const belayIdleMinutes = document.querySelector('#belayIdleMinutes')
const continueGoal = document.querySelector('#continueGoal')
const archiveOriginal = document.querySelector('#archiveOriginal')
const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const protectTools = document.querySelector('#protect-tools')
const rewriteToolCalls = document.querySelector('#rewrite-tool-calls')
const rewriteReplies = document.querySelector('#rewrite-replies')
const queueHandoff = document.querySelector('#queueHandoff')
const stopOnRejection = document.querySelector('#stopOnRejection')
const resumeStopped = document.querySelector('#resumeStopped')
const protectSubagents = document.querySelector('#protect-subagents')
const protectMagpie = document.querySelector('#protect-magpie')
const idleReview = document.querySelector('#idleReview')
const reviewRepo = document.querySelector('#reviewRepo')
const askBranch = document.querySelector('#askBranch')
const providers = document.querySelector('#providers')
const availableProviders = document.querySelector('#available-providers')
const providerChoices = document.querySelector('#provider-choices')
const selectedEmpty = document.querySelector('#selected-empty')
const providerStatus = document.querySelector('#provider-status')
const retryProviders = document.querySelector('#retry-providers')
const delay = document.querySelector('#delay')
const status = document.querySelector('output')
const tabs = [...document.querySelector('.settings-tabs').querySelectorAll('[role="tab"]')].filter(tab => !tab.hidden)
let options = {}

function selectTab(next) {
  for (const tab of tabs) {
    const active = tab === next
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    document.querySelector('#' + tab.getAttribute('aria-controls')).hidden = !active
  }
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab))
  tab.addEventListener('keydown', event => {
    let next
    switch (event.key) {
      case 'ArrowRight':
        next = tabs[(index + 1) % tabs.length]
        break
      case 'ArrowLeft':
        next = tabs[(index + tabs.length - 1) % tabs.length]
        break
      case 'Home':
        next = tabs[0]
        break
      case 'End':
        next = tabs.at(-1)
        break
      default:
        return
    }
    event.preventDefault()
    selectTab(next)
    next.focus()
  })
}

function selected() {
  return new Set(Array.isArray(options.providers) ? options.providers : [options.provider].filter(Boolean))
}

function render() {
  enabled.checked = options.enabled !== false
  if (desktop) {
    desktop.checked = options.desktop === true
    desktop.disabled = !enabled.checked
  }
  if (belay) belay.checked = options.belay === true
  if (deleteBelayOriginal) {
    deleteBelayOriginal.checked = options.deleteBelayOriginal === true && belay.checked
    deleteBelayOriginal.disabled = !enabled.checked || !belay.checked
  }
  if (archiveClosedBelay) {
    archiveClosedBelay.checked = options.archiveClosedBelay === true && belay.checked
    archiveClosedBelay.disabled = !enabled.checked || !belay.checked
  }
  if (belayIdleMinutes) {
    belayIdleMinutes.value = String([5,15,30,60].includes(options.belayIdleMinutes) ? options.belayIdleMinutes : 0)
    belayIdleMinutes.disabled = !enabled.checked || !belay.checked || !deleteBelayOriginal.checked
  }
  continueGoal.checked = options.continueGoal === true
  continueGoal.disabled = !enabled.checked
  archiveOriginal.checked = options.archiveOriginal === true
  archiveOriginal.disabled = !enabled.checked
  const tools = options.protectTools !== false
  if (protectTools) protectTools.checked = tools
  if (rewriteToolCalls) rewriteToolCalls.checked = options.rewriteToolCalls === true
  if (rewriteReplies) rewriteReplies.checked = options.rewriteReplies === true
  queueHandoff.checked = options.queueHandoff !== false
  stopOnRejection.checked = options.stopOnRejection !== false
  if (protectSubagents) protectSubagents.checked = options.protectSubagents ?? tools
  if (protectMagpie) protectMagpie.checked = options.protectMagpie === true
  if (idleReview) idleReview.checked = options.idleReview === true
  if (reviewRepo) reviewRepo.value = options.reviewRepo || ''
  askBranch.checked = options.askBranch === true
  askBranch.disabled = !enabled.checked
  delay.value = String(options.delaySeconds || 1)
  queueHandoff.disabled = !enabled.checked
  delay.disabled = !enabled.checked
  const ids = selected()
  for (const button of [...providers.querySelectorAll('button'), ...availableProviders.querySelectorAll('button')]) {
    const active = ids.has(button.dataset.provider)
    button.setAttribute('aria-pressed', String(active))
    const list = active ? providers : availableProviders
    if (button.parentElement !== list) list.append(button)
  }
  selectedEmpty.hidden = providers.childElementCount > 0
  providerChoices.hidden = availableProviders.childElementCount === 0
  if (providerChoices.hidden) providerChoices.open = false
}

function showProviders(list) {
  const choices = new Map()
  for (const item of list) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][\w.-]*$/i.test(item.id)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    choices.set(item.id, name && name !== item.id ? `${name}（${item.id}）` : item.id)
  }
  for (const id of selected()) if (!choices.has(id)) choices.set(id, id)
  availableProviders.replaceChildren()
  providers.replaceChildren(...Array.from(choices, ([id, name]) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.provider = id
    button.textContent = name
    button.addEventListener('click', async () => {
      const ids = selected()
      if (!ids.delete(id)) ids.add(id)
      const next = { ...options, providers: [...ids] }
      if (next.idleReview && !next.reviewSince && ids.size) next.reviewSince = Date.now()
      delete next.provider
      await save(next)
      if (button.parentElement === availableProviders && !providerChoices.open) {
        providerChoices.querySelector('summary').focus()
      } else {
        button.focus()
      }
    })
    return button
  }))
  render()
  return choices.size
}

async function loadProviders() {
  retryProviders.hidden = true
  providerStatus.textContent = '正在读取供应商…'
  providerStatus.hidden = false
  try {
    const list = await magpie.read('providers:list')
    if (!Array.isArray(list)) throw new Error('invalid-provider-list')
    const count = showProviders(list)
    providerStatus.hidden = count > 0
    if (!count) providerStatus.textContent = 'Magpie 暂无供应商。'
  } catch {
    showProviders([])
    providerStatus.textContent = '供应商列表读取失败。'
    retryProviders.hidden = false
  }
}

async function init() {
  try {
    await magpie.ready
    options = { ...await magpie.options.get() }
    delete options.alerts
    delete options.quality
    render()
    fields.disabled = false
    await loadProviders()
  } catch {
    providerStatus.hidden = true
    status.value = '无法读取配置，请在 Magpie 插件页重新打开。'
  }
}

async function save(next) {
  if (fields.disabled) return
  fields.disabled = true
  try {
    await magpie.options.set(next)
    options = next
    status.value = '已保存'
  } catch {
    status.value = '保存失败，请重试。'
  } finally {
    render()
    fields.disabled = false
  }
}

fields.addEventListener('change', () => {
  const next = { ...options, enabled: enabled.checked, askBranch: askBranch.checked,
    protectTools: protectTools ? protectTools.checked : options.protectTools !== false,
    ...(onMac ? {desktop: desktop.checked, archiveOriginal: archiveOriginal.checked, continueGoal: continueGoal.checked,
      belay: belay.checked, deleteBelayOriginal: belay.checked && deleteBelayOriginal.checked,
      archiveClosedBelay: belay.checked && archiveClosedBelay.checked,
      belayIdleMinutes: belay.checked && deleteBelayOriginal.checked ? Number(belayIdleMinutes.value) : 0} : {}),
    delaySeconds: Number(delay.value), queueHandoff: queueHandoff.checked, stopOnRejection: stopOnRejection.checked }
  if (!onMac) delete next.tabMode
  if (rewriteToolCalls) next.rewriteToolCalls = rewriteToolCalls.checked
  if (rewriteReplies) next.rewriteReplies = rewriteReplies.checked
  if (protectSubagents) next.protectSubagents = protectSubagents.checked
  if (protectMagpie) next.protectMagpie = protectMagpie.checked
  if (!onMac && idleReview && reviewRepo) {
    next.idleReview = idleReview.checked
    next.reviewRepo = reviewRepo.value.trim().replace(/^(["'])(.+)\1$/, '$2')
    if (!next.idleReview) next.reviewSince = 0
    else if (!options.idleReview || !options.reviewSince) next.reviewSince = Date.now()
  }
  save(next)
})
retryProviders.addEventListener('click', loadProviders)
resumeStopped.addEventListener('click', () => save({ ...options, resumeAfterStop: Date.now() }))

init()
