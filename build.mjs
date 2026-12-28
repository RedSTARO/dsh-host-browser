import { open, readFile, rename, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles: [output] } = await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['src/panel.js'], outfile: 'client.js', write: false,
  bundle: true, format: 'iife', target: 'es2022', loader: { '.css': 'text' }, minify: true,
})
new Script(output.text, { filename: 'client.js' })
const target = new URL('client.js', import.meta.url)
const current = await readFile(target, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
if (current !== output.text) {
  if (process.argv.includes('--check')) throw new Error('Rebuild client.js with npm run build')
  // A linked installation may be reading the previous client during a build.
  const temp = new URL(`.client-${process.pid}.tmp`, import.meta.url)
  const file = await open(temp, 'wx')
  try {
    try { await file.writeFile(output.contents) } finally { await file.close() }
    await rename(temp, target)
  } catch (error) {
    await unlink(temp)
    throw error
  }
}
