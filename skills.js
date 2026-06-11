import path from 'path'
import fsp from 'fs/promises'
import { fileURLToPath } from 'url'
import os from 'os'
// 解析 skill.md 文件的
import matter from 'gray-matter'

// 技能存放目录，既有当前目录下的，也有全局的
const SKILL_DIRS = [
    path.join(process.cwd(), '.claude', 'skills'),
    // path.join(os.homedir(), '.claude', 'skills')
]
// 用于存放技能
const skillMap = new Map()
function parseFrontmatter(raw) {
    // 解析源文件内容，提取出data（yaml属性），content（正文内容）
    const { data, content } = matter(raw)
    return { meta: data, body: content.trim() }
}

async function scanDir(dir) {
    // 读取目录下所有文件和文件夹
    const files = await fsp.readdir(dir, { withFileTypes: true })
    if (!files?.length) return
    for (const file of files) {
        // 如果是文件夹，则递归扫描
        if (!file.isDirectory()) continue
        const raw = await fsp.readFile(path.join(dir, file.name, 'skill.md'))
        // 解析 skill.md 文件的 frontmatter
        const { meta, body } = parseFrontmatter(raw)
        const name = meta.name
        skillMap.set(name, { name, description: meta.description, body })
    }
}


export async function loadSkills() {
    skillMap.clear()
    for (const dir of SKILL_DIRS) {
        await scanDir(dir)
    }
    return [...skillMap.values()]
}



export function enrichSystem(base) {
    if (!skillMap.size) return base
    const lines = [...skillMap.values()].map(s => `- ${s.name}: ${s.description}`)
    return base + '\n\n Skills 匹配时用 readSkill 加载正文\n' + lines.join('\n')
}


export function getSkill(name) {
    return skillMap.get(name.replace(/^\//, '').trim())
}
// 输入类似 /commit-message 这种命令
export function parseSlash(input) {
    if (!input.startsWith('/')) return null
    const rest = input.slice(1).trim()
    // 将剩余内容按空格分割成数组， name。args
    const sp = rest.indexOf(' ')
    const cmd = sp === -1 ? rest : rest.slice(0, sp).trim()
    // 查找skill对应的对象
    const skill = getSkill(cmd)
    if (!skill) return null
    return { skill, args: sp === -1 ? '' : rest.slice(sp + 1).trim() }
}


