// The driver names the parts of a window as Linux does ("text box"), and lists all their actions. Agents, and acting.mjs,
// know them from Windows ("Edit"), so both computers read the same.
const KINDS = new Map([['text box', 'Edit'], ['entry', 'Edit'], ['password text', 'Edit'], ['combo box', 'ComboBox'], ['spin button', 'Spinner'], ['document text', 'Document']])
const kindOf = (words) => KINDS.get(words) ?? words.replace(/(?:^| )([a-z])/g, (_, c) => c.toUpperCase())

/** @param {string} tree @returns {string} */
export function translate(tree) {
  /** The indents above the line: Linux nests parts very deep, so only the levels are kept. */
  const above = []
  return tree.split('\n').map((line) => {
    const [, space, rest] = /^( *)(- .*)$/s.exec(line) ?? []
    // More lines of a text that is in the window.
    if (!rest) return line
    while (above.length > 0 && above.at(-1) >= space.length) above.pop()
    const level = above.length
    above.push(space.length)
    const text = rest
      .replace(/ \[actions=\[[^\]]*\]\]$/, '')
      .replace(/^(- \[\d+\] )([a-z]+(?: [a-z]+)*)(?=$| ["(=[]| value=)/, (_, number, words) => number + kindOf(words))
    return '    '.repeat(level) + text
  }).join('\n')
}
