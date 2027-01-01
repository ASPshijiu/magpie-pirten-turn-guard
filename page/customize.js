// Magpie also serves older cached settings pages, so the editor is optional.
function createContinuationEditor(panel, save) {
  const find = id => panel.querySelector('#' + id)
  const groups = ['targets', 'triggers']
  const choices = group => [...panel.querySelectorAll('input[name="' + group + '"]')].filter(item => !item.parentElement.hidden)
  const switches = [...panel.querySelectorAll('input[role="switch"]')]
  const counts = [...panel.querySelectorAll('input[type="number"]')]
  const prompts = [...panel.querySelectorAll('textarea')]

  function number(input, value) {
    if (value === '' || value == null || !Number.isInteger(Number(value))) return Number(input.defaultValue)
    return Math.max(Number(input.min), Math.min(Number(input.max), Number(value)))
  }

  function scope(reset = false) {
    const patch = {}
    for (const group of groups) {
      patch[group] = choices(group).filter(input => reset ? input.defaultChecked : input.checked).map(input => input.value)
    }
    for (const input of switches) patch[input.id] = reset ? input.defaultChecked : input.checked
    for (const input of counts) patch[input.id] = number(input, reset ? input.defaultValue : input.value)
    return patch
  }

  function templates(reset = false) {
    const patch = {}
    for (const input of prompts) {
      const value = input.value.trim()
      patch[input.id] = reset || value === input.defaultValue ? '' : value
    }
    return patch
  }

  function preview() {
    const settings = scope()
    const total = settings.targets.length
    const triggers = settings.triggers.length
    const custom = templates()
    const selection = total === choices('targets').length ? '全部对象' : total + ' 类对象'
    const enabled = settings.triggers.includes('turn') && settings.targets.some(id => id !== 'subagent')
    const early = enabled && settings.preemptEnabled
    const limits = []
    if (find('preemptEnabled')) {
      find('preemptEnabled').disabled = !enabled
      find('preemptRounds').disabled = find('preemptCalls').disabled = !early
      if (early && settings.preemptRounds) limits.push(settings.preemptRounds + ' 轮')
      if (early && settings.preemptCalls) limits.push(settings.preemptCalls + ' 次')
    }
    const summary = limits.length ? limits.join(' / ') + ' 提前接续' : '仅报错'
    find('scope-summary').textContent = total && triggers ? selection + ' · ' + summary : '未选择'
    find('prompt-summary').textContent = custom.handoffPrompt || custom.subagentPrompt ? '自定义' : '默认'
    const common = {source: '示例会话', model: 'pirten/model', provider: 'pirten'}
    const main = custom.handoffPrompt || find('handoffPrompt').defaultValue
    const child = custom.subagentPrompt || find('subagentPrompt').defaultValue
    const brief = '…/brief.json'
    const children = '「Ada」见「…/children/agent.brief.json」'
    const expand = (text, values) => text.replace(/\{([a-z]+)\}/g, (token, name) =>
      Object.hasOwn(values, name) ? values[name] : token)
    find('main-preview').textContent = '【Pirten 自动接续 示例会话】' +
      (main.includes('{brief}') ? '' : '请用 UTF-8 读取「' + brief + '」。\n') +
      expand(main, {...common, brief, cwd: 'D:\\project', branch: 'main', turn: '示例轮次', time: '2027-01-01T10:00:00Z'})
    find('child-preview').textContent = '【Pirten 子代理接续】' +
      (child.includes('{children}') ? '' : children + '。\n') +
      expand(child, {...common, children, count: 1})
  }

  panel.addEventListener('input', preview)
  panel.addEventListener('change', event => save(prompts.includes(event.target) ? templates() : scope()))
  find('reset-scope').addEventListener('click', () => save(scope(true)))
  find('reset-prompts').addEventListener('click', () => save(templates(true)))

  return {
    render(options) {
      for (const group of groups) {
        for (const item of choices(group)) {
          item.checked = Array.isArray(options[group]) ? options[group].includes(item.value) : item.defaultChecked
        }
      }
      for (const item of switches) item.checked = options[item.id] !== false
      for (const item of counts) item.value = String(number(item, options[item.id]))
      for (const item of prompts) {
        const value = options[item.id]
        item.value = typeof value === 'string' && value.length <= item.maxLength && value.trim()
          ? value : item.defaultValue
      }
      preview()
    }
  }
}
