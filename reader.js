// Served only by the optional local reader, outside Magpie's sandbox.
const find = id => document.getElementById(id)
const feedback = find('feedback')
const query = find('query')
const questions = find('questions')
const main = document.querySelector('main')
const info = {
  missing: '本机已找不到这段会话的文件。',
  unavailable: '无法核对或读取这段会话，请在 Codex 中打开。',
  partial: '部分记录缺失或超出回看大小，已展示可读取的内容。'
}

async function load() {
  const ticket = location.hash.slice(1)
  history.replaceState(null, '', '/')
  if (!/^[a-f0-9]{48}$/.test(ticket)) throw new Error()
  const response = await fetch('/dialogue', {method: 'POST', headers: {'x-pirten-view': ticket},
    cache: 'no-store', credentials: 'omit', redirect: 'error'})
  if (!response.ok) throw new Error()
  const {parts} = await response.json()
  const segment = find('segment')
  const multiple = parts.length > 1
  segment.hidden = !multiple
  find('where').textContent = '本机只读 · ' + (multiple ? parts.length + ' 段对话' : parts[0].thread)
  function message({role, text, at}) {
    const item = document.createElement('article')
    item.className = role
    const author = document.createElement('strong')
    author.textContent = role === 'user' ? '你' : 'Codex'
    const time = document.createElement('small')
    if (at) time.textContent = new Date(at).toLocaleString('zh-CN', {hour12:false})
    const content = document.createElement('p')
    content.textContent = text
    item.append(author, time, content)
    main.append(item)
    return {item, role, search: text.toLowerCase()}
  }
  let total = 0
  const groups = parts.map(({thread, messages, status}, index) => {
    const name = '第 ' + (index + 1) + ' 段 · ' + thread.slice(-8)
    segment.add(new Option(name, thread))
    const heading = document.createElement('h2')
    heading.textContent = [multiple && name, info[status]].filter(Boolean).join(' · ')
    main.append(heading)
    total += messages.length
    return {thread, heading, rows: messages.map(message)}
  })
  function filter() {
    const term = query.value.trim().toLowerCase()
    const userOnly = questions.getAttribute('aria-pressed') === 'true'
    let visible = 0
    for (const {thread, heading, rows} of groups) {
      const exclude = segment.value && segment.value !== thread
      const before = visible
      for (const row of rows) {
        row.item.hidden = exclude || (userOnly && row.role !== 'user') || !row.search.includes(term)
        if (!row.item.hidden) visible++
      }
      heading.hidden = exclude || !heading.textContent || (rows.length && visible === before)
    }
    feedback.textContent = visible === total ? '共 ' + visible + ' 条消息' : '匹配 ' + visible + ' / ' + total + ' 条消息'
  }
  segment.addEventListener('change', () => { filter(); window.scrollTo(0, 0) })
  query.addEventListener('input', filter)
  questions.addEventListener('click', () => {
    questions.setAttribute('aria-pressed', String(questions.getAttribute('aria-pressed') !== 'true'))
    filter()
  })
  find('first').addEventListener('click', () => window.scrollTo(0, 0))
  find('last').addEventListener('click', () => window.scrollTo(0, document.body.scrollHeight))
  filter()
  window.scrollTo(0, document.body.scrollHeight)
}

load().catch(() => {
  feedback.textContent = '链接已失效，请从 Pirten 百轮守护的「接续记录」重新打开。'
})
