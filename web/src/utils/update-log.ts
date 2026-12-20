import { marked, Renderer } from 'marked'

function escapeAttribute(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[char]!))
}

export function renderUpdateLog(source: string): string {
  // New releases are prepended above the older “详细记录” section.
  const entries = marked.lexer(source.trim(), { gfm: true }).filter((token, index) => {
    if (token.type === 'heading')
      return !(index === 0 && token.text === '🌱 农场成长记录') && token.text !== '更新流水图'
    if (token.type === 'code')
      return token.lang?.toLowerCase() !== 'mermaid'
    if (token.type === 'paragraph')
      return token.text !== '[← 返回项目首页](../README.md)' && !token.text.startsWith('这里记录 QQ Farm Bot 已完成的重要功能')
    return true
  })
  if (!entries.some(token => token.type !== 'space'))
    return '<p>暂无更新日志。</p>'
  const renderer = new Renderer()
  renderer.html = () => ''
  renderer.image = ({ text }) => escapeAttribute(text)
  renderer.link = function ({ href, title, tokens }) {
    const text = this.parser.parseInline(tokens)
    const target = href.trim()
    const scheme = /^([a-z][\w+.-]*):/i.exec(target)?.[1]?.toLowerCase()
    if ([...target].some(char => char.codePointAt(0)! <= 32 || char === '\\') || target.startsWith('//')
      || (scheme && !['http', 'https', 'mailto'].includes(scheme))) {
      return text
    }
    const caption = title ? ` title="${escapeAttribute(title)}"` : ''
    return `<a href="${escapeAttribute(target)}"${caption} target="_blank" rel="noopener noreferrer">${text}</a>`
  }
  return marked.parser(entries, { renderer, gfm: true, breaks: false })
}
